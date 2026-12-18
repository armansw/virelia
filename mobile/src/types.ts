export type ThinkingMode = 'auto' | 'none' | 'low' | 'medium' | 'high';
export type WebSearchMode = 'auto' | 'on' | 'off';

export interface SourceItem {
  index?: number;
  title?: string;
  url?: string;
  domain?: string;
}

export interface MessageBlock {
  type: 'thinking' | 'tool' | 'sources' | 'step' | 'text' | 'approval';
  id?: string;
  text?: string;
  name?: string;
  input?: Record<string, unknown>;
  output?: string;
  status?: 'running' | 'done' | 'error' | 'approved' | 'rejected';
  isError?: boolean;
  items?: SourceItem[];
  agent?: string;
  model?: string;
  ok?: boolean;
  elapsedSec?: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  agent?: string;
  model?: string;
  tier?: string;
  status?: 'running' | 'done' | 'error' | 'cancelled';
  blocks?: MessageBlock[];
  tokens?: { input?: number; output?: number; cached?: number };
  elapsedSec?: string;
  createdAt?: string;
  isShell?: boolean;
}

export interface SessionSummary {
  id: string;
  kind?: 'chat' | 'session';
  title: string;
  mode: string;
  cwd?: string;
  serverId?: string;
  readOnly?: boolean;
  running?: boolean;
  messageCount?: number;
  updatedAt?: string;
  createdAt?: string;
  messages?: ChatMessage[];
}

export interface ConnectionItem {
  id: string;
  label: string;
  provider: string;
  category?: 'local' | 'subscription' | 'api' | string;
  kind?: string;
  model?: string;
  defaultModel?: string;
  enabled?: boolean;
  connected?: boolean;
  statusDetail?: string;
}

export interface ArtifactItem {
  title: string;
  lang: string;
  code: string;
}

export interface UserProfile {
  id: string;
  firstName?: string;
  username?: string;
  role?: string;
}

export interface StoredCredentials {
  serverUrl: string;
  token: string;
}
