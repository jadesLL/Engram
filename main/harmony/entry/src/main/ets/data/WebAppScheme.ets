import { webview } from '@kit.ArkWeb';
import { common } from '@kit.AbilityKit';
import { resourceManager } from '@kit.LocalizationKit';
import { util, url } from '@kit.ArkTS';
import { http } from '@kit.NetworkKit';
import { Repo } from './Repo';
import { LocalStore } from './LocalStore';
import { Session } from './Session';
import { Prefs } from './Prefs';
import { HubClient, HubError } from './HubClient';
import { SyncService, SyncBackgroundState, SyncHubInfo } from './SyncService';
import { SyncLog } from './SyncLog';
import { normalizeHubUrl, parseInviteLink } from './AppLinks';
import { FileMeta, PageDetail, PageMeta, InboxCounts, InboxItem, TrashRestoreResult } from './Models';
import { inboxCapabilityOfExt, inboxCategoryOfExt, inboxHintOfCapability } from './InboxStatusMerge';

/**
 * 把同一份 web 构建跑在 ArkWeb 里：自定义 scheme `engram://app/...`
 * - 静态资源：从 rawfile/web 读取（index.html + assets）
 * - /api/*：直接调用 ArkTS 数据层（Repo / LocalStore / HubClient），不经过 HTTP
 *
 * 这样鸿蒙端和安卓端共用一套界面与交互，壳层能力（分享 / 通知 / 语音 / 导出）后续用
 * javaScriptProxy 暴露给页面。
 */

const SCHEME = 'engram';

interface ReplyBody {
  status: number;
  text: string;
  bytes?: ArrayBuffer;
  mime?: string;
}

interface AuthStatusPayload {
  initialized: boolean;
  authed: boolean;
}

interface OkPayload {
  ok: boolean;
}

interface TagItem {
  name: string;
  count: number;
}

interface TagsPayload {
  tags: TagItem[];
}

interface SettingsValues {
  theme: string;
  show_ai_workspace: string;
  editor_mode: string;
}

interface SettingsPayload {
  settings: SettingsValues;
}

interface JobPayloadPath {
  path: string;
}

interface JobItem {
  id: number;
  kind: string;
  status: string;
  stage: string;
  progress: number;
  payload: JobPayloadPath;
}

interface JobsQueueState {
  running: boolean;
}

interface JobsPayload {
  active: JobItem[];
  recent: JobItem[];
  queue: JobsQueueState;
}

interface EmptyEvidencePayload {
  pageId: string;
  pagePath: string;
  sources: Object[];
  contributions: Object[];
}

interface RevisionPayload {
  revision: number;
}

interface PagesPayload {
  guideVersion: number;
  pages: PageMeta[];
}

interface FilesPayload {
  files: FileMeta[];
}

interface SectionItem {
  key: string;
  label: string;
}

interface SectionsPayload {
  sections: SectionItem[];
}

interface ErrorPayload {
  error: string;
}

interface IdPayload {
  id: string;
}

interface SavePayload {
  meta: PageMeta;
}

interface RelatedPayload {
  neighbors: PageMeta[];
  similar: PageMeta[];
  entities: PageMeta[];
}

interface PreviewPayload {
  kind: string;
  ext: string;
  text: string;
}

/** 保存页面的请求体（Web 端 PUT /api/pages/:id 的字段子集） */
interface PageSaveBody {
  content?: string;
  title?: string;
  type?: string;
  tags?: string[];
  baseContent?: string;
}

/** 新建页面的请求体 */
interface PageCreateBody {
  dir?: string;
  title?: string;
}

