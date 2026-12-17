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
  /** 原始资料里的 Markdown 对应页面 id：有值时网页直接进编辑器而不是只读预览 */
  pageId?: string;
  /** 二级分类上线前留在 原始资料/ 根目录的历史资料：归入「文档」分组展示，磁盘不动 */
  legacy?: boolean;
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

export interface InboxVideo {
  platform: string;
  title: string;
  link: string;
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
  capability?: string | null;
  derivedPath?: string | null;
  adoptedPath?: string | null;
  hint?: string;
  error?: string;
  jobId?: string | null;
  assistantSessionId?: string | null;
  video?: InboxVideo | null;
}

export interface InboxCounts {
  all: number;
  pending: number;
  converted: number;
  adopted: number;
  converting: number;
  failed: number;
}

export interface InboxListPayload {
  items: InboxItem[];
  counts: InboxCounts;
}

export interface InboxConvertQueued {
  path: string;
  jobId: string;
  sessionId: string;
}

export interface InboxConvertSkipped {
  path: string;
  reason: string;
}

export interface InboxConvertResult {
  queued: InboxConvertQueued[];
  skipped: InboxConvertSkipped[];
}

export interface InboxAdoptResult {
  pageId: string;
  pagePath: string;
  pageTitle: string;
  source: string;
}

export interface InboxAgentTaskResult {
  sessionId: string;
  runId: string;
  queued: boolean;
}

