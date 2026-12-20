// Android app update check.
//
// On start and when the app comes back to the foreground, asks the public
// GitHub API for the latest release of armansw/virelia (no credentials, no
// data about the user) and offers the new APK when it is newer than this
// build. Release data is validated: the tag must be vX.Y.Z and the APK link
// must be this repository's release download for that tag. Skip / snooze
// and the on/off switch are stored on the device.
import * as SecureStore from 'expo-secure-store';
import { APP_VERSION } from './version';

const LATEST_URL = 'https://api.github.com/repos/armansw/virelia/releases/latest';
const DOWNLOAD_PREFIX = 'https://github.com/armansw/virelia/releases/download/';
const APK_NAME = 'Virelia-android.apk';
const PREFS_KEY = 'virelia_update_prefs_v1';
const RESUME_INTERVAL_MS = 6 * 3600_000;
export const SNOOZE_MS = 86_400_000;

export interface UpdatePrefs {
  enabled: boolean;
  skip: string;
  snoozeUntil: number;
  lastCheck: number;
}

export interface AppUpdate {
  version: string;
  notes: string;
  apkUrl: string;
}

const DEFAULT_PREFS: UpdatePrefs = { enabled: true, skip: '', snoozeUntil: 0, lastCheck: 0 };

export function parseVersion(v: unknown): number[] | null {
  const m = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(String(v ?? '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function isNewer(candidate: string, current: string): boolean {
  const a = parseVersion(candidate);
  const b = parseVersion(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

export function parseLatestRelease(data: unknown): AppUpdate | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const r = data as Record<string, unknown>;
  if (r.draft === true || r.prerelease === true) return null;
  const tag = r.tag_name;
  if (typeof tag !== 'string' || !/^v\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(tag)) return null;
  const want = `${DOWNLOAD_PREFIX}${tag}/${APK_NAME}`;
  const assets = Array.isArray(r.assets) ? r.assets : [];
  const apk = assets.find((a) => a && typeof a === 'object' && (a as Record<string, unknown>).name === APK_NAME && (a as Record<string, unknown>).browser_download_url === want);
  if (!apk) return null;
  const body = typeof r.body === 'string' ? r.body : '';
  // Shown in a native dialog as plain text; control characters removed.
  // eslint-disable-next-line no-control-regex
  const notes = body.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f‪-‮⁦-⁩]/g, '').slice(0, 1200);
  return { version: tag.slice(1), notes, apkUrl: want };
}

export async function loadUpdatePrefs(): Promise<UpdatePrefs> {
  try {
    const raw = await SecureStore.getItemAsync(PREFS_KEY);
    const p = raw ? JSON.parse(raw) : {};
    return {
      enabled: p.enabled !== false,
      skip: typeof p.skip === 'string' ? p.skip : '',
      snoozeUntil: Number(p.snoozeUntil) || 0,
      lastCheck: Number(p.lastCheck) || 0,
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export async function saveUpdatePrefs(patch: Partial<UpdatePrefs>): Promise<UpdatePrefs> {
  const next = { ...(await loadUpdatePrefs()), ...patch };
  try {
    await SecureStore.setItemAsync(PREFS_KEY, JSON.stringify(next));
  } catch {
    // Preferences are a convenience; failing to store them is not an error.
  }
  return next;
}

export const snoozeUpdate = () => saveUpdatePrefs({ snoozeUntil: Date.now() + SNOOZE_MS });
export const skipUpdate = (version: string) => saveUpdatePrefs({ skip: version });

/** The newer release to offer, or null (none, off, skipped, snoozed, offline). */
export async function checkForAppUpdate({ force = false } = {}): Promise<AppUpdate | null> {
  const prefs = await loadUpdatePrefs();
  const now = Date.now();
  if (!prefs.enabled) return null;
  if (!force && now - prefs.lastCheck < RESUME_INTERVAL_MS) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10_000);
  try {
    const res = await fetch(LATEST_URL, {
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
      signal: ctrl.signal,
    });
    await saveUpdatePrefs({ lastCheck: now });
    if (!res.ok) return null;
    const update = parseLatestRelease(await res.json());
    if (!update || !isNewer(update.version, APP_VERSION)) return null;
    if (prefs.skip === update.version || prefs.snoozeUntil > now) return null;
    return update;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