interface CapabilityFeatures {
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

interface CapabilitiesPayload {
  runtime: string;
  localFirst: boolean;
  agentMode: string;
  nativeActions: string[];
  syncRoles: string[];
  features: CapabilityFeatures;
}

interface SearchPayload {
  hits: WebSearchHit[];
}

/** 与 server/retrieval/hybrid 的命中结构一致：refType 决定徽标，type 是页面类型 */
interface WebSearchHit {
  refType: string;
  refId: string;
  title: string;
  path: string;
  heading: string;
  snippet: string;
  score: number;
  evidence: string[];
  updated_at: string;
  type?: string;
  tags?: string[];
  ageDays?: number;
}

interface InboxPayload {
  dir: string;
  derivedDir: string;
  counts: InboxCounts;
  items: InboxItem[];
}

interface BoardPayload {
  sessionId: string;
  completedTaskKeys: string[];
  status: string;
  answer: string | null;
  generatedAt: string;
  updatedAt: string;
  local: boolean;
  sourceNodeId: string;
  sourceNodeLabel: string;
  stale: boolean;
  autoDays: number;
  dueAt: string;
  runId: string;
  error: string;
}

interface GraphNode {
  id: string;
  label: string;
  group: string;
  raw: boolean;
  words: number;
  tags: string[];
  updatedAt: string;
}

interface GraphEdge {
  from: string;
  to: string;
  label?: string;
}

interface GraphMeta {
  totalPages: number;
  returnedPages: number;
  truncated: boolean;
}

interface GraphPayload {
  nodes: GraphNode[];
  edges: GraphEdge[];
  meta: GraphMeta;
}

interface UpdateStateBody {
  supported: boolean;
  reason: string;
  desktop: boolean;
  currentVersion: string;
  commit: string;
  imageTag: string;
  busy: boolean;
  containerName: string;
}

interface SyncStatusBody {
  enabled: boolean;
  role: string;
  pending: number;
  pendingPulls: number;
  peers: PageMeta[];
  hubUrl: string;
  deviceLabel: string;
  deviceLabelSource: string;
  connected: boolean;
  syncing: boolean;
  running: boolean;
  lastSyncAt: string;
  lastError: string;
  categories: Record<string, boolean>;
  background: SyncBackgroundState;
  /** 同步协议协商：本端协议/支持类型 + 本机版本 + 中枢身份 */
  protocol: number;
  supportedKinds: string[];
  localVersion: string;
  localCommit: string;
  hub?: SyncHubInfo;
}

interface SyncJoinBody {
  link?: string;
}

interface SyncVerifyReply {
  ok?: boolean;
  name?: string;
}

interface SyncJoinReply {
  ok: boolean;
  name: string;
  hubUrl: string;
}

interface SyncConfigBody {
  enabled?: boolean;
  hub_url?: string;
  hub_token?: string;
  role?: string;
  categories?: Record<string, boolean>;
}

interface UnsupportedBody {
  error: string;
}

interface InboxDeleteBody {
  path?: string;
}

interface FileDeleteBody {
  path?: string;
}

interface FileCreateBody {
  name?: string;
  dir?: string;
  section?: string;
}

interface FileCreateReply {
  ok: boolean;
  path: string;
  pageId: string;
}

interface PasswordBody {
  password?: string;
}

interface TrashIdsBody {
  ids?: string[];
}

interface TrashItemReply {
  id: string;
  kind: string;
  name: string;
  originalPath: string;
  deletedAt: string;
  size: number;
  legacy: boolean;
}

interface TrashListReply {
  items: TrashItemReply[];
  count: number;
  totalSize: number;
}

interface TrashErrorReply {
  id: string;
  error: string;
}

interface TrashRestoreReply {
  restored: TrashRestoreResult[];
  errors: TrashErrorReply[];
}

interface TrashDeleteReply {
  deleted: TrashItemReply[];
  errors: TrashErrorReply[];
}

interface WipeReply {
  ok: boolean;
  fileCount: number;
  reportCount: number;
  cancelledJobs: number;
}

interface AssetDeleteBody {
  parentId?: string;
  name?: string;
}

interface PageAssetsReply {
  parent: AssetParentBody;
  assets: PageAssetReply[];
  remoteImages: string[];
}

interface AssetParentBody {
  id: string;
  title: string;
}

interface PageAssetReply {
  parentId: string;
  name: string;
  url: string;
  path: string;
  ext: string;
  mime: string;
  size: number;
  updatedAt: string;
  referenced: boolean;
}

interface AssetUploadReply {
  saved: PageAssetReply[];
  errors: string[];
  appended: boolean;
}

interface SettingsPatchBody {
  theme?: string;
  editor_mode?: string;
  show_ai_workspace?: string;
}

interface BoardConfigBody {
  autoDays: number;
  options: number[];
  generatedAt: string;
  dueAt: string;
  stale: boolean;
  running: boolean;
  runId: string;
  local: boolean;
  sourceNodeLabel: string;
}

interface SyncLogEntryReply {
  id: number;
  ts: string;
  level: string;
  event: string;
  scope: string;
  detail: string;
  outcome: string;
}

interface SyncLogBody {
  entries: SyncLogEntryReply[];
  total: number;
  hasMore: boolean;
  newestId: number;
  oldestId: number;
  summary: SyncLogSummaryBody;
  status: SyncStatusBody;
}

interface SyncLogLevelCounts {
  info: number;
  warn: number;
  error: number;
}

interface SyncLogScopeCounts {
  hub: number;
  member: number;
  app: number;
}

interface SyncLogOutcomeCounts {
  changed: number;
  none: number;
  failed: number;
}

interface SyncLogContentCounts {
  raw: number;
  concept: number;
  entity: number;
  agent: number;
  other: number;
}

interface SyncLogSummaryBody {
  total: number;
  byLevel: SyncLogLevelCounts;
  byScope: SyncLogScopeCounts;
  byOutcome: SyncLogOutcomeCounts;
  byContent: SyncLogContentCounts;
  byEvent: string[];
  oldest: string | null;
  newest: string | null;
  retentionDays: number;
  maxEntries: number;
  filePath: string;
  fileSize: number;
}

interface FileSectionItem {
  key: string;
  dir: string;
  label: string;
  hint: string;
}

interface FileSectionsPayload {
  sections: FileSectionItem[];
  defaultDir: string;
}

interface CustomerRulesPayload {
  workflow: string;
  titles: string[];
}

interface CustomerResearchPayload {
  tasks: string[];
  rules: CustomerRulesPayload;
}

interface PermissionPayload {
  mode: string;
  options: string[];
}

interface AssistantStatusPayload {
  running: boolean;
  modelConfigured: boolean;
  permission: PermissionPayload;
  dshVersion: string;
  profile: string;
}

interface AssistantSessionsPayload {
  sessions: string[];
  sessionPolicy: SessionPolicyBody;
  sessionGroups: string[];
}

interface SessionPolicyBody {
  autoArchiveDays: number;
}

interface AssistantModelsPayload {
  default: null;
  options: string[];
}

interface ActiveRunsPayload {
  runs: string[];
}

interface IdeaBody {
  content?: string;
  title?: string;
}

interface IdeaReply {
  ok: boolean;
  path: string;
  title: string;
}

interface MultiPartPart {
  field: string;
  filename: string;
  data: ArrayBuffer;
}

interface InboxUploaded {
  path: string;
  name: string;
}

interface InboxSkipped {
  name: string;
  reason: string;
}

interface InboxUploadReply {
  saved: InboxUploaded[];
  skipped: InboxSkipped[];
}

const MIME: Record<string, string> = {
  'html': 'text/html',
  'js': 'text/javascript',
  'mjs': 'text/javascript',
  'css': 'text/css',
  'json': 'application/json',
  'svg': 'image/svg+xml',
  'png': 'image/png',
  'jpg': 'image/jpeg',
  'jpeg': 'image/jpeg',
  'gif': 'image/gif',
  'webp': 'image/webp',
  'ico': 'image/x-icon',
  'woff': 'font/woff',
  'woff2': 'font/woff2',
  'ttf': 'font/ttf',
  'otf': 'font/otf',
  'wasm': 'application/wasm',
  'txt': 'text/plain',
  'map': 'application/json',
  'mp4': 'video/mp4',
  'webm': 'video/webm',
  'mp3': 'audio/mpeg',
  'wav': 'audio/wav',
  'pdf': 'application/pdf'
};

function extOf(path: string): string {
  const name = path.substring(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return '';
  return name.substring(dot + 1).toLowerCase();
}

function mimeOf(path: string): string {
  const ext = extOf(path);
  const found = MIME[ext];
  return found === undefined ? 'application/octet-stream' : found;
}

function denseBuffer(data: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(data.length);
  copy.set(data);
  return copy.buffer as ArrayBuffer;
}

function textBuffer(text: string): ArrayBuffer {
  const encoder = new util.TextEncoder();
  return denseBuffer(encoder.encodeInto(text));
}

export class WebAppScheme {
  private rm: resourceManager.ResourceManager;
  /** 供 javaScriptProxy 之外的原生桥调用方拿控制器（后续接分享 / 通知） */
  private controller: webview.WebviewController | null = null;
  private streams: number[] = [];
  private syncTimer: number = -1;

  constructor(context: common.UIAbilityContext) {
    this.rm = context.resourceManager;
  }

  static customize(): void {
    // 必须在第一个 Web 组件初始化前注册；同时允许 fetch / CORS，页面里的 axios 才能发请求
    try {
      webview.WebviewController.customizeSchemes([{
        schemeName: SCHEME,
        isSupportCORS: true,
        isSupportFetch: true
      }]);
    } catch (e) {
      console.error('[webapp] customizeSchemes 失败：' + (e as Error).message);
    }
  }

  attach(controller: webview.WebviewController): void {
    this.controller = controller;
    const handler = new webview.WebSchemeHandler();
    handler.onRequestStart((request: webview.WebSchemeHandlerRequest,
      output: webview.WebResourceHandler): boolean => {
      void this.dispatch(request, output);
      return true;
    });
    controller.setWebSchemeHandler(SCHEME, handler);
  }

  private async dispatch(request: webview.WebSchemeHandlerRequest,
    output: webview.WebResourceHandler): Promise<void> {
    let path = '/';
    let search = '';
    let method = 'GET';
    try {
      method = request.getRequestMethod().toUpperCase();
      const parsed = new url.URL(request.getRequestUrl());
      const rawPath = parsed.pathname === '' ? '/' : parsed.pathname;
      try {
        path = decodeURIComponent(rawPath);
      } catch (e) {
        path = rawPath;
      }
      search = parsed.search;
    } catch (e) {
      // URL 解析失败按根路径处理，交给 SPA 回退
    }
    console.info('[webapp] ' + method + ' ' + path);
    try {
      if (path.startsWith('/media/')) {
        if (WebAppScheme.proxyToHub(path)) {
          try {
            const bytes = await Repo.hub().binary(path + search);
            this.sendBytes(output, bytes, WebAppScheme.mimeOfFile(path));
          } catch (e) {
            this.sendText(output, 'Not Found', 404, 'text/plain');
          }
          return;
        }
        const rel = 'assets/' + path.substring('/media/'.length);
        try {
          const bytes = LocalStore.instance.readFileBuffer(rel);
          this.sendBytes(output, bytes, WebAppScheme.mimeOfFile(rel));
        } catch (e) {
          this.sendText(output, 'Not Found', 404, 'text/plain');
        }
        return;
      }
      if (WebAppScheme.proxyToHub(path) && method === 'GET' &&
        (path === '/api/files/raw' || path === '/api/files/download')) {
        try {
          const bytes = await Repo.hub().binary(path + search);
          this.sendBytes(output, bytes, WebAppScheme.mimeOfFile(path));
        } catch (e) {
          this.sendText(output, 'Not Found', 404, 'text/plain');
        }
        return;
      }
      if (WebAppScheme.proxyToHub(path) && method === 'GET' &&
        path.startsWith('/api/assistant/runs/') && path.endsWith('/events')) {
        this.openHubStream(output, path + search);
        return;
      }
      if (path.startsWith('/api/')) {
        if (method === 'POST' && path === '/api/assets/upload') {
          const bytes = await WebAppScheme.readBodyBytes(request);
          if (WebAppScheme.proxyToHub(path)) {
            const result = await Repo.hub().rawBinary(http.RequestMethod.POST, path,
              WebAppScheme.headerOf(request, 'content-type'), denseBuffer(bytes));
            this.sendText(output, result.body, result.status, 'application/json');
            return;
          }
          const reply = await this.handleAssetUpload(WebAppScheme.headerOf(request, 'content-type'),
            WebAppScheme.headerOf(request, 'x-engram-parent'), bytes);
          this.sendText(output, reply.text, reply.status, 'application/json');
          return;
        }
        if (method === 'GET' && path === '/api/events') {
          if (WebAppScheme.proxyToHub(path)) {
            this.openHubStream(output, path + search);
          } else {
            this.openEventStream(output);
          }
          return;
        }
        if (method === 'POST' && path === '/api/inbox/upload') {
          const bytes = await WebAppScheme.readBodyBytes(request);
          if (WebAppScheme.proxyToHub(path)) {
            const result = await Repo.hub().rawBinary(http.RequestMethod.POST, path,
              WebAppScheme.headerOf(request, 'content-type'), denseBuffer(bytes));
            this.sendText(output, result.body, result.status, 'application/json');
            return;
          }
          const reply = await this.handleUpload(WebAppScheme.headerOf(request, 'content-type'), bytes);
          this.sendText(output, reply.text, reply.status, 'application/json');
          return;
        }
        const bodyText = await WebAppScheme.readBody(request);
        const reply = await this.handleApi(method, path, search, bodyText);
        if (reply.bytes !== undefined) {
          this.sendBytes(output, reply.bytes, reply.mime === undefined ? 'application/octet-stream' : reply.mime,
            reply.status);
          return;
        }
        this.sendText(output, reply.text, reply.status, 'application/json');
        return;
      }
      this.sendStatic(output, path);
    } catch (e) {      const message = e instanceof Error ? e.message : String(e);
      this.sendText(output, JSON.stringify({ error: message === '' ? '请求失败' : message }), 500,
        'application/json');
    }
  }

  private static async readBodyBytes(request: webview.WebSchemeHandlerRequest): Promise<Uint8Array> {
    const stream = request.getHttpBodyStream();
    if (stream === null) return new Uint8Array(0);
    try {
      await stream.initialize();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (let i = 0; i < 256; i++) {
        const read = await stream.read(65536);
        if (read.byteLength === 0) break;
        chunks.push(new Uint8Array(read));
        total += read.byteLength;
        if (total > 64 * 1024 * 1024) break;
      }
      if (chunks.length === 0) return new Uint8Array(0);
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return merged;
    } catch (e) {
      return new Uint8Array(0);
    }
  }

  private static async readBody(request: webview.WebSchemeHandlerRequest): Promise<string> {
    const bytes = await WebAppScheme.readBodyBytes(request);
    if (bytes.byteLength === 0) return '';
    return new util.TextDecoder('utf-8').decodeToString(bytes);
  }

  private static headerOf(request: webview.WebSchemeHandlerRequest, name: string): string {
    try {
      for (const header of request.getHeader()) {
        if (header.headerKey.toLowerCase() === name.toLowerCase()) return header.headerValue;
      }
    } catch (e) {
      // 忽略
    }
    return '';
  }

  private static indexOfBytes(hay: Uint8Array, needle: Uint8Array, from: number): number {
    if (needle.length === 0) return -1;
    for (let i = from; i + needle.length <= hay.length; i++) {
      let hit = true;
      for (let j = 0; j < needle.length; j++) {
        if (hay[i + j] !== needle[j]) {
          hit = false;
          break;
        }
      }
      if (hit) return i;
    }
    return -1;
  }

  private static bytesOf(text: string): Uint8Array {
    return new util.TextEncoder().encodeInto(text);
  }

  /** 解析 multipart/form-data：只取文件 part（filename），字段 part 忽略 */
  private static parseMultipart(bytes: Uint8Array, boundary: string): MultiPartPart[] {
    const out: MultiPartPart[] = [];
    const delimiter = WebAppScheme.bytesOf('--' + boundary);
    let cursor = WebAppScheme.indexOfBytes(bytes, delimiter, 0);
    while (cursor >= 0) {
      let start = cursor + delimiter.length;
      if (start + 1 < bytes.length && bytes[start] === 13 && bytes[start + 1] === 10) start += 2;
      const headerEnd = WebAppScheme.indexOfBytes(bytes, WebAppScheme.bytesOf('\r\n\r\n'), start);
      if (headerEnd < 0) break;
      const headerText = new util.TextDecoder('utf-8').decodeToString(bytes.slice(start, headerEnd));
      let bodyStart = headerEnd + 4;
      const next = WebAppScheme.indexOfBytes(bytes, delimiter, bodyStart);
      if (next < 0) break;
      let bodyEnd = next;
      if (bodyEnd >= 2 && bytes[bodyEnd - 2] === 13 && bytes[bodyEnd - 1] === 10) bodyEnd -= 2;
      const fieldMatch = /name="([^"]*)"/i.exec(headerText);
      const fileMatch = /filename="([^"]*)"/i.exec(headerText);
      const body = new Uint8Array(bodyEnd - bodyStart);
      body.set(bytes.subarray(bodyStart, bodyEnd));
      out.push({
        field: fieldMatch === null ? '' : fieldMatch[1],
        filename: fileMatch === null ? '' : fileMatch[1],
        data: body.buffer as ArrayBuffer
      });
      cursor = next;
    }
    return out;
  }

  /**
   * /api/events（SSE）：本机模式没有多端事件，但网页在 capabilities 加载完成前就会订阅。
   * 返回一个持续打开的 text/event-stream + 心跳，避免 404 重连与「实时同步连接断开」提示；
   * 将来要做本机事件推送时，往同一条流里写 event 即可。
   */
  private openEventStream(output: webview.WebResourceHandler): void {
    const response = new webview.WebSchemeHandlerResponse();
    response.setStatus(200);
    response.setStatusText('OK');
    response.setMimeType('text/event-stream');
    response.setEncoding('utf-8');
    response.setHeaderByName('Cache-Control', 'no-cache', true);
    response.setHeaderByName('Connection', 'keep-alive', true);
    output.didReceiveResponse(response);
    output.didReceiveResponseBody(textBuffer(': connected\n\n'));
    const timer = setInterval((): void => {
      try {
        output.didReceiveResponseBody(textBuffer(': ping\n\n'));
      } catch (e) {
        clearInterval(timer);
      }
    }, 15000);
    this.streams.push(timer);
  }

  private sendStatic(output: webview.WebResourceHandler, path: string): void {
    let rel = path;
    // 归一化重复斜杠：个别情况下内核会传 ////app/... 形态的相对地址
    while (rel.indexOf('//') >= 0) {
      rel = rel.split('//').join('/');
    }
    if (rel === '' || rel === '/') rel = '/index.html';
    if (rel.endsWith('/')) rel = rel + 'index.html';
    let data: Uint8Array | null = null;
    try {
      data = this.rm.getRawFileContentSync('web' + rel);
    } catch (e) {
      data = null;
    }
    if (data === null && extOf(rel) === '') {
      // SPA 路由（/page/xxx、/settings 等）回退到 index.html
      try {
        data = this.rm.getRawFileContentSync('web/index.html');
        rel = '/index.html';
      } catch (e) {
        data = null;
      }
    }
    if (data === null) {
      this.sendText(output, 'Not Found: ' + path, 404, 'text/plain');
      return;
    }
    this.sendBytes(output, denseBuffer(data), mimeOf(rel));
  }

  private sendText(output: webview.WebResourceHandler, text: string, status: number,
    mime: string): void {
    this.sendBytes(output, textBuffer(text), mime, status);
  }

  private sendBytes(output: webview.WebResourceHandler, data: ArrayBuffer, mime: string,
    status: number = 200): void {
    const response = new webview.WebSchemeHandlerResponse();
    response.setStatus(status);
    response.setStatusText(status === 200 ? 'OK' : (status === 404 ? 'Not Found' : 'Error'));
    response.setMimeType(mime);
    if (mime.startsWith('text/') || mime === 'application/json' || mime === 'application/javascript') {
      response.setEncoding('utf-8');
    }
    response.setHeaderByName('Cache-Control', 'no-cache', true);
    output.didReceiveResponse(response);
    output.didReceiveResponseBody(data);
    output.didFinish();
  }

  // ------------------------------------------------------------------
  // /api 路由：先覆盖阅读 / 编辑链路，其余逐步补齐
  // ------------------------------------------------------------------

  private async handleApi(method: string, path: string, search: string,
    bodyText: string): Promise<ReplyBody> {
    const query = new url.URLSearchParams(search.startsWith('?') ? search.substring(1) : search);

    // 收集箱列表走本地+中枢合并与离线回退（系统分享离线暂存后立即可见，不因中枢断网报 502）
    if (method === 'GET' && path === '/api/inbox/items') {
      return WebAppScheme.json(200, await this.inboxPayload());
    }
    if (method === 'DELETE' && path === '/api/inbox/items') {
      const body = bodyText.trim() === '' ? ({} as InboxDeleteBody) : JSON.parse(bodyText) as InboxDeleteBody;
      const rel = body.path === undefined ? '' : String(body.path);
      if (rel === '') {
        const payload: ErrorPayload = { error: '缺少要删除的路径' };
        return WebAppScheme.json(400, payload);
      }
      if (Repo.session.mode === 'local' || (Repo.session.isMember() && LocalStore.instance.fileExists(rel))) {
        await LocalStore.instance.deleteInboxFile(rel);
        if (Repo.session.isMember()) await LocalStore.instance.enqueue('delete', rel);
        this.scheduleSync();
        AppStorage.setOrCreate('dataVersion', Date.now());
        const payload: OkPayload = { ok: true };
        return WebAppScheme.json(200, payload);
      }
      if (WebAppScheme.proxyToHub(path)) {
        return await this.proxyJson(method, path, search, bodyText);
      }
      const payload: ErrorPayload = { error: '文件不存在' };
      return WebAppScheme.json(404, payload);
    }

    if (WebAppScheme.proxyToHub(path)) {
      return await this.proxyJson(method, path, search, bodyText);
    }

    if (method === 'GET' && path === '/api/auth/status') {
      const payload: AuthStatusPayload = { initialized: true, authed: true };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'POST' && (path === '/api/auth/login' || path === '/api/auth/setup')) {
      const payload: OkPayload = { ok: true };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'GET' && path === '/api/pages/tags') {
      const payload: TagsPayload = { tags: [] };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'GET' && path === '/api/settings') {
      const theme = await LocalStore.instance.setting('theme');
      const editorMode = await LocalStore.instance.setting('editor_mode');
      const aiWorkspace = await LocalStore.instance.setting('show_ai_workspace');
      const values: SettingsValues = {
        theme: theme === '' ? 'system' : theme,
        show_ai_workspace: aiWorkspace === '' ? '0' : aiWorkspace,
        editor_mode: editorMode === '' ? 'ir' : editorMode
      };
      const payload: SettingsPayload = { settings: values };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'PUT' && path === '/api/settings') {
      await this.saveSettings(bodyText);
      const payload: OkPayload = { ok: true };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'GET' && path === '/api/jobs') {
      return WebAppScheme.json(200, await this.localJobsPayload());
    }
    if (method === 'GET' && path === '/api/events/state') {
      // 网页每 3 秒用它对一次内容版本号：同步落地 / 全量扫描后要变，
      // 否则远端改动已经写进本机库，侧栏和首页仍停在旧列表上（表现为「不同步」）。
      const version = AppStorage.get<number>('dataVersion');
      const payload: RevisionPayload = { revision: version === undefined ? 0 : version };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'GET' && path === '/api/pages/list') {
      const pages = await Repo.listPages('');
      const payload: PagesPayload = { guideVersion: 0, pages: pages };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'GET' && path === '/api/files/list') {
      const dir = query.get('dir') === null ? '' : (query.get('dir') as string);
      const section = query.get('section') === null ? '' : (query.get('section') as string);
      const files = await Repo.files(dir, section);
      const payload: FilesPayload = { files: files };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'GET' && path === '/api/runtime/capabilities') {
      return WebAppScheme.json(200, this.capabilities());
    }
    if (method === 'GET' && path === '/api/search') {
      const q = query.get('q') === null ? '' : (query.get('q') as string);
      return WebAppScheme.json(200, await WebAppScheme.searchPayload(q));
    }
    if (method === 'POST' && (path === '/api/inbox/convert' || path === '/api/inbox/adopt' ||
      path === '/api/inbox/agent-task' || path === '/api/inbox/fetch-url')) {
      return WebAppScheme.unsupported('本机模式暂不支持该收集箱动作（需要中枢 Agent）');
    }
    if (method === 'GET' && path === '/api/tasks/board') {
      const payload: BoardPayload = {
        sessionId: '', completedTaskKeys: [], status: 'empty', answer: null,
        generatedAt: '', updatedAt: '', local: true, sourceNodeId: '', sourceNodeLabel: '',
        stale: false, autoDays: 0, dueAt: '', runId: '', error: ''
      };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'GET' && path === '/api/tasks/board/config') {
      const payload: BoardConfigBody = {
        autoDays: 0, options: [0, 7, 30, 90], generatedAt: '', dueAt: '', stale: false,
        running: false, runId: '', local: true, sourceNodeLabel: ''
      };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'POST' && (path === '/api/tasks/board/refresh' || path === '/api/tasks/board/complete')) {
      return WebAppScheme.unsupported('任务看板由中枢生成，本机模式不可刷新或勾选');
    }
    if (method === 'GET' && path === '/api/update/state') {
      const payload: UpdateStateBody = {
        supported: false, reason: '鸿蒙端通过应用市场更新', desktop: false,
        currentVersion: '1.5.26', commit: '', imageTag: '', busy: false, containerName: ''
      };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'GET' && path === '/api/sync/status') {
      return WebAppScheme.json(200, await this.syncStatus());
    }
    if (method === 'POST' && path === '/api/sync/pairing/join') {
      return await this.joinPairing(bodyText);
    }
    if (method === 'POST' && path === '/api/sync/config') {
      return await this.configureSync(bodyText);
    }
    if (method === 'POST' && path === '/api/sync/reconcile') {
      if (Repo.session.mode !== 'member') {
        const payload: ErrorPayload = { error: '当前未绑定中枢成员，无需对账' };
        return WebAppScheme.json(409, payload);
      }
      void SyncService.syncNow(undefined, false, true);
      const payload: OkPayload = { ok: true };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'GET' && path === '/api/sync/log') {
      // 日志落在 LocalStore.sync_log（SyncService 每轮对账/推送都会写一条）：
      // 抽屉靠这份响应里的 entries 与 status 显示内容，缺任何一项都会停在「读取中…」。
      const rows = await LocalStore.instance.listSyncLog(200);
      const entries: SyncLogEntryReply[] = [];
      let info = 0;
      let warn = 0;
      let error = 0;
      let changed = 0;
      let none = 0;
      let failed = 0;
      for (const row of rows) {
        entries.push({
          id: row.id,
          ts: row.ts,
          level: row.level,
          event: row.event,
          scope: 'member',
          detail: row.detail,
          outcome: row.outcome
        });
        if (row.level === 'info') info += 1;
        else if (row.level === 'warn') warn += 1;
        else if (row.level === 'error') error += 1;
        if (row.outcome === 'changed') changed += 1;
        else if (row.outcome === 'failed') failed += 1;
        else none += 1;
      }
      const byLevel: SyncLogLevelCounts = { info: info, warn: warn, error: error };
      const byScope: SyncLogScopeCounts = { hub: 0, member: entries.length, app: 0 };
      const byOutcome: SyncLogOutcomeCounts = { changed: changed, none: none, failed: failed };
      const byContent: SyncLogContentCounts = { raw: 0, concept: 0, entity: 0, agent: 0, other: 0 };
      const summary: SyncLogSummaryBody = {
        total: entries.length,
        byLevel: byLevel,
        byScope: byScope,
        byOutcome: byOutcome,
        byContent: byContent,
        byEvent: [],
        oldest: entries.length === 0 ? null : entries[entries.length - 1].ts,
        newest: entries.length === 0 ? null : entries[0].ts,
        retentionDays: 7,
        maxEntries: 200,
        filePath: '',
        fileSize: 0
      };
      const payload: SyncLogBody = {
        entries: entries,
        total: entries.length,
        hasMore: false,
        newestId: entries.length === 0 ? 0 : entries[0].id,
        oldestId: entries.length === 0 ? 0 : entries[entries.length - 1].id,
        summary: summary,
        status: await this.syncStatus()
      };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'DELETE' && path === '/api/sync/log') {
      await LocalStore.instance.clearSyncLog();
      const payload: OkPayload = { ok: true };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'GET' && path === '/api/graph') {
      return WebAppScheme.json(200, await this.graph(query));
    }
    if (method === 'POST' && path.startsWith('/api/pages/') && path.endsWith('/archive')) {
      const id = path.substring('/api/pages/'.length, path.length - '/archive'.length);
      await Repo.archivePage(id, true);
      const payload: OkPayload = { ok: true };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'POST' && path.startsWith('/api/pages/') && path.endsWith('/unarchive')) {
      const id = path.substring('/api/pages/'.length, path.length - '/unarchive'.length);
      await Repo.archivePage(id, false);
      const payload: OkPayload = { ok: true };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'DELETE' && path.startsWith('/api/pages/') &&
      path.lastIndexOf('/') === '/api/pages/'.length - 1) {
      const id = path.substring('/api/pages/'.length);
      await Repo.deletePage(id);
      this.scheduleSync();
      AppStorage.setOrCreate('dataVersion', Date.now());
      const payload: OkPayload = { ok: true };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'GET' && path.startsWith('/api/pages/by-title/')) {
      const title = decodeURIComponent(path.substring('/api/pages/by-title/'.length));
      const pages = await Repo.listPages('');
      const found = pages.find((p: PageMeta): boolean => p.title.toLowerCase() === title.toLowerCase());
      if (found === undefined) {
        const missing: ErrorPayload = { error: 'not found' };
        return WebAppScheme.json(404, missing);
      }
      const payload: IdPayload = { id: found.id };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'GET' && path.startsWith('/api/assets/')) {
      const parentId = path.substring('/api/assets/'.length);
      return WebAppScheme.json(200, await this.assetsPayload(parentId));
    }
    if (method === 'DELETE' && path === '/api/assets') {
      const body = bodyText.trim() === '' ? ({} as AssetDeleteBody) : JSON.parse(bodyText) as AssetDeleteBody;
      const parentId = body.parentId === undefined ? '' : String(body.parentId);
      const name = body.name === undefined ? '' : String(body.name);
      if (parentId === '' || name === '') {
        const payload: ErrorPayload = { error: '缺少 parentId 或 name' };
        return WebAppScheme.json(400, payload);
      }
      const rel = LocalStore.instance.deletePageAssetLocal(parentId, name);
      if (Repo.session.isMember()) await LocalStore.instance.enqueue('delete', rel);
      this.scheduleSync();
      const payload: OkPayload = { ok: true };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'GET' && path.startsWith('/api/pages/') && path.endsWith('/related')) {
      const id = path.substring('/api/pages/'.length, path.length - '/related'.length);
      return WebAppScheme.json(200, WebAppScheme.related(id));
    }
    if (method === 'GET' && path.startsWith('/api/pages/') && path.endsWith('/evidence')) {
      if (Repo.isHub()) {
        return await this.proxyJson(method, path, search, bodyText);
      }
      const id = path.substring('/api/pages/'.length, path.length - '/evidence'.length);
      const detail = await LocalStore.instance.pageById(id);
      if (detail === null) {
        const payload: ErrorPayload = { error: '页面不存在' };
        return WebAppScheme.json(404, payload);
      }
      const saved = await LocalStore.instance.evidence(detail.meta.path);
      if (saved !== '' && saved !== '{}') {
        const reply: ReplyBody = { status: 200, text: saved, mime: 'application/json' };
        return reply;
      }
      const empty: EmptyEvidencePayload = {
        pageId: id,
        pagePath: detail.meta.path,
        sources: [],
        contributions: []
      };
      return WebAppScheme.json(200, empty);
    }
    if (method === 'GET' && path.startsWith('/api/pages/')) {
      const id = path.substring('/api/pages/'.length);
      try {
        const detail: PageDetail = await Repo.page(id);
        return WebAppScheme.json(200, detail);
      } catch (e) {
        const payload: ErrorPayload = { error: '页面不存在' };
        return WebAppScheme.json(404, payload);
      }
    }
    if ((method === 'PUT' || method === 'POST') && path.startsWith('/api/pages/') &&
      path.lastIndexOf('/') === '/api/pages/'.length - 1) {
      const id = path.substring('/api/pages/'.length);
      return await this.savePage(id, bodyText);
    }
    if (method === 'POST' && path === '/api/pages') {
      return await this.createPage(bodyText);
    }
    if (method === 'GET' && path === '/api/files/preview') {
      const filePath = query.get('path') === null ? '' : (query.get('path') as string);
      const preview = await Repo.filePreview(filePath);
      return WebAppScheme.json(200, preview);
    }
    if (method === 'GET' && (path === '/api/files/raw' || path === '/api/files/download')) {
      const filePath = query.get('path') === null ? '' : (query.get('path') as string);
      if (filePath === '') {
        const payload: ErrorPayload = { error: '缺少 path' };
        return WebAppScheme.json(400, payload);
      }
      try {
        const bytes = LocalStore.instance.readFileBuffer(filePath);
        return WebAppScheme.binary(200, bytes, WebAppScheme.mimeOfFile(filePath));
      } catch (e) {
        const payload: ErrorPayload = { error: '文件不存在' };
        return WebAppScheme.json(404, payload);
      }
    }
    if (method === 'GET' && path === '/api/files/sections') {
      const payload: FileSectionsPayload = {
        sections: [
          { key: 'doc', dir: '原始资料/文档', label: '文档', hint: '报告、方案、合同等正式材料' },
          { key: 'chat', dir: '原始资料/对话', label: '对话', hint: '会议、聊天与访谈记录' },
          { key: 'idea', dir: '原始资料/灵感碎片', label: '灵感碎片', hint: '随手记的想法与片段' }
        ],
        defaultDir: '原始资料'
      };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'POST' && path === '/api/files/create') {
      // 原始资料下新建 .md / .txt：与桌面同一套分类与校验
      let body: FileCreateBody = {};
      try {
        body = JSON.parse(bodyText) as FileCreateBody;
      } catch (e) {
        body = {};
      }
      const rawName = body.name === undefined ? '' : String(body.name).trim();
      if (rawName === '') {
        const payload: ErrorPayload = { error: '文件名为空' };
        return WebAppScheme.json(400, payload);
      }
      const safeName = rawName.substring(rawName.lastIndexOf('/') + 1).replace(/[\\/:*?"<>|]/g, '-');
      const dot = safeName.lastIndexOf('.');
      const ext = dot < 0 ? '' : safeName.substring(dot + 1).toLowerCase();
      if (!(ext === 'md' || ext === 'markdown' || ext === 'txt')) {
        const payload: ErrorPayload = { error: '仅支持新建 .md / .txt 文件' };
        return WebAppScheme.json(400, payload);
      }
      const section = body.section === undefined ? '' : String(body.section);
      let dir = body.dir === undefined ? '' : String(body.dir).trim();
      if (dir === '') {
        if (section === 'chat') {
          const payload: ErrorPayload = { error: '「对话」目录专供对话沉积（save_chat），请新建到「文档」或「灵感碎片」' };
          return WebAppScheme.json(403, payload);
        }
        if (section === 'idea') dir = '原始资料/灵感碎片';
        else if (section === '' || section === 'doc') dir = '原始资料/文档';
        else {
          const payload: ErrorPayload = { error: '未知的资料分类：' + section };
          return WebAppScheme.json(400, payload);
        }
      }
      if (dir !== '原始资料' && !dir.startsWith('原始资料/')) {
        const payload: ErrorPayload = { error: '文件只能新建在「原始资料」下' };
        return WebAppScheme.json(403, payload);
      }
      try {
        const meta = await LocalStore.instance.createRawFile(dir, safeName);
        const rel = meta === null ? dir + '/' + safeName : meta.path;
        if (Repo.session.isMember()) {
          await LocalStore.instance.enqueue(ext === 'txt' ? 'file' : 'page', rel);
        }
        this.scheduleSync();
        const payload: FileCreateReply = {
          ok: true, path: rel, pageId: meta === null ? '' : meta.id
        };
        return WebAppScheme.json(200, payload);
      } catch (e) {
        const message = e instanceof Error ? e.message : '创建失败';
        const payload: ErrorPayload = { error: message };
        return WebAppScheme.json(message.startsWith('已存在同名') ? 409 : 400, payload);
      }
    }
    if (method === 'DELETE' && path === '/api/files') {
      // 原始资料删除：本机移到 .trash 并清索引；成员模式登记 delete 让中枢也删
      let body: FileDeleteBody = {};
      try {
        body = JSON.parse(bodyText) as FileDeleteBody;
      } catch (e) {
        body = {};
      }
      const rel = body.path === undefined ? '' : String(body.path);
      if (rel === '') {
        const payload: ErrorPayload = { error: '缺少要删除的路径' };
        return WebAppScheme.json(400, payload);
      }
      try {
        await LocalStore.instance.deleteFile(rel);
      } catch (e) {
        const payload: ErrorPayload = { error: e instanceof Error ? e.message : '删除失败' };
        return WebAppScheme.json(400, payload);
      }
      if (Repo.session.isMember()) await LocalStore.instance.enqueue('delete', rel);
      this.scheduleSync();
      AppStorage.setOrCreate('dataVersion', Date.now());
      const payload: OkPayload = { ok: true };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'GET' && path === '/api/trash') {
      const rows = await LocalStore.instance.listTrash();
      const items: TrashItemReply[] = [];
      let total = 0;
      for (const row of rows) {
        items.push({
          id: row.id, kind: row.kind, name: row.name, originalPath: row.originalPath,
          deletedAt: row.deletedAt, size: row.size, legacy: false
        });
        total += row.size;
      }
      const payload: TrashListReply = { items: items, count: items.length, totalSize: total };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'POST' && path === '/api/trash/restore') {
      let body: TrashIdsBody = {};
      try {
        body = JSON.parse(bodyText) as TrashIdsBody;
      } catch (e) {
        body = {};
      }
      const ids: string[] = [];
      if (body.ids !== undefined && Array.isArray(body.ids)) {
        for (const id of body.ids) {
          if (typeof id === 'string' && id !== '') ids.push(id);
        }
      }
      if (ids.length === 0) {
        const payload: ErrorPayload = { error: '请选择要恢复的项目' };
        return WebAppScheme.json(400, payload);
      }
      const rows = await LocalStore.instance.listTrash();
      const known = new Set<string>();
      for (const row of rows) known.add(row.id);
      const restored = await LocalStore.instance.restoreTrash(ids);
      const errors: TrashErrorReply[] = [];
      const restoredIds = new Set<string>();
      for (const item of restored) restoredIds.add(item.id);
      for (const id of ids) {
        if (!restoredIds.has(id)) errors.push({ id: id, error: known.has(id) ? '恢复失败' : '条目不存在' });
      }
      for (const item of restored) {
        if (Repo.session.isMember()) {
          await LocalStore.instance.enqueue(item.kind === 'page' ? 'page' : 'file', item.path);
        }
      }
      if (restored.length > 0) {
        this.scheduleSync();
        AppStorage.setOrCreate('dataVersion', Date.now());
      }
      const payload: TrashRestoreReply = { restored: restored, errors: errors };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'DELETE' && path === '/api/trash/all') {
      const rows = await LocalStore.instance.listTrash();
      await LocalStore.instance.purgeAllTrash();
      const items: TrashItemReply[] = [];
      for (const row of rows) {
        items.push({
          id: row.id, kind: row.kind, name: row.name, originalPath: row.originalPath,
          deletedAt: row.deletedAt, size: row.size, legacy: false
        });
      }
      if (items.length > 0) AppStorage.setOrCreate('dataVersion', Date.now());
      const payload: TrashDeleteReply = { deleted: items, errors: [] };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'DELETE' && path === '/api/trash') {
      let body: TrashIdsBody = {};
      try {
        body = JSON.parse(bodyText) as TrashIdsBody;
      } catch (e) {
        body = {};
      }
      const ids: string[] = [];
      if (body.ids !== undefined && Array.isArray(body.ids)) {
        for (const id of body.ids) {
          if (typeof id === 'string' && id !== '') ids.push(id);
        }
      }
      if (ids.length === 0) {
        const payload: ErrorPayload = { error: '请选择要永久删除的项目' };
        return WebAppScheme.json(400, payload);
      }
      const rows = await LocalStore.instance.listTrash();
      const wanted = new Set<string>();
      for (const id of ids) wanted.add(id);
      const items: TrashItemReply[] = [];
      for (const row of rows) {
        if (!wanted.has(row.id)) continue;
        items.push({
          id: row.id, kind: row.kind, name: row.name, originalPath: row.originalPath,
          deletedAt: row.deletedAt, size: row.size, legacy: false
        });
      }
      await LocalStore.instance.purgeTrash(ids);
      if (items.length > 0) AppStorage.setOrCreate('dataVersion', Date.now());
      const payload: TrashDeleteReply = { deleted: items, errors: [] };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'POST' && (path === '/api/settings/wipe' || path === '/api/settings/wipe-ai-logs')) {
      let body: PasswordBody = {};
      try {
        body = JSON.parse(bodyText) as PasswordBody;
      } catch (e) {
        body = {};
      }
      const password = body.password === undefined ? '' : String(body.password);
      if (password === '') {
        const payload: ErrorPayload = { error: '密码不能为空' };
        return WebAppScheme.json(400, payload);
      }
      if (path === '/api/settings/wipe') {
        const count = await LocalStore.instance.wipeKnowledge();
        // 清库后游标归零：下一轮全量对账重新开始（与 Android wipe 同口径）
        await Prefs.remove('syncCursor');
        await Prefs.remove('syncLastAt');
        await Prefs.remove('syncBackfillDone');
        await Prefs.remove('syncLastFullAt');
        AppStorage.setOrCreate('dataVersion', Date.now());
        SyncLog.add('warn', 'wipe', '已清除本机知识数据（' + count.toString() + ' 个文件）', 'changed');
        const payload: WipeReply = { ok: true, fileCount: count, reportCount: 0, cancelledJobs: 0 };
        return WebAppScheme.json(200, payload);
      }
      const count = await LocalStore.instance.wipeAiLogs();
      AppStorage.setOrCreate('dataVersion', Date.now());
      SyncLog.add('info', 'wipe-ai-logs', '已清空 AI 整理日志（' + count.toString() + ' 个文件）', 'none');
      const payload: WipeReply = { ok: true, fileCount: count, reportCount: 0, cancelledJobs: 0 };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'POST' && path === '/api/ideas') {
      return await this.saveIdea(bodyText);
    }
    if (method === 'GET' && path === '/api/customer-research') {
      const payload: CustomerResearchPayload = { tasks: [], rules: { workflow: '', titles: [] } };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'PUT' && path === '/api/customer-research/rules') {
      const payload: CustomerRulesPayload = { workflow: '', titles: [] };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'GET' && path === '/api/assistant/status') {
      const payload: AssistantStatusPayload = {
        running: false,
        modelConfigured: false,
        permission: { mode: 'auto', options: [] },
        dshVersion: '',
        profile: ''
      };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'GET' && path === '/api/assistant/sessions') {
      const payload: AssistantSessionsPayload = {
        sessions: [], sessionPolicy: { autoArchiveDays: 0 }, sessionGroups: []
      };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'GET' && path === '/api/assistant/models') {
      const payload: AssistantModelsPayload = { default: null, options: [] };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'GET' && path === '/api/assistant/runs/active') {
      const payload: ActiveRunsPayload = { runs: [] };
      return WebAppScheme.json(200, payload);
    }
    if (method === 'POST' && path.startsWith('/api/assistant/')) {
      return WebAppScheme.unsupported('本机模式未绑定中枢：先在设置 → 多端同步绑定中枢后再使用内置 Agent');
    }
    const notFound: ErrorPayload = { error: '本机 ArkWeb 原型尚未实现：' + method + ' ' + path };
    return WebAppScheme.json(404, notFound);
  }

  private static related(id: string): RelatedPayload {
    // 页面关联先返回空分组，界面能正常渲染；后续接 LocalStore 的双链/相似页
    const payload: RelatedPayload = { neighbors: [], similar: [], entities: [] };
    return payload;
  }

  private async savePage(id: string, bodyText: string): Promise<ReplyBody> {
    try {
      const body = JSON.parse(bodyText) as PageSaveBody;
      const content = body.content === undefined ? '' : String(body.content);
      const title = body.title === undefined ? '' : String(body.title);
      const type = body.type === undefined ? '' : String(body.type);
      let tags: string[] | null = null;
      if (body.tags !== undefined && Array.isArray(body.tags)) {
        tags = (body.tags as string[]).map((t: string): string => String(t));
      }
      const base = body.baseContent === undefined ? '' : String(body.baseContent);
      const result = await Repo.savePage(id, title, content, tags, type, base);
      this.scheduleSync();
      const payload: SavePayload = { meta: result.meta };
      return WebAppScheme.json(200, payload);
    } catch (e) {
      const payload: ErrorPayload = { error: e instanceof Error ? e.message : '保存失败' };
      return WebAppScheme.json(500, payload);
    }
  }

  private async createPage(bodyText: string): Promise<ReplyBody> {
    try {
      const body = JSON.parse(bodyText) as PageCreateBody;
      const dir = body.dir === undefined ? '' : String(body.dir);
      const title = body.title === undefined ? '未命名页面' : String(body.title);
      const meta = await Repo.createPage(dir, title, '');
      this.scheduleSync();
      const payload: SavePayload = { meta: meta };
      return WebAppScheme.json(200, payload);
    } catch (e) {
      const payload: ErrorPayload = { error: e instanceof Error ? e.message : '新建失败' };
      return WebAppScheme.json(500, payload);
    }
  }

  /**
   * 绑定中枢后，这些域直接转发给中枢（页面/文件/搜索/收集箱仍走 Repo 的模式分支）。
   *
   * member（成员）只持 lsync_ 同步令牌，中枢的 settings / graph / files / trash / update
   * 等普通接口只认 owner 登录态，转发过去一律 401；网页收到 401 会跳登录页，在 ArkWeb
   * 自定义 scheme 下变成整页导航，形成「首页 ↔ 正在加载页面」闪烁循环。所以成员端只
   * 转发服务端 requireAssistantAccess 放行的窄代理面，其余读本地同步数据。
   */
  private static proxyToHub(path: string): boolean {
    const mode = Repo.session.mode;
    if (mode === 'local') return false;
    if (mode === 'member') {
      // 旧控制台代理与权限修改是 owner 专属（显式 requireAuth），成员端 UI 不展示也不转发
      if (path.startsWith('/api/assistant/console') || path === '/api/assistant/permission') return false;
      // 控制台的高级设置项（settings/:ns）同样只认 owner
      if (path.startsWith('/api/agent-console/settings/')) return false;
      // /api/settings 整体只管 owner，但视频提炼配置是 requireAssistantAccess（成员可读）
      if (path === '/api/settings/video-config') return true;
      // /api/sync/status、/api/sync/log 等是 owner 视角；成员同步由数据层走 requireSyncAccess 接口，
      // 页面里的「同步状态」读本地空态即可，不能把整个 /api/sync/ 前缀透传给中枢
      return path.startsWith('/api/assistant/') || path.startsWith('/api/agent-console/') ||
        path.startsWith('/api/tasks/') || path.startsWith('/api/customer-research') ||
        path === '/api/ideas' || path.startsWith('/api/ideas/') || path.startsWith('/api/inbox/');
    }
    return path.startsWith('/api/assistant/') || path.startsWith('/api/agent-console/') ||
      path.startsWith('/api/tasks/') || path.startsWith('/api/customer-research') ||
      path.startsWith('/api/sync/') || path === '/api/graph' ||
      path === '/api/settings' || path === '/api/ideas' || path.startsWith('/api/ideas/') ||
      path === '/api/jobs' || path.startsWith('/api/jobs/') ||
      path === '/api/trash' || path.startsWith('/api/trash/') ||
      path.startsWith('/api/update/') || path.startsWith('/api/assets/') ||
      path.startsWith('/api/inbox/') || path.startsWith('/api/files/') ||
      path === '/api/runtime/agent-status';
  }

  private async proxyJson(method: string, path: string, search: string,
    bodyText: string): Promise<ReplyBody> {
    let httpMethod: http.RequestMethod = http.RequestMethod.GET;
    if (method === 'POST') httpMethod = http.RequestMethod.POST;
    else if (method === 'PUT') httpMethod = http.RequestMethod.PUT;
    else if (method === 'DELETE') httpMethod = http.RequestMethod.DELETE;
    else if (method === 'PATCH') httpMethod = 'PATCH' as http.RequestMethod;
    try {
      const result = await Repo.hub().raw(httpMethod, path + search, bodyText);
      const reply: ReplyBody = { status: result.status, text: result.body, mime: 'application/json' };
      return reply;
    } catch (e) {
      const payload: ErrorPayload = { error: e instanceof Error ? e.message : '中枢请求失败' };
      return WebAppScheme.json(502, payload);
    }
  }

  private openHubStream(output: webview.WebResourceHandler, path: string): void {
    const response = new webview.WebSchemeHandlerResponse();
    response.setStatus(200);
    response.setStatusText('OK');
    response.setMimeType('text/event-stream');
    response.setEncoding('utf-8');
    response.setHeaderByName('Cache-Control', 'no-cache', true);
    response.setHeaderByName('Connection', 'keep-alive', true);
    output.didReceiveResponse(response);
    void Repo.hub().streamRaw(path, (data: ArrayBuffer): void => {
      try {
        output.didReceiveResponseBody(data);
      } catch (e) {
        // 页面已卸载
      }
    }, (): void => {
      try {
        output.didFinish();
      } catch (e) {
        // 页面已卸载
      }
    }).catch((): void => {
      try {
        output.didFinish();
      } catch (e) {
        // 忽略
      }
    });
  }

  private static binary(status: number, bytes: ArrayBuffer, mime: string): ReplyBody {
    const reply: ReplyBody = { status: status, text: '', bytes: bytes, mime: mime };
    return reply;
  }

  private static mimeOfFile(path: string): string {
    const dot = path.lastIndexOf('.');
    const ext = dot < 0 ? '' : path.substring(dot + 1).toLowerCase();
    const found = MIME[ext];
    return found === undefined ? 'application/octet-stream' : found;
  }

  /** 把网页设置里的界面偏好落盘（主题 / 编辑模式 / AI 工作区），重启后仍生效 */
  private async saveSettings(bodyText: string): Promise<void> {
    if (bodyText.trim() === '') return;
    try {
      const body = JSON.parse(bodyText) as SettingsPatchBody;
      if (body.theme !== undefined && body.theme !== '') {
        await LocalStore.instance.setSetting('theme', String(body.theme));
      }
      if (body.editor_mode !== undefined && body.editor_mode !== '') {
        await LocalStore.instance.setSetting('editor_mode', String(body.editor_mode));
      }
      if (body.show_ai_workspace !== undefined && body.show_ai_workspace !== '') {
        await LocalStore.instance.setSetting('show_ai_workspace', String(body.show_ai_workspace));
      }
    } catch (e) {
      // 设置体解析失败不影响主流程
    }
  }

  private async assetsPayload(parentId: string): Promise<PageAssetsReply> {
    let title = '';
    try {
      const detail = await Repo.page(parentId);
      title = detail.meta.title;
    } catch (e) {
      title = '';
    }
    const assets: PageAssetReply[] = [];
    for (const asset of LocalStore.instance.listAssets(parentId)) {
      const item: PageAssetReply = {
        parentId: asset.parentId,
        name: asset.name,
        url: '/media/' + asset.parentId + '/' + asset.name,
        path: asset.path,
        ext: asset.ext,
        mime: asset.mime,
        size: asset.size,
        updatedAt: asset.updatedAt,
        referenced: asset.referenced
      };
      assets.push(item);
    }
    const parent: AssetParentBody = { id: parentId, title: title };
    const payload: PageAssetsReply = { parent: parent, assets: assets, remoteImages: [] };
    return payload;
  }

  private async handleAssetUpload(contentType: string, headerParent: string,
    bytes: Uint8Array): Promise<ReplyBody> {
    const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
    const boundary = match === null ? '' : (match[1] !== undefined && match[1] !== ''
      ? match[1] : (match[2] === undefined ? '' : match[2])).trim();
    if (boundary === '') {
      const payload: ErrorPayload = { error: '缺少 multipart boundary' };
      return WebAppScheme.json(400, payload);
    }
    const parts = WebAppScheme.parseMultipart(bytes, boundary);
    let parentId = headerParent;
    const files: MultiPartPart[] = [];
    for (const part of parts) {
      if (part.field === 'parent' && part.filename === '') {
        parentId = new util.TextDecoder('utf-8').decodeToString(new Uint8Array(part.data)).trim();
      } else if (part.filename !== '') {
        files.push(part);
      }
    }
    if (parentId === '') {
      const payload: ErrorPayload = { error: '缺少父项（parent）' };
      return WebAppScheme.json(400, payload);
    }
    if (files.length === 0) {
      const payload: ErrorPayload = { error: '没有图片' };
      return WebAppScheme.json(400, payload);
    }
    const saved: PageAssetReply[] = [];
    const errors: string[] = [];
    for (const file of files) {
      try {
        const asset = await LocalStore.instance.savePageAssetLocal(parentId, file.filename, file.data);
        if (Repo.session.isMember()) await LocalStore.instance.enqueue('file', asset.path);
        const item: PageAssetReply = {
          parentId: asset.parentId,
          name: asset.name,
          url: asset.url,
          path: asset.path,
          ext: asset.ext,
          mime: asset.mime,
          size: asset.size,
          updatedAt: asset.updatedAt,
          referenced: true
        };
        saved.push(item);
      } catch (e) {
        errors.push(file.filename + '：' + (e instanceof Error ? e.message : '保存失败'));
      }
    }
    if (saved.length === 0) {
      const payload: ErrorPayload = { error: errors.join('；') === '' ? '图片保存失败' : errors.join('；') };
      return WebAppScheme.json(400, payload);
    }
    this.scheduleSync();
    const payload: AssetUploadReply = { saved: saved, errors: errors, appended: false };
    return WebAppScheme.json(200, payload);
  }

  private async handleUpload(contentType: string, bytes: Uint8Array): Promise<ReplyBody> {
    const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
    const boundary = match === null ? '' : (match[1] !== undefined && match[1] !== ''
      ? match[1] : (match[2] === undefined ? '' : match[2])).trim();
    if (boundary === '') {
      const payload: ErrorPayload = { error: '缺少 multipart boundary' };
      return WebAppScheme.json(400, payload);
    }
    const parts = WebAppScheme.parseMultipart(bytes, boundary);
    const saved: InboxUploaded[] = [];
    const skipped: InboxSkipped[] = [];
    for (const part of parts) {
      if (part.filename === '') continue;
      try {
        const rel = await LocalStore.instance.importInboxFile(part.filename, part.data);
        if (Repo.session.isMember()) await LocalStore.instance.enqueue('file', rel);
        const item: InboxUploaded = { path: rel, name: part.filename };
        saved.push(item);
      } catch (e) {
        const item: InboxSkipped = {
          name: part.filename,
          reason: e instanceof Error ? e.message : '写入失败'
        };
        skipped.push(item);
      }
    }
    const payload: InboxUploadReply = { saved: saved, skipped: skipped };
    if (saved.length > 0) this.scheduleSync();
    return WebAppScheme.json(200, payload);
  }

  /** 记想法：本机写进收集箱（与原生「记想法」同一落点） */
  private async saveIdea(bodyText: string): Promise<ReplyBody> {
    try {
      const body = JSON.parse(bodyText) as IdeaBody;
      const content = body.content === undefined ? '' : String(body.content).trim();
      if (content === '') {
        const payload: ErrorPayload = { error: '想法内容不能为空' };
        return WebAppScheme.json(400, payload);
      }
      // 走 Repo 而不是 LocalStore：成员模式下 Repo 会把新文件登记进同步 outbox
      const rel = await Repo.saveInboxText('想法', content);
      this.scheduleSync();
      const name = rel.substring(rel.lastIndexOf('/') + 1);
      const payload: IdeaReply = { ok: true, path: rel, title: name.replace(/\.md$/, '') };
      return WebAppScheme.json(200, payload);
    } catch (e) {
      const payload: ErrorPayload = { error: e instanceof Error ? e.message : '保存失败' };
      return WebAppScheme.json(500, payload);
    }
  }

  private static unsupported(message: string): ReplyBody {
    const payload: UnsupportedBody = { error: message };
    return WebAppScheme.json(501, payload);
  }

  /** 运行时能力位：本机 / 成员模式不跑 Agent，中枢绑定后才出现 Agent 相关入口 */
  private capabilities(): CapabilitiesPayload {
    const mode = Session.instance.mode;
    const hasHub = mode === 'hub' || mode === 'member';
    const features: CapabilityFeatures = {
      agent: hasHub,
      agentAdmin: false,
      agentConsole: hasHub,
      videoConfig: hasHub,
      agentAccess: false,
      // 任务队列（/api/jobs）只认 owner 登录态，成员端不展示，避免拉取时 401
      jobs: mode === 'hub',
      onlyOffice: false,
      serverUpdate: false,
      apkUpdate: false,
      ddns: false,
      backup: hasHub,
      fileExtraction: false
    };
    const payload: CapabilitiesPayload = {
      runtime: 'harmony-local',
      localFirst: true,
      agentMode: hasHub ? 'hub' : 'unavailable',
      nativeActions: ['share-text', 'share-file', 'file-picker', 'voice-record', 'export'],
      syncRoles: ['none', 'member'],
      features: features
    };
    return payload;
  }

  private static async searchPayload(q: string): Promise<SearchPayload> {
    const hits = await Repo.search(q);
    const pages = await Repo.listPages('');
    const byId = new Map<string, PageMeta>();
    for (const page of pages) byId.set(page.id, page);
    const out: WebSearchHit[] = [];
    for (const hit of hits) {
      const isFile = hit.type === 'file';
      const meta = byId.get(hit.id);
      const ageDays = meta === undefined ? 0 : Math.floor(
        (Date.now() - new Date(meta.updated_at).getTime()) / 86400000);
      const mapped: WebSearchHit = {
        refType: isFile ? 'file' : 'page',
        refId: hit.id,
        title: hit.title,
        path: hit.path,
        heading: '',
        snippet: hit.snippet,
        score: 0,
        evidence: ['关键词'],
        updated_at: hit.updated_at,
        type: meta === undefined ? '' : meta.type,
        tags: meta === undefined ? [] : meta.tags,
        ageDays: ageDays
      };
      out.push(mapped);
    }
    const payload: SearchPayload = { hits: out };
    return payload;
  }

  private async inboxPayload(): Promise<InboxPayload> {
    // 中枢 / 成员模式走中枢列表（Repo.inboxList 已按运行形态分支）
    const data = await Repo.inboxList();
    const items = data.items;
    for (const item of items) {
      if (item.status === undefined || item.status === '') item.status = 'pending';
      if (item.category === undefined || item.category === '') {
        item.category = inboxCategoryOfExt(item.ext);
      }
      if (item.capability === undefined || item.capability === null || item.capability === '') {
        item.capability = inboxCapabilityOfExt(item.ext, item.video !== undefined && item.video !== null);
      }
      if (item.hint === undefined) {
        item.hint = inboxHintOfCapability(item.capability);
      }
      if (item.derivedPath === '') item.derivedPath = null;
      if (item.adoptedPath === '') item.adoptedPath = null;
      if (item.mtime === undefined) {
        const parsed = Date.parse(item.updated_at);
        item.mtime = Number.isNaN(parsed) ? Date.now() : parsed;
      }
    }
    const payload: InboxPayload = {
      dir: '收集箱',
      derivedDir: '收集箱/转换结果',
      counts: data.counts,
      items: items
    };
    return payload;
  }

  /**
   * 本机/成员模式的 /api/jobs 桩：按同步轮带下来的灵感提炼队列状态输出
   * （对齐 Android EngramLocalServer /api/jobs），供侧栏渲染「提炼中 / 提炼失败」徽标。
   */
  private async localJobsPayload(): Promise<JobsPayload> {
    const active: JobItem[] = [];
    const recent: JobItem[] = [];
    let nextId = 1;
    const emit = async (settingKey: string, status: string, into: JobItem[]): Promise<void> => {
      const raw = await LocalStore.instance.setting(settingKey);
      if (raw === '') return;
      try {
        const parsed = JSON.parse(raw) as string[];
        if (!Array.isArray(parsed)) return;
        for (const p of parsed) {
          if (typeof p !== 'string' || p.trim() === '') continue;
          into.push({
            id: nextId,
            kind: 'idea_distill',
            status: status,
            stage: status === 'failed' ? '提炼失败' : '提炼中',
            progress: 0,
            payload: { path: p }
          });
          nextId += 1;
        }
      } catch (e) {
        // 坏 JSON 忽略
      }
    };
    await emit('sync_idea_distill_pending', 'running', active);
    await emit('sync_idea_distill_failed', 'failed', recent);
    return {
      active: active,
      recent: recent,
      queue: { running: active.length > 0 }
    };
  }

  /** 本机图谱：从页面正文的 [[双链]] 现算节点与边（死链画成 dead: 节点） */
  private async graph(query: url.URLSearchParams): Promise<GraphPayload> {
    const pages = await Repo.local.allPages();
    const visible = pages.filter((p: PageMeta): boolean => !p.path.startsWith('AIWorks/'));
    const byTitle = new Map<string, PageMeta>();
    for (const page of visible) byTitle.set(page.title.toLowerCase(), page);
    const nodes: GraphNode[] = [];
    const ids = new Set<string>();
    for (const page of visible) {
      nodes.push({
        id: page.id,
        label: page.title,
        group: page.type,
        raw: page.path.startsWith('原始资料/'),
        words: page.word_count,
        tags: page.tags,
        updatedAt: page.updated_at === undefined ? '' : page.updated_at.substring(0, 10)
      });
      ids.add(page.id);
    }
    const edges: GraphEdge[] = [];
    const dead = new Set<string>();
    const rows = await Repo.local.pageLinkRows(400);
    const linkRe = /\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g;
    for (const row of rows) {
      if (!ids.has(row.id)) continue;
      // 代码块 / 行内代码里的 [[...]] 只是示例，不当作双链
      const text = row.content.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`]*`/g, ' ');
      linkRe.lastIndex = 0;
      let match = linkRe.exec(text);
      while (match !== null) {
        const title = match[1].trim();
        if (title !== '') {
          const target = byTitle.get(title.toLowerCase());
          if (target !== undefined && ids.has(target.id)) {
            if (target.id !== row.id) {
              const edge: GraphEdge = { from: row.id, to: target.id };
              edges.push(edge);
            }
          } else {
            const deadId = 'dead:' + title;
            if (!dead.has(deadId)) {
              dead.add(deadId);
              nodes.push({
                id: deadId, label: title, group: 'dead', raw: false, words: 0,
                tags: [], updatedAt: ''
              });
            }
            const edge: GraphEdge = { from: row.id, to: deadId };
            edges.push(edge);
          }
        }
        match = linkRe.exec(text);
      }
    }
    // 局部模式：scope=page 时只保留该页 2 跳内的节点（简化：保留直接邻居）
    const scope = query.get('scope');
    const centerId = query.get('id');
    if (scope === 'page' && centerId !== null) {
      const keep = new Set<string>([centerId]);
      for (const edge of edges) {
        if (edge.from === centerId) keep.add(edge.to);
        if (edge.to === centerId) keep.add(edge.from);
      }
      const keptNodes = nodes.filter((n: GraphNode): boolean => keep.has(n.id));
      const keptEdges = edges.filter((e: GraphEdge): boolean =>
        keep.has(e.from) && keep.has(e.to));
      const payload: GraphPayload = {
        nodes: keptNodes,
        edges: keptEdges,
        meta: { totalPages: visible.length, returnedPages: keptNodes.length, truncated: false }
      };
      return payload;
    }
    const payload: GraphPayload = {
      nodes: nodes,
      edges: edges,
      meta: { totalPages: visible.length, returnedPages: nodes.length, truncated: false }
    };
    return payload;
  }

  /** 本机写入落盘后合并成一轮推送：网页保存/上传/删除不该等下一次回前台才同步。 */
  private scheduleSync(): void {
    if (Repo.session.mode !== 'member') return;
    // 3 秒防抖还没到就切到后台时，Native 侧也要知道还有待推工作（否则不会申请后台宽限）
    SyncService.markPendingWork();
    if (this.syncTimer >= 0) clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout((): void => {
      this.syncTimer = -1;
      void SyncService.syncNow().catch((): void => {
        // 失败会落到 syncState，下次回前台或定时同步再补
      });
    }, 3000);
  }

  /** 本机原型里的同步状态：读当前会话与最近一次同步结果，不再固定返回「未配置」。 */
  private async syncStatus(): Promise<SyncStatusBody> {
    // 网页每几秒就会轮询一次状态：顺手补心跳，比依赖 setInterval 更不怕后台冻结
    SyncService.maybeAutoSync();
    const session = Repo.session;
    const mode = session.mode;
    const role = mode === 'member' ? 'member' : (mode === 'hub' ? 'hub' : 'none');
    const enabled = role !== 'none';
    let pending = 0;
    if (role === 'member') {
      try {
        pending = (await LocalStore.instance.pendingOutbox()).length;
      } catch (e) {
        pending = 0;
      }
    }
    const memberName = await Prefs.get('syncMemberName', '');
    const stateValue = AppStorage.get<string>('syncState');
    const state = stateValue === undefined ? '' : stateValue;
    const detailValue = AppStorage.get<string>('syncDetail');
    const detail = detailValue === undefined ? '' : detailValue;
    const lastSyncAt = await Prefs.get('syncLastAt', '');
    const payload: SyncStatusBody = {
      enabled: enabled,
      role: role,
      pending: pending,
      pendingPulls: 0,
      peers: [],
      hubUrl: enabled ? session.hubUrl : '',
      deviceLabel: role === 'member' ? (memberName === '' ? session.hubName : memberName) : '本机',
      deviceLabelSource: role === 'member' ? 'member-config' : (role === 'hub' ? 'hub' : ''),
    connected: enabled && state !== 'error',
    syncing: state === 'syncing',
    running: state === 'syncing',
    lastSyncAt: lastSyncAt,
    lastError: state === 'error' ? detail : '',
    categories: await SyncService.syncCategories(),
    background: SyncService.backgroundState(),
    protocol: SyncService.SYNC_PROTOCOL_VERSION,
    supportedKinds: SyncService.SYNC_KINDS,
    localVersion: '',
    localCommit: ''
  };
  if (role === 'member') {
    const hubInfo = SyncService.currentHubInfo();
    if (hubInfo !== null) payload.hub = hubInfo;
  }
  return payload;
}

  /** 网页「邀请链接配对」：与桌面同一套校验——先让中枢 verify 令牌，再落到本机会话。 */
  private async joinPairing(bodyText: string): Promise<ReplyBody> {
    let body: SyncJoinBody = {};
    try {
      body = JSON.parse(bodyText) as SyncJoinBody;
    } catch (e) {
      body = {};
    }
    const invite = parseInviteLink(body.link === undefined ? '' : String(body.link));
    if (invite === null) {
      const payload: ErrorPayload = { error: '邀请链接无效，请从中枢重新复制或扫码' };
      return WebAppScheme.json(400, payload);
    }
    if (Repo.session.mode === 'hub') {
      const payload: ErrorPayload = { error: '本设备已作为中枢，请先退出中枢角色' };
      return WebAppScheme.json(409, payload);
    }
    let name = invite.name;
    try {
      const verified = await WebAppScheme.verifyPairing(invite.hubUrl, invite.token);
      if (verified.name !== undefined && verified.name !== '') name = verified.name;
    } catch (e) {
      const payload: ErrorPayload = { error: WebAppScheme.pairingError(e) };
      return WebAppScheme.json(400, payload);
    }
    try {
      await Session.instance.bindMember(invite.hubUrl, invite.token);
    } catch (e) {
      const payload: ErrorPayload = { error: e instanceof Error ? e.message : '绑定失败' };
      return WebAppScheme.json(400, payload);
    }
    await Prefs.put('syncMemberName', name);
    void SyncService.syncNow();
    const payload: SyncJoinReply = { ok: true, name: name, hubUrl: invite.hubUrl };
    return WebAppScheme.json(200, payload);
  }

  /** 网页「手动绑定 / 解除绑定」：只处理成员绑定相关字段，双栈/局域网等在原型里忽略。 */
  private async configureSync(bodyText: string): Promise<ReplyBody> {
    let body: SyncConfigBody = {};
    try {
      body = JSON.parse(bodyText) as SyncConfigBody;
    } catch (e) {
      body = {};
    }
  const ok: OkPayload = { ok: true };
  if (body.categories !== undefined) {
    const error = await SyncService.saveSyncCategories(body.categories);
    if (error !== '') {
      const payload: ErrorPayload = { error: error };
      return WebAppScheme.json(400, payload);
    }
    if (Repo.session.mode === 'member') void SyncService.syncNow(undefined, false, true);
  }
  const touches = body.role !== undefined || body.enabled !== undefined ||
    body.hub_url !== undefined || body.hub_token !== undefined;
    if (!touches) return WebAppScheme.json(200, ok);
    const role = body.role === undefined ? '' : String(body.role);
    if (role === 'hub') {
      const payload: ErrorPayload = { error: '鸿蒙端暂不支持作为同步中枢' };
      return WebAppScheme.json(400, payload);
    }
    if (role === 'none' || (body.enabled !== undefined && body.enabled === false)) {
      if (Repo.session.mode === 'member') {
        // 网页里「解除绑定」应留在本机库继续用，不能走 logout（那会把界面切到连接页）
        await Session.instance.unbindMember();
        SyncService.stopPeriodic();
      } else if (Repo.session.mode !== 'local') {
        await Session.instance.logout();
      }
      return WebAppScheme.json(200, ok);
    }
    const hubUrl = body.hub_url === undefined ? '' : String(body.hub_url).trim();
    let token = body.hub_token === undefined ? '' : String(body.hub_token).trim();
    if (hubUrl === '' && Repo.session.mode !== 'member') {
      const payload: ErrorPayload = { error: '请填写中枢地址与绑定令牌' };
      return WebAppScheme.json(400, payload);
    }
    const targetUrl = hubUrl === '' ? Repo.session.hubUrl : hubUrl;
    if (token === '' && Repo.session.mode === 'member' &&
      normalizeHubUrl(targetUrl) === Repo.session.hubUrl) {
      // 「保存修改」不回显令牌：地址没变就沿用当前绑定
      token = Repo.session.hubToken;
    }
    if (token === '') {
      const payload: ErrorPayload = { error: '请填写绑定令牌' };
      return WebAppScheme.json(400, payload);
    }
    let name = '';
    try {
      const verified = await WebAppScheme.verifyPairing(targetUrl, token);
      if (verified.name !== undefined) name = verified.name;
    } catch (e) {
      const payload: ErrorPayload = { error: WebAppScheme.pairingError(e) };
      return WebAppScheme.json(400, payload);
    }
    try {
      await Session.instance.bindMember(targetUrl, token);
    } catch (e) {
      const payload: ErrorPayload = { error: e instanceof Error ? e.message : '绑定失败' };
      return WebAppScheme.json(400, payload);
    }
    await Prefs.put('syncMemberName', name);
    void SyncService.syncNow();
    return WebAppScheme.json(200, ok);
  }

  /** 用邀请令牌向中枢确认成员身份；401/403 等由 pairingError 翻成用户能懂的提示。 */
  private static async verifyPairing(hubUrl: string, token: string): Promise<SyncVerifyReply> {
    const probe = new HubClient();
    probe.setBase(hubUrl);
    probe.bearer = token;
    const text = await probe.json(http.RequestMethod.GET, '/api/sync/pairing/verify');
    const parsed = JSON.parse(text) as SyncVerifyReply;
    if (parsed.ok !== true) {
      throw new HubError(0, '中枢无法确认配对，请检查中枢角色及版本');
    }
    return parsed;
  }

  private static pairingError(error: Object): string {
    if (error instanceof HubError) {
      if (error.status === 401 || error.status === 403) return '邀请令牌已失效，请在中枢重新生成邀请';
      if (error.status === 409) return '目标设备当前不是同步中枢';
      if (error.message !== '') return error.message;
    }
    return '无法连接配对中枢，请检查网络和邀请链接中的地址后重试';
  }

  private static json(status: number, payload: Object): ReplyBody {
    const reply: ReplyBody = { status: status, text: JSON.stringify(payload) };
    return reply;
  }
}