export interface InboxDerived {
  path: string;
  derivedPath: string;
  markdown: string;
  chars: number;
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

export interface AgentModelRoute {
  provider: string;
  model: string;
}

export interface ChatSession {
  id: string;
  title: string;
  titleSource?: string;
  running?: boolean;
  archived?: boolean;
  pinned?: boolean;
  groupId?: string;
  systemKey?: string | null;
  createdAt: string;
  updatedAt: string;
  model?: AgentModelRoute | null;
}

export interface ChatModelOption {
  provider: string;
  providerLabel: string;
  model: string;
  label: string;
}

export interface ChatModelsPayload {
  default: AgentModelRoute | null;
  options: ChatModelOption[];
}

export interface SessionGroup {
  id: string;
  name: string;
  order: number;
}

export interface SessionPolicy {
  autoArchiveDays: number;
}

export interface ChatQuestionOption {
  label: string;
  description?: string;
}

export interface ChatQuestion {
  id: string;
  sessionId: string;
  runId: string;
  header: string;
  question: string;
  options: ChatQuestionOption[];
  multiSelect: boolean;
  status: string;
  selected: string[];
  custom: string;
  createdAt: string;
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

/** 本机同步日志一行（LocalStore.sync_log；鸿蒙网页版「同步详情」用） */
export interface SyncLogRow {
  id: number;
  ts: string;
  level: string;
  event: string;
  detail: string;
  outcome: string;
}

/** 本机待对账的一条内容（页面或文件），用于首次接入/换中枢时补推中枢没有的内容 */
export interface SyncLocalEntry {
  kind: string;
  path: string;
}

/** 回收站一行（LocalStore.trash；网页「知识库数据 → 回收站」用） */
export interface TrashRow {
  id: string;
  kind: string;
  name: string;
  originalPath: string;
  storedPath: string;
  deletedAt: string;
  size: number;
}

/** 回收站恢复结果 */
export interface TrashRestoreResult {
  id: string;
  kind: string;
  name: string;
  path: string;
}

export interface SyncPeer {
  id: string;
  name: string;
  node_label: string;
  online: boolean;
  last_seen_at: string | null;
  last_seq: number;
  created_at: string;
  token: string;
}

export interface SyncPeersPayload {
  peers: SyncPeer[];
}

export interface SyncInvitePayload {
  ok: boolean;
  link: string;
  qrText: string;
  hubUrl: string;
  name: string;
}

export interface PageLinkRow {
  id: string;
  title: string;
  path: string;
  content: string;
}

/** 页面引用的图片资产（中枢 `/api/assets/:parentId` 与本地 assets 目录同口径）。 */
export interface PageAsset {
  parentId: string;
  name: string;
  url: string;
  path: string;
  ext: string;
  mime: string;
  size: number;
  updatedAt: string;
  referenced: boolean;
  sourceUrl?: string;
}

export interface AssetParent {
  id: string;
  title: string;
}

export interface PageAssetsPayload {
  parent: AssetParent;
  assets: PageAsset[];
  remoteImages: string[];
}

export interface TaskCard {
  text: string;
  owner: string;
  when: string;
  source: string;
  date: string;
  kind: string;
  repeat: string;
  customer: string;
  team: string;
  section: string;
}

export interface TaskGroup {
  title: string;
  cards: TaskCard[];
}

export interface TaskBoardAnswer {
  version: number;
  summary: string;
  groups: TaskGroup[];
  gaps: string[];
}

export interface TaskBoardState {
  completedTaskKeys: string[];
  sessionId: string;
  status: string;
  answer: string;
  generatedAt: string;
  updatedAt: string;
  local: boolean;
  sourceNodeId: string;
  sourceNodeLabel: string;
  stale: boolean;
  autoDays: number;
  dueAt: string;
  runId: string;
  runStatus: string;
  runStartedAt: string;
  error: string;
  windowStart: string;
  windowEnd: string;
}

export interface ResearchVerdict {
  mode: string;
  status: string;
  method: string;
  fullName?: string;
  webSources: number;
  kbSources: number;
  reason: string;
  attempts: string[];
}

export interface ResearchTask {
  id: string;
  customer: string;
  scope: string;
  client: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  sessionId: string | null;
  runId: string | null;
  status: string;
  error: string;
  markdown: string;
  path: string;
  verdict?: ResearchVerdict | null;
}

export interface ResearchSection {
  id: string;
  title: string;
}

export interface ResearchRules {
  contract: number;
  version: number;
  workflow: string;
  sections: ResearchSection[];
}

export interface ExistingReport {
  path: string;
  title: string;
  customerName: string;
  reportDate: string;
  kind: string;
  updatedAt: string;
}

export interface GraphNode {
  id: string;
  label: string;
  group: string;
  raw: boolean;
  words: number;
  tags: string[];
  updatedAt: string;
}

export interface GraphEdge {
  from: string;
  to: string;
  label?: string;
}

export interface GraphMeta {
  totalPages: number;
  returnedPages: number;
  truncated: boolean;
}

export interface GraphPayload {
  nodes: GraphNode[];
  edges: GraphEdge[];
  meta: GraphMeta;
}

export interface SessionGroupsPayload {
  groups: SessionGroup[];
  sessionPolicy?: SessionPolicy;
}

export interface AgentRunInfo {
  id: string;
  status: string;
  sessionId?: string;
}

export interface ActiveRunsPayload {
  runs: AgentRunInfo[];
}

export interface SessionArrangeResult {
  ok: boolean;
  changed: number;
  sessions: ChatSession[];
  sessionGroups: SessionGroup[];
}

export interface SessionsOverview {
  sessions: ChatSession[];
  sessionPolicy?: SessionPolicy;
  sessionGroups: SessionGroup[];
}

export interface AgentConsoleInfo {
  running: boolean;
  startedAt?: string;
  error?: string;
  dshVersion?: string;
}

export interface AgentPermission {
  mode: string;
}

export interface AgentStatus {
  bundled: boolean;
  dshPath?: string;
  dshVersion: string;
  modelConfigured: boolean;
  permission: AgentPermission;
  console: AgentConsoleInfo;
}

export interface ConsoleStatus {
  running: boolean;
  startedAt?: string;
  dshVersion?: string;
  error?: string;
  origin?: string;
  upstreamReady?: boolean;
}

export interface ConsoleDefaultModel {
  provider: string;
  model: string;
  reasoningEffort?: string;
  revision?: number;
  providerOptions?: ConsoleOption[];
  modelOptions?: ConsoleModelOption[];
}

export interface ConsoleOption {
  value: string;
  label: string;
}

export interface ConsoleModelOption {
  value: string;
  label: string;
  provider: string;
}

export interface ConsoleCustomModel {
  id: string;
  name: string;
}

export interface ConsoleCustomProvider {
  id: string;
  displayName: string;
  api: string;
  baseURL: string;
  apiKeyConfigured: boolean;
  models: ConsoleCustomModel[];
  revision?: number;
}

export interface ConsoleApiKey {
  configured: boolean;
  ref: string;
  writable: boolean;
  hint: string;
}

export interface ConsoleBaseUrl {
  value: string;
  placeholder: string;
}

export interface ConsoleOfficial {
  providerId: string;
  title: string;
  apiKey: ConsoleApiKey;
  baseURL: ConsoleBaseUrl;
  models: string[];
  maxTokens: number;
  revision: number;
}

export interface ConsoleModels {
  writable: boolean;
  default: ConsoleDefaultModel | null;
  official: ConsoleOfficial | null;
  customProviders?: ConsoleCustomProvider[];
  apiProtocols?: string[];
}

export interface ConsolePluginField {
  key: string;
  label: string;
  hint: string;
  type: string;
  value?: string | number | boolean;
  configured?: boolean;
  ref?: string;
  placeholder?: string;
  min?: number;
  max?: number;
  step?: number;
}

export interface ConsolePluginCard {
  key: string;
  title: string;
  description: string;
  icon: string;
  fields: ConsolePluginField[];
  revisions?: Record<string, number>;
}

export interface ConsolePluginEntry {
  entryId: string;
  title: string;
  description: string;
  module: string;
  enabled: boolean;
  status: string;
  scope: string;
}

export interface ConsolePluginsPayload {
  writable: boolean;
  cards: ConsolePluginCard[];
  inventory: ConsolePluginEntry[];
}

export interface ConsolePreset {
  id: string;
  title: string;
  description: string;
  tag?: string;
  broken?: string;
}

export interface ConsolePresetsPayload {
  writable: boolean;
  selected: string;
  revision: number;
  presets: ConsolePreset[];
}

export interface SpeechProtocol {
  id: string;
  label: string;
  hint: string;
  baseUrlPlaceholder: string;
  modelPlaceholder: string;
  keyExpected: boolean;
}

export interface SpeechAsr {
  configured: boolean;
  protocol: string;
  protocolLabel: string;
  baseUrl: string;
  endpoint: string;
  model: string;
  name: string;
  label: string;
  hasKey: boolean;
}

export interface SpeechStatus {
  configured: boolean;
  defaultEngine: string;
  defaultEngineReason: string;
  asr: SpeechAsr;
  localAvailable: boolean;
  localDetail: string;
  localEngine: string;
  localLabel: string;
  localModel: string;
  hint: string;
  maxDurationSec: number;
  maxBytes: number;
}

export interface SpeechAsrPayload {
  config: SpeechAsr;
  protocols: SpeechProtocol[];
}

export interface VideoConfigSettings {
  video_config: VideoSettings;
}

export interface VideoSettings {
  enabled: boolean;
}

export interface VideoStatus {
  configured: boolean;
  enabled: boolean;
  provider: string;
  providerName: string;
  baseUrl: string;
  model: string;
  hasKey: boolean;
  keySource: string;
  missing: string[];
}

export interface VideoConfigPayload {
  settings: VideoConfigSettings;
  status: VideoStatus;
}

export interface UpdateStatePayload {
  supported: boolean;
  reason: string;
  desktop: boolean;
  currentVersion: string;
  commit: string;
  imageTag: string;
  busy: boolean;
  containerName: string;
}

export interface UpdateCheckPayload {
  currentVersion: string;
  latestVersion?: string | null;
  releaseTag?: string | null;
  releaseNotes?: string | null;
  hasUpdate: boolean;
  digestMatch: boolean | null;
  registryChecked?: boolean;
  imageTag?: string | null;
  error?: string | null;
  warning?: string | null;
}
