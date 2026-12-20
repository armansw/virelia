import * as SecureStore from 'expo-secure-store';
import type {
  ConnectionItem,
  SessionSummary,
  StoredCredentials,
  ThinkingMode,
  UserProfile,
  WebSearchMode,
} from './types';

const STORE_KEY = 'virelia_creds_v1';

export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

export function extractTokenFromInput(raw: string): { serverUrl?: string; token: string; loginTicket?: string } {
  const s = raw.trim();
  // One-time sign-in link (#login=<ticket>), exchanged for a session on sign-in.
  const loginMatch = s.match(/^(https?:\/\/[^#\s]+)#login=([A-Za-z0-9._%-]+)$/);
  if (loginMatch) {
    return { serverUrl: normalizeServerUrl(loginMatch[1]), token: '', loginTicket: decodeURIComponent(loginMatch[2]) };
  }
  const hashMatch = s.match(/^(https?:\/\/[^#\s]+)#token=([A-Za-z0-9._-]+)$/);
  if (hashMatch) {
    return { serverUrl: normalizeServerUrl(hashMatch[1]), token: hashMatch[2] };
  }
  const qMatch = s.match(/^(https?:\/\/[^?\s]+)\?.*token=([A-Za-z0-9._-]+)/);
  if (qMatch) {
    return { serverUrl: normalizeServerUrl(qMatch[1]), token: qMatch[2] };
  }
  return { token: s.replace(/^#?token=/i, '') };
}

export async function loadCredentials(): Promise<StoredCredentials | null> {
  try {
    const raw = await SecureStore.getItemAsync(STORE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredCredentials;
    if (!parsed?.serverUrl || !parsed?.token) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function saveCredentials(creds: StoredCredentials): Promise<void> {
  await SecureStore.setItemAsync(STORE_KEY, JSON.stringify(creds));
}

export async function clearCredentials(): Promise<void> {
  try {
    await SecureStore.deleteItemAsync(STORE_KEY);
  } catch {
    // ignore
  }
}

export class VireliaClient {
  baseUrl: string;
  token: string;

  constructor(baseUrl: string, token: string) {
    this.baseUrl = normalizeServerUrl(baseUrl);
    this.token = token;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(init.headers as Record<string, string> | undefined),
    };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (init.body && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(`${this.baseUrl}${path}`, { ...init, headers });
    const text = await res.text();
    let data: any = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { error: text || `HTTP ${res.status}` };
    }
    if (!res.ok) {
      throw new Error(data?.error || `Request failed (${res.status})`);
    }
    return data as T;
  }

  static async authenticate(
    serverUrl: string,
    opts: { token?: string; password?: string; loginTicket?: string },
  ): Promise<{ token: string; user: UserProfile }> {
    const base = normalizeServerUrl(serverUrl);
    const res = await fetch(`${base}/api/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(opts),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.ok || !data?.token) {
      throw new Error(data?.error || `Sign-in failed (${res.status})`);
    }
    return { token: data.token, user: data.user };
  }

  getMe(): Promise<{ user: UserProfile }> {
    return this.request('/api/me');
  }

  getConnections(): Promise<{ connections: ConnectionItem[] }> {
    return this.request('/api/connections');
  }

  getSessions(): Promise<{ sessions: SessionSummary[] }> {
    return this.request('/api/sessions');
  }

  getSession(id: string): Promise<{ session: SessionSummary }> {
    return this.request(`/api/sessions/${encodeURIComponent(id)}`);
  }

  createSession(body: {
    kind?: 'chat' | 'session';
    mode?: string;
    readOnly?: boolean;
    title?: string;
  }): Promise<{ session: SessionSummary }> {
    return this.request('/api/sessions', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  patchSession(
    id: string,
    body: Partial<{ mode: string; readOnly: boolean; title: string }>,
  ): Promise<{ session: SessionSummary }> {
    return this.request(`/api/sessions/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  }

  deleteSession(id: string): Promise<{ ok: boolean }> {
    return this.request(`/api/sessions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  sendMessage(
    sessionId: string,
    body: {
      text: string;
      thinking: ThinkingMode;
      webSearch: WebSearchMode;
      isShell?: boolean;
    },
  ): Promise<{ ok: boolean }> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  cancelSession(sessionId: string): Promise<{ ok: boolean }> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  /**
   * Native React Native SSE subscriber using XMLHttpRequest progressive reads
   * (zero Node polyfills required; reconnects automatically on drop).
   */
  subscribeEvents(handlers: {
    onConnected?: () => void;
    onDisconnected?: () => void;
    onEvent: (event: string, data: any) => void;
  }): () => void {
    let closed = false;
    let xhr: XMLHttpRequest | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let backoff = 1200;

    const connect = () => {
      if (closed) return;
      let cursor = 0;
      let buffer = '';
      // The session token goes in the Authorization header, never the URL.
      const url = `${this.baseUrl}/api/events`;
      xhr = new XMLHttpRequest();
      xhr.open('GET', url, true);
      xhr.setRequestHeader('Authorization', `Bearer ${this.token}`);
      xhr.setRequestHeader('Accept', 'text/event-stream');
      xhr.setRequestHeader('Cache-Control', 'no-cache');

      xhr.onprogress = () => {
        if (!xhr || closed) return;
        const chunk = xhr.responseText.slice(cursor);
        cursor = xhr.responseText.length;
        if (!chunk) return;
        buffer += chunk.replace(/\r\n/g, '\n');

        let idx = buffer.indexOf('\n\n');
        while (idx !== -1) {
          const rawBlock = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          idx = buffer.indexOf('\n\n');

          if (!rawBlock.trim() || rawBlock.startsWith(':')) continue;
          let evName = 'message';
          const dataLines: string[] = [];
          for (const line of rawBlock.split('\n')) {
            if (line.startsWith('event:')) evName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (!dataLines.length) continue;
          try {
            const payload = JSON.parse(dataLines.join('\n'));
            if (evName === 'connected') {
              backoff = 1200;
              handlers.onConnected?.();
            }
            handlers.onEvent(evName, payload);
          } catch {
            // ignore malformed JSON chunk
          }
        }
      };

      const scheduleReconnect = () => {
        if (closed) return;
        handlers.onDisconnected?.();
        if (retryTimer) clearTimeout(retryTimer);
        retryTimer = setTimeout(connect, backoff);
        backoff = Math.min(backoff * 1.6, 12_000);
      };

      xhr.onerror = scheduleReconnect;
      xhr.onloadend = scheduleReconnect;
      xhr.send();
    };

    connect();

    return () => {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      try {
        xhr?.abort();
      } catch {
        // ignore
      }
    };
  }
}
