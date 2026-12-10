/** 与 server / web 同口径的数据模型（鸿蒙端只声明用得到的字段）。 */

export interface PageMeta {
  id: string;
  path: string;
  title: string;
  type: string;
  tags: string[];
  summary: string;
  created_at: string;
  updated_at: string;
  word_count: number;
  sync_revision?: number;
  guide_version?: number;
}

export interface PageDetail {
  meta: PageMeta;
  content: string;
}

export interface TreeNode {
  name: string;
  path: string;
  kind: string; // dir | page | file
  count: number;
  id: string;
  ext: string;
  children: TreeNode[];
}

export interface FileMeta {
  id: string;
  path: string;
  name: string;
  ext: string;
  size: number;
  updated_at: string;
  section?: string;
}

export interface SearchHit {
  type: string; // page | file
  id: string;
  path: string;
  title: string;
  snippet: string;
  updated_at: string;
}

export interface AuthStatus {
  initialized: boolean;
  authed: boolean;
}

export interface FeatureFlags {
  agent: boolean;
  agentAdmin: boolean;
  agentConsole: boolean;
  videoConfig: boolean;
  agentAccess: boolean;
  jobs: boolean;
  onlyOffice: boolean;
  serverUpdate: boolean;
  apkUpdate: boolean;
  ddns: boolean;
  backup: boolean;
  fileExtraction: boolean;
}

export interface Capabilities {
  runtime: string;
  localFirst: boolean;
  agentMode: string;
  nativeActions: string[];
  syncRoles: string[];
  features: FeatureFlags;
}

export interface InboxItem {
  path: string;
  name: string;
  rel: string;
  size: number;
  ext: string;
  updated_at: string;
  kind: string;
  mtime?: number;
  category?: string;
  status?: string;
  derivedPath?: string;
  adoptedPath?: string;
  hint?: string;
  error?: string;
}

export interface LocalStats {
  pages: number;
  files: number;
  inbox: number;
  words: number;
}

export interface SyncSnapshotEntry {
  kind: string;
  path: string;
  hash: string;
  revision: number;
  distilled: boolean;
  mtime: number;
}

export interface SyncSnapshot {
  entries: SyncSnapshotEntry[];
  cursor: number;
  stale: string[];
}

export interface SyncStatus {
  enabled: boolean;
  role: string;
  hubUrl: string;
  lastSyncAt: string;
  cursor: number;
  pending: number;
  state: string;
  detail: string;
}

export interface ChatSession {
  id: string;
  title: string;
  titleSource?: string;
  running?: boolean;
  archived?: boolean;
  createdAt: string;
  updatedAt: string;
  model?: string;
}

export interface ChatMessage {
  id: string;
  role: string; // user | assistant | tool
  content: string;
  createdAt: string;
  runId?: string;
  status?: string;
}

export interface AgentRunQuestion {
  id: string;
  question: string;
  options: string[];
}

/** 会话/同步服务对 UI 的统一回调。 */
export type ProgressReporter = (text: string) => void;

export interface SyncOutboxItem {
  id: number;
  kind: string;
  target: string;
  old_path: string;
  created_at: string;
}
