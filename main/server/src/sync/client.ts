import { syncAllowed, PREFERENCE_KEYS } from './categories.js';
import { preferenceValue, mergePreference, preferenceWins } from './preferences.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline as streamPipeline } from 'node:stream/promises';
import { FormData as UndiciFormData } from 'undici';
import { emit } from '../lib/events.js';
import { noteAppWrite } from '../lib/appWrites.js';
import { getSetting, setSetting } from '../lib/db.js';
import { lookup } from 'node:dns/promises';
import { consumeSseStream } from '../lib/sseStream.js';
import { dualStackConfig, dualStackFetch, dualStackStatus, type HostFamilyStatus } from './dualStack.js';
import {
  classifyBase,
  hostOf,
  hostnameOf,
  normalizeAnnouncedLan,
  pickWinner,
  planProbes,
  type SyncChannelKind,
  type SyncLinkCandidate,
  type SyncLinkStatus,
} from './link.js';
import { safeJoin, syncPageFile, movePage, markPageDeleted, PagePathTakenError } from '../lib/vault.js';
import { atomicTempPath, classifyBrainEntry, isInboxPath, isNestedVaultPath, isTransientBrainPath } from '../lib/brainPaths.js';
import { isRawPath } from '../lib/rawSections.js';
import { remapRawSourcePaths } from '../pipeline/rawSourceRemap.js';
import { moveToTrash } from '../lib/trash.js';
import { enqueuePagePipeline } from '../jobs.js';
import { applyEvidenceSnapshot, collectEvidenceForPage, type EvidenceSnapshot } from './rows.js';
import { formatBytes, formatDuration, logSyncEvent, recentSyncLog, type SyncLogEntry } from './eventLog.js';
import { describeOpList, describeOpSummary, flattenChangeLines, formatLineDelta, isNoteworthyOp, pickReplaySamples, summarizeBoardChange, summarizeDelete, summarizeMove, summarizePageChange, summarizeSessionChange, type SyncOpSummary } from './opText.js';
import { isDistilledPath } from '../pipeline/sourceLedger.js';
import { BOARD_SYNC_ID } from '../assistant/boardCore.js';
import {
  boardWins,
  collectBoardPayload,
  collectSessionSnapshot,
  deleteSessionWithTombstone,
  deviceLabel,
  isSystemSession,
  listSessionTombstones,
  mergeBoardPayload,
  mergeSessionSnapshot,
  removeSessionTombstone,
  repairSessionOriginLabel,
  sessionContentHash,
  sessionFingerprint,
  sessionManifest,
  sessionUpdatedAt,
  type BoardPayload,
  type SessionSnapshot,
} from './sessions.js';
import { HUB_DEVICE_LABEL, learnDeviceLabelFromHub } from './deviceLabel.js';
import {
  clearPendingOps,
  loadPendingOps,
  pendingPathGuards,
  persistPendingOp,
  removePendingOp,
} from './pendingOps.js';
import {
  collectResearchSnapshot,
  mergeResearchSnapshot,
  researchContentHash,
  researchManifest,
  researchUpdatedAt,
  type ResearchSnapshot,
} from './research.js';
import {
  currentNodeId,
  getCursor,
  getPageSyncRevision,
  setCursor,
  setPageSyncRevision,
  type SyncKind,
} from './store.js';
import {
  capabilitiesSupportKind,
  HUB_UNSUPPORTED_KIND_CODE,
  isSyncKind,
  legacyCapabilities,
  normalizeCapabilities,
  parseSyncProtocol,
  SYNC_KINDS,
  SYNC_PROTOCOL_VERSION,
  type SyncCapabilities,
} from './protocol.js';

/**
 * 节点端同步客户端：
 *  - 本端写入 → enqueueLocalChange() 入队 → 顺序 POST /api/sync/push（ack 返回 hub 合并后的权威内容）
 *  - hub 广播 → SSE 长连接实时接收 → origin='sync' 写入本地（触发本地 page-changed，前端自动刷新）
 *  - 重连先补拉 changes?since=cursor，落后过多（oplog 裁剪）或首次接入走全量对账
 *  - 断网期间本端照常工作；队列在内存中，重启丢失的未推改动由全量对账补推
 *  所有文件读写均先经 safeJoin 限定在 brain 根目录内。
 */

export interface HubConnectionInfo {
  /** 中枢版本号（旧中枢取不到时为空串） */
  version: string;
  /** 中枢构建提交号（短） */
  commit: string;
  /** 中枢同步协议版本（旧中枢按 1 处理） */
  protocol: number;
  /** 中枢声明支持的同步类型 */
  supportedKinds: SyncKind[];
  /** true = 旧中枢，没有提供协议协商端点 */
  legacy: boolean;
  fetchedAt: string;
  /** 本端支持但中枢不支持的同步类型（当前无法同步） */
  unsupportedKinds: SyncKind[];
  /** 因中枢版本较旧而暂存、等中枢更新后自动补推的类型 */
  heldKinds: SyncKind[];
  /** 最近一次拉取中枢身份失败的原因（成功时为空串） */
  error?: string;
}

export interface ClientStatus {
  enabled: boolean;
  connected: boolean;
  /** 首次接入的引导阶段（全量对账 + 从头补拉）尚未走完：面板据此显示「同步中」而不是干等 */
  syncing: boolean;
  /** 全量对账（首次接入 / 手动触发 / 周期自愈）正在执行：首页状态条据此显示「同步中」 */
  reconciling: boolean;
  hubUrl: string;
  hubToken: string;
  nodeId: string;
  cursor: number;
  pending: number;
  pendingPulls: number;
  lastSyncAt: string | null;
  lastError: string | null;
  /** 本端声明的同步协议版本与支持类型 */
  protocol: number;
  supportedKinds: SyncKind[];
  /** 成员端：中枢身份与协议能力（未绑定/未探测到时为 null） */
  hub: HubConnectionInfo | null;
  /** 当前连接通道（局域网 / IPv6 / IPv4 / 断开）与候选探测明细；未启用同步时为 null */
  link: SyncLinkStatus | null;
  log: SyncLogEntry[];
}

/** 全量对账的触发原因：日志里必须能看出「这一轮是谁触发的」，否则只有一条「对账完成」看不出因果 */
export type ReconcileReason = 'bootstrap' | 'manual' | 'heal' | 'oplog-gap';

const REASON_LABELS: Record<ReconcileReason, string> = {
  bootstrap: '接入/配置变更',
  manual: '手动触发',
  heal: '周期自愈',
  'oplog-gap': '落后超过保留窗口',
};

export function syncConfigEnabled(): boolean {
  return getSetting('sync_enabled') === '1' && Boolean(getSetting('sync_hub_url')) && Boolean(getSetting('sync_hub_token'));
}

/** 是否配置过 hub 连接（含停用状态）：配置过 hub 的实例永远不充当 hub 角色 */
export function hubConfigured(): boolean {
  return Boolean(getSetting('sync_hub_url'));
}

interface QueueItem {
  kind: SyncKind;
  target: string;
  oldPath?: string;
  /** 会话删除：本地已经删了，推的是「删除」而不是快照 */
  deleted?: boolean;
  /** 删除发生时刻：推给中枢做「删除 vs 更新谁更新」的裁决 */
  deletedAt?: string;
  /** 持久化 outbox 行 id（page/file/delete/move）：推送收口后按它删行 */
  dbId?: number;
}

const queue: QueueItem[] = [];
const pendingTargets = new Set<string>();
/** 推送在途期间收到的同页广播（等 ack 后按版本决定是否应用） */
const stashed = new Map<string, { seq: number; kind: SyncKind; target: string; old_path: string; revision: number; content?: string; evidence?: EvidenceSnapshot }>();

/**
 * 中枢协议能力与「旧中枢不支持的类型」暂存队列：
 * 旧中枢收到新 SyncKind 会返回 400「未知同步类型」。以前这被当永久失败直接丢弃，
 * 本机改动就永远不会同步。现在这类条目进 heldQueue 保留在内存（page/file 等本来就
 * 持久化在 outbox），等中枢升级后重新拉到 hub-info / 能力变化时自动补推。
 */
type StoredHubInfo = Omit<HubConnectionInfo, 'unsupportedKinds' | 'heldKinds'>;
let hubIdentity: StoredHubInfo | null = null;
let hubInfoFetchedAt = 0;
let hubInfoError = '';
let hubInfoLastLogged = '';
let hubInfoTimer: ReturnType<typeof setInterval> | null = null;
let hubInfoInflight: Promise<void> | null = null;
const heldQueue: QueueItem[] = [];
const hubRejectedKinds = new Set<SyncKind>();
const heldKindsLogged = new Set<SyncKind>();
const unknownOpKinds = new Set<string>();
let unknownOpReconcileTimer: ReturnType<typeof setTimeout> | null = null;
/** 兜底重探周期：60 秒（SSE 重连与远程更新完成另有即时重探；旧值 5 分钟会让刚更新的中枢被误报成落后） */
const HUB_INFO_REFRESH_MS = 60_000;

const SYNC_KIND_LABELS: Record<SyncKind, string> = {
  page: '页面',
  file: '文件',
  delete: '删除',
  move: '改名',
  session: '内置 Agent 会话',
  board: '任务看板',
  preference: '设置',
  research: '客户洞察',
};

let running = false;
/**
 * 「已连上中枢」的判定不是「SSE 长连接已建立」，而是「最近一次与中枢的通信成功」：
 * 首次接入要先做全量对账、再从头补拉整个 oplog，可能持续数分钟，其间 SSE 还没开，
 * 旧口径会让面板一直显示「未连接」，用户以为根本没连上（重启后水位已推进才显示正常）。
 */
let connected = false;
/** 首次接入引导（全量对账 + 补拉重放）是否仍在进行：SSE 连上即结束 */
let syncing = false;
/** 引导开始时刻：中枢长时间不可达时，不能让界面永远停在「同步中」 */
let bootstrapStartedAt = 0;
const BOOTSTRAP_STALE_MS = 5 * 60_000;
let lastSyncAt: string | null = null;
let lastError: string | null = null;
let backoffMs = 1000;
let loopPromise: Promise<void> | null = null;
let streamAbort: AbortController | null = null;
let pushing = false;
let pushInflight: Promise<void> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
/** 推送失败重试退避（3s 起、倍增、30s 封顶；任一推送成功即复位） */
let pushRetryMs = 3000;
/** 拉取失败待补拉文件（path → 远端 hash + mtime），成功后移除。
 *  mtime 用于补拉成功后把本地文件时间对齐中枢：对账用 mtime 判断「谁更新」，
 *  不随身对齐会让刚拉下来的内容看起来是「本端刚改的」，下一轮又把旧内容推回去。 */
const pendingFilePulls = new Map<string, { hash: string; mtime: number }>();
/** 会话快照待补拉（远端 hash + 来源端），成功后移除（会话正文比文件大，失败必须留待重试；
 *  来源端一并留着——补拉同样要能标出「来自哪台设备」，不能因为是重试就把来源丢了） */
const pendingSessionPulls = new Map<string, { hash: string; nodeId: string; nodeLabel: string }>();
/** 客户调研快照待补拉（远端 hash），成功后移除（与会话同理：报告正文可能不小，失败必须留待重试） */
const pendingResearchPulls = new Map<string, { hash: string }>();
let pullRetryTimer: ReturnType<typeof setInterval> | null = null;
let healTimer: ReturnType<typeof setInterval> | null = null;
let reconcileRunning = false;
let reconcileRequested = false;

/**
 * 断联台账：记录「什么时候开始连不上、连续失败几次」，连上后补一条恢复记录。
 * 用户的疑问经常是「刚才是不是断过、断了多久、我改的东西会不会丢」，
 * 只写一条 disconnected 回答不了——所以断开与恢复都要写清时长与期间积压的改动。
 */
let disconnectedSince: number | null = null;
let disconnectAttempts = 0;

/** 与中枢通信成功：若此前处于断联状态，补一条「已恢复」记录（含断开时长与积压队列） */
function markConnected(source: string): void {
  // 通道记账可能还停在上一次失败上（比如中枢刚重启：数据面已经通了，但最近一轮探测还是「都不通」）：
  // 这时补一次探测把状态追上，否则界面会显示「已断开」而同步其实正常。
  // 探测自带 20 秒节流，不会因为这里被高频调用而变吵。
  if (linkChannel === 'offline') void probeLinkChannel();
  if (disconnectedSince === null) return;
  const ms = Date.now() - disconnectedSince;
  disconnectedSince = null;
  const attempts = disconnectAttempts;
  disconnectAttempts = 0;
  logEvent('info', 'reconnected', `已重新连上中枢（${source}），共断开 ${formatDuration(ms)}、重试 ${attempts} 次`
    + `${queue.length ? `；期间本机有 ${queue.length} 项改动已排队，正在补推` : '；期间本端没有待推送的改动'}`, {
    ms,
    attempts,
    source,
    pending: queue.length,
  });
}

/** 与中枢通信失败：首次失败才记台账，其后只累计次数（避免每轮重连都写一条） */
function markDisconnected(error: unknown): void {
  if (disconnectedSince === null) disconnectedSince = Date.now();
  disconnectAttempts += 1;
  void error;
}

/**
 * 补拉条目的人话描述：拿本端当前内容当基准，说清「中枢把哪个文件改成了什么样」。
 * 页面条目同时把改动正文采样带出来（返回的 summary），补拉记录才能列出「改了什么」。
 */
function describeReplayOp(op: any): { text: string; summary: SyncOpSummary | null } {
  const target = String(op.target || '');
  const kind = String(op.kind || '');
  if (kind === 'page') {
    const before = readPageRaw(target);
    const after = String(op.content ?? '');
    const summary = summarizePageChange(target, before, after);
    if (summary.verb === 'same') return { text: `页面「${summary.title}」正文与中枢一致（只推进版本号）`, summary: null };
    return {
      text: `中枢${summary.verb === 'add' ? '新增' : '修改'}页面「${summary.title}」（${formatLineDelta(summary.added, summary.removed)}）`,
      summary,
    };
  }
  if (kind === 'delete') return { text: `中枢删除「${target}」`, summary: null };
  if (kind === 'move') return { text: `中枢改名「${String(op.old_path || '')}」→「${target}」`, summary: null };
  if (kind === 'file') return { text: `中枢更新文件「${target}」`, summary: null };
  // 客户调研记录的快照正文由客户端按需拉 /api/sync/research，补拉 op 里只带 hash
  if (kind === 'research') return { text: `中枢更新客户调研记录「${target}」`, summary: null };
  return { text: `${kind} ${target}`, summary: null };
}

/** 只留前 3 个文件名做例子，避免大库对账把一行撑成几千字 */
function pushSample(bucket: string[], path: string): void {
  if (bucket.length < 3) bucket.push(path);
}

/** 「（如「A」「B」）」；没有样本时为空串 */
function sampleText(samples: string[]): string {
  if (!samples.length) return '';
  return `（如${samples.map((item) => `「${pageName(item)}」`).join('')}）`;
}

/** 样本里显示成短名：页面用文件名（不带目录与扩展名），附件保留完整相对路径 */
function pageName(relPath: string): string {
  if (/\.(md|markdown)$/i.test(relPath)) {
    return path.posix.basename(relPath).replace(/\.(md|markdown)$/i, '');
  }
  return relPath;
}

// ---------- 同步事件日志 ----------
// 统一走 sync/eventLog：落盘留存、结构化字段，中枢/成员两条链路共用一份。
// 这里只保留成员端视角的薄封装；老事件名（connected/reconcile-done/oplog-trimmed…）全部保留——
// 端到端测试与前端事件标签都按事件名对照。

export type { SyncLogEntry };

/** 成员端事件入口（结构化字段进 eventLog，前端可展开/筛选/导出） */
function logEvent(
  level: SyncLogEntry['level'],
  event: string,
  detail?: string,
  data?: Record<string, unknown>,
): SyncLogEntry {
  return logSyncEvent(level, event, { detail, data, scope: 'member' });
}

/** { page: 2, file: 1 } → 「页面 2 · 文件 1」，用于推送/补拉的批次摘要 */
function kindSummary(counts: Partial<Record<SyncKind, number>>): string {
  const labels: Record<SyncKind, string> = {
    page: '页面',
    file: '文件',
    delete: '删除',
    move: '移动',
    session: '会话',
    board: '任务看板',
    preference: '界面偏好',
    research: '客户调研',
  };
  const parts = (Object.keys(labels) as SyncKind[])
    .filter((kind) => Number(counts[kind] || 0) > 0)
    .map((kind) => `${labels[kind]} ${counts[kind]}`);
  return parts.length ? parts.join(' · ') : '无内容变更';
}

export function hubUrl(): string {
  return (getSetting('sync_hub_url') || '').replace(/\/+$/, '');
}

export function hubToken(): string {
  return getSetting('sync_hub_token') || '';
}

function authHeaders(): Record<string, string> {
  return { authorization: `Bearer ${hubToken()}` };
}

/**
 * ── 连接通道择优：局域网 → IPv6 → IPv4（都不通即「已断开」） ─────────────────────────
 *
 * 中枢在 /api/sync/announce 里通告自己的内网地址；成员端把「内网地址 + 中枢主地址」排成
 * 候选逐个探测（1.5 秒超时），第一个通的作为当前通道。于是家里/公司这类同网段场景自动走
 * 局域网直连（低延迟、不占公网、不绕隧道），出门（蜂窝/别处 Wi-Fi）自动回到主地址，再由
 * 双栈策略选 IPv6/IPv4。**探不到局域网时行为与历史版本完全一致**——跨网段、容器网络、
 * VPN、蜂窝网络都会自然落到这条路上。
 *
 * 通道判定的来源要诚实，界面才不说谎：
 *  - 局域网：候选本身是内网字面量，连上即局域网；
 *  - IPv6/IPv4：走主地址时取双栈记账（设置页「双栈连接」显示的就是它）；
 *    双栈策略被显式关掉时没有记账，退回按域名解析出的协议族判断；
 *  - 断开：候选全部探测失败（保留原地址继续重试，本机改动照常排队）。
 *
 * 探测只打中枢自己的通告端点（带令牌），不做网段扫描、不多播发现——Android 权限与
 * Docker 容器多播都不好搞，而「中枢通告 + 成员探测」已经够用且代价可控。
 */

/** 探测节流：断线重连循环每轮都重探一遍会让退避失去意义 */
const LINK_PROBE_MIN_INTERVAL_MS = 20_000;
/** 局域网候选的探测超时：不可路由地址通常毫秒级失败，1.5 秒足够 */
const LINK_PROBE_LAN_TIMEOUT_MS = 1500;
/** 健康期间的定期复探：从公司回到家、或局域网恢复后要能自动升回局域网 */
const LINK_REPROBE_INTERVAL_MS = 10 * 60_000;
/** 中枢通告的内网地址在这里落一份：重启后第一轮就能走局域网，不必先绕一次公网 */
const LINK_LAN_URLS_SETTING = 'sync_lan_urls';
/** 「优先局域网」开关（设置页「局域网优先」）：只有显式存过 '0' 才算关，老库默认开 */
const LINK_PREFER_LAN_SETTING = 'sync_prefer_lan';

const CHANNEL_LABELS: Record<SyncChannelKind, string> = {
  lan: '局域网直连',
  ipv6: 'IPv6 直连',
  ipv4: 'IPv4 直连',
  offline: '未连接',
};

/** 当前实际在用的基地址；null = 还没择优过，按配置的中枢地址走 */
let activeBase: string | null = null;
/** 中枢通告过的内网地址（懒加载：模块求值时数据库可能还没建表） */
let announcedLanCache: string[] | null = null;
let linkCandidates: SyncLinkCandidate[] = [];
let linkChannel: SyncChannelKind = 'offline';
let linkLatencyMs: number | null = null;
let linkSince: string | null = null;
let linkProbedAt: string | null = null;
let lastProbeRoundAt = 0;
let probeInflight: Promise<void> | null = null;
let linkTimer: ReturnType<typeof setInterval> | null = null;

function loadAnnouncedLan(): string[] {
  try {
    const raw = getSetting(LINK_LAN_URLS_SETTING);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

/** 中枢通告的内网地址（首次用到时才读设置） */
function announcedLanUrls(): string[] {
  if (announcedLanCache === null) announcedLanCache = loadAnnouncedLan();
  return announcedLanCache;
}

export function linkPreferLan(): boolean {
  return getSetting(LINK_PREFER_LAN_SETTING) !== '0';
}

export function setLinkPreferLan(value: boolean): void {
  setSetting(LINK_PREFER_LAN_SETTING, value ? '1' : '0');
}

/** 当前实际使用的基地址：择优命中就用命中的那条，否则回落到配置的中枢地址 */
export function activeHubBase(): string {
  return activeBase || hubUrl();
}

/** 忘掉上一个中枢学到的东西：改绑定/解绑后不能拿旧中枢的内网地址去连新中枢 */
export function resetLinkBinding(): void {
  activeBase = null;
  linkCandidates = [];
  linkChannel = 'offline';
  linkLatencyMs = null;
  linkSince = null;
  linkProbedAt = null;
  lastProbeRoundAt = 0;
  try {
    setSetting(LINK_LAN_URLS_SETTING, '[]');
  } catch { /* 设置写失败不影响同步本身 */ }
  announcedLanCache = [];
}

/** 记住中枢通告的内网地址：本轮与下次启动都用它先试局域网 */
function rememberAnnouncedLan(urls: string[]): void {
  announcedLanCache = urls;
  try {
    setSetting(LINK_LAN_URLS_SETTING, JSON.stringify(urls));
  } catch { /* 同上 */ }
}

/** 探测失败原因：超时/连不上给一句人话，其余截断保留（完整信息在同步详情里） */
function describeLinkError(error: unknown, timeoutMs: number): string {
  const text = error instanceof Error ? error.message : String(error || '');
  if (/abort/i.test(text) || (error instanceof Error && error.name === 'AbortError')) {
    return `探测超时（${timeoutMs} 毫秒）`;
  }
  if (/fetch failed|econnrefused|etimedout|ehostunreach|enetunreach|socket hang up|other side closed|network/i.test(text)) {
    return '连不上';
  }
  return text.slice(0, 60) || '连不上';
}

/**
 * 每个候选的探测超时。
 *
 * 局域网候选是 IP 字面量，双栈策略本来就不介入（不记账），1.5 秒硬超时随便打断都没副作用；
 * 中枢主地址走域名，探测用的就是真实请求那条双栈路径——**超时必须比真实请求更宽松**，
 * 否则「探测超时」会被记进双栈的失败次数（那是真实请求的账本），把界面上的 IPv6/IPv4
 * 判定带偏，还会出现「探测说断开、同步其实正常」。
 */
function probeTimeoutMs(kind: 'lan' | 'hub'): number {
  if (kind === 'lan') return LINK_PROBE_LAN_TIMEOUT_MS;
  return Math.max(LINK_PROBE_LAN_TIMEOUT_MS, dualStackConfig().connectTimeoutMs + 1000);
}

interface AnnounceProbe {
  ok: boolean;
  latencyMs: number | null;
  error?: string;
  lan: string[];
}

/**
 * 一次候选探测：打中枢的连接通告端点（带令牌）。
 * 既证明这个地址可达，又顺手取回中枢的内网地址清单——一举两得，所以不另设 ping 端点。
 */
async function probeAnnounce(base: string, timeoutMs: number): Promise<AnnounceProbe> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const startedAt = Date.now();
  try {
    const res = await dualStackFetch(`${base}/api/sync/announce`, {
      headers: authHeaders(),
      signal: ctrl.signal,
    }, dualStackConfig(), {
      onEvent: (event) => logEvent(event.level, event.event, event.detail, event.data),
    });
    if (!res.ok) return { ok: false, latencyMs: null, error: `中枢返回 ${res.status}`, lan: [] };
    const data: any = await res.json().catch(() => null);
    if (!data || data.ok !== true) return { ok: false, latencyMs: null, error: '中枢应答异常', lan: [] };
    return { ok: true, latencyMs: Date.now() - startedAt, lan: normalizeAnnouncedLan(data.lan, hubUrl()) };
  } catch (error) {
    return { ok: false, latencyMs: null, error: describeLinkError(error, timeoutMs), lan: [] };
  } finally {
    clearTimeout(timer);
  }
}

/** 走中枢主地址（域名）时到底是 IPv6 还是 IPv4 */
async function detectHubChannel(base: string): Promise<SyncChannelKind> {
  const literal = classifyBase(base);
  if (literal) return literal;
  const host = hostnameOf(base);
  const entry = dualStackStatus().find((item) => item.host === host);
  // 双栈记账是「实际在用的协议族」的唯一可信来源（与设置页显示同一份）
  if (entry) return entry.family === 4 ? 'ipv4' : 'ipv6';
  // 双栈策略被显式关掉时没有记账：按域名解析出的协议族判断（两族齐全时系统默认 IPv6 优先）
  try {
    const records = await lookup(host, { all: true });
    if (records.some((record) => record.family === 6)) return 'ipv6';
    if (records.some((record) => record.family === 4)) return 'ipv4';
  } catch { /* 解析失败不属于通道问题：交给正常请求报错 */ }
  return 'ipv4';
}

/**
 * 跑一轮择优探测并切换基地址。
 * @param force 忽略节流（进程启动、配置变更、定期复探）
 */
export async function probeLinkChannel(force = false): Promise<void> {
  if (!syncConfigEnabled()) return;
  if (probeInflight) return probeInflight;
  const now = Date.now();
  if (!force && now - lastProbeRoundAt < LINK_PROBE_MIN_INTERVAL_MS) return;
  probeInflight = runProbeRound().finally(() => {
    probeInflight = null;
  });
  return probeInflight;
}

async function runProbeRound(): Promise<void> {
  const preferLan = linkPreferLan();
  const hubBase = hubUrl();
  if (!hubBase) return;
  const results: SyncLinkCandidate[] = [];
  let learned: string[] | null = null;

  // 最多两轮：第一轮从中枢取回内网地址清单，第二轮把它们探掉
  // （清单会随家宽前缀/网段变化，所以每次进程启动都要重新学一遍）
  for (let pass = 0; pass < 2; pass += 1) {
    for (const target of planProbes({ hubBase, announcedLan: announcedLanUrls(), preferLan })) {
      if (results.some((item) => item.url === target.url)) continue;
      const probe = await probeAnnounce(target.url, probeTimeoutMs(target.kind));
      results.push({
        kind: target.kind,
        label: target.label,
        url: target.url,
        ok: probe.ok,
        latencyMs: probe.latencyMs,
        error: probe.error,
      });
      if (target.kind === 'hub' && probe.ok && probe.lan.length) learned = probe.lan;
      // 局域网已经通了就不必再探剩下的：这一轮的目的就是找到最快那条路
      if (target.kind === 'lan' && probe.ok && preferLan) break;
    }
    if (learned) {
      const changed = learned.join('|') !== announcedLanUrls().join('|');
      rememberAnnouncedLan(learned);
      learned = null;
      // 刚学到（或清单变了）的地址要立刻探一轮，否则这一轮仍然只走了公网
      if (changed) continue;
    }
    break;
  }

  linkCandidates = results;
  linkProbedAt = new Date().toISOString();
  lastProbeRoundAt = Date.now();

  const winner = pickWinner(results, preferLan);
  if (!syncConfigEnabled()) return;
  if (!winner) {
    // 全部不可达：保留原基地址继续重试，状态置「已断开」（本机改动照常排队）
    linkChannel = 'offline';
    linkLatencyMs = null;
    return;
  }

  const nextBase = winner.url;
  const nextChannel: SyncChannelKind = winner.kind === 'lan' ? 'lan' : await detectHubChannel(nextBase);
  if (!syncConfigEnabled()) return;
  const previousBase = activeBase;
  const baseChanged = nextBase !== previousBase;
  const channelChanged = nextChannel !== linkChannel;
  activeBase = nextBase;
  linkLatencyMs = winner.latencyMs;
  linkChannel = nextChannel;

  if (baseChanged || channelChanged) {
    linkSince = new Date().toISOString();
    logEvent('info', 'link-changed',
      `连接通道：${CHANNEL_LABELS[nextChannel]}（${hostOf(nextBase)}，延迟 ${winner.latencyMs ?? '?'} 毫秒）`,
      { channel: nextChannel, base: nextBase, latencyMs: winner.latencyMs, previous: previousBase || hubUrl() });
    // 基地址换了一条链路：中断当前 SSE，让常驻循环用新地址重连。
    // 进行中的文件传输各自持有自己的连接，不受影响；只有长连接需要重建。
    if (baseChanged && streamAbort) {
      try {
        streamAbort.abort();
      } catch { /* 已结束 */ }
    }
  }
}

/** 通道现状（`/api/sync/status` 的 link 字段）；未启用同步时为 null，界面据此整块隐藏 */
export function linkStatus(): SyncLinkStatus | null {
  if (!syncConfigEnabled()) return null;
  const base = activeBase || '';
  return {
    channel: linkChannel,
    url: linkChannel === 'offline' ? '' : base,
    host: base ? hostOf(base) : '',
    latencyMs: linkLatencyMs,
    since: linkSince,
    probedAt: linkProbedAt,
    preferLan: linkPreferLan(),
    candidates: linkCandidates,
  };
}

/**
 * 「优先局域网」开关变更：记一条日志并立刻按新策略重选一次，用户不必等下一轮探测。
 * 与双栈连接一样只影响后续建连，不需要重启同步客户端。
 */
export function configureLinkPreferLan(value: boolean): void {
  const before = linkPreferLan();
  setLinkPreferLan(value);
  if (before === value) return;
  logEvent('info', 'link-config', value
    ? '已启用「优先局域网」：同一局域网内优先走内网直连，探不到时按 IPv6 → IPv4 自动降级'
    : '已关闭「优先局域网」：只按配置的中枢地址连接', { preferLan: value });
  void probeLinkChannel(true).catch(() => { /* 探测失败由下一轮重试 */ });
}

function sha256Text(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function sha256Buf(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

const MAX_LOCAL_HASH_CACHE = 5000;
const localFileHashCache = new Map<string, { mtimeMs: number; size: number; hash: string }>();

/** 带 (mtimeMs, size) 缓存的本端文件哈希：避免周期对账每 15 分钟把全库大附件同步读盘两遍 */
function cachedLocalFileSha256(absPath: string): string {
  const st = fs.statSync(absPath);
  const hit = localFileHashCache.get(absPath);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    return hit.hash;
  }
  const hash = sha256Buf(fs.readFileSync(absPath));
  if (localFileHashCache.size >= MAX_LOCAL_HASH_CACHE) {
    const oldest = localFileHashCache.keys().next().value;
    if (oldest !== undefined) localFileHashCache.delete(oldest);
  }
  localFileHashCache.set(absPath, { mtimeMs: st.mtimeMs, size: st.size, hash });
  return hash;
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function readPageRaw(relPath: string): string | null {
  try {
    const abs = safeJoin(relPath);
    if (!fs.existsSync(abs)) return null;
    return fs.readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
}

/** 源文件修改时间（ms；读取失败按 0 = 最旧，与 hub 端裁决口径一致） */
function mtimeMsOf(relPath: string): number {
  try {
    return fs.statSync(safeJoin(relPath)).mtimeMs;
  } catch {
    return 0;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      sleepAbort = null;
      resolve();
    }
    sleepAbort = done;
  });
}

/** 中断在途退避 sleep：stopClient 时让后台循环立即退出，避免配置变更等待最长 30s */
let sleepAbort: (() => void) | null = null;

/**
 * 连接中枢的唯一出口（含 SSE 长连接、文件上传下载）：
 * 基地址取「连接通道择优」的结果（局域网优先，探不到才用配置的中枢地址）；
 * 走域名时按双栈策略选协议族——默认 IPv6 优先，IPv6 连不上改用 IPv4，IPv4 用稳后定期回探。
 * 协议族只在建连那一刻选定：一次传输全程用同一条连接，中途不会被换走。
 */
async function hubRequest(pathname: string, init: RequestInit = {}): Promise<Response> {
  return dualStackFetch(activeHubBase() + pathname, init, dualStackConfig(), {
    onEvent: (event) => {
      logEvent(event.level, event.event, event.detail, event.data);
    },
  });
}

/** 协议族现状（设置页「双栈连接」直接展示；IP 直连的中枢不产生条目） */
export function dualStackHosts(): HostFamilyStatus[] {
  return dualStackStatus();
}

async function getJson(pathname: string): Promise<any> {
  const res = await hubRequest(pathname, { headers: authHeaders() });
  if (!res.ok) throw new Error(`hub 返回 ${res.status}: ${pathname}`);
  return res.json();
}

async function postJson(pathname: string, body: unknown): Promise<any> {
  const res = await hubRequest(pathname, {
    method: 'POST',
    headers: { ...authHeaders(), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    // 保留原有 message 形状（isPermanentPushError 用正则匹配状态码），另挂结构化 code/body：
    // 新版中枢对「未知同步类型」返回 code=hub-unsupported-kind，旧枢纽则从错误文本里识别。
    let code = '';
    try {
      const parsed = JSON.parse(text) as { code?: unknown };
      code = String(parsed?.code || '');
    } catch { /* 非 JSON 错误体 */ }
    const err = new Error(`hub 返回 ${res.status}: ${text.slice(0, 200)}`) as Error & {
      status?: number; code?: string; body?: string;
    };
    err.status = res.status;
    err.code = code;
    err.body = text.slice(0, 2000);
    throw err;
  }
  return res.json();
}

/** 中枢协议能力协商请求参数（SSE / changes / hub-info 共用） */
function hubProtocolQuery(): string {
  return `protocol=${SYNC_PROTOCOL_VERSION}&kinds=${encodeURIComponent(SYNC_KINDS.join(','))}`;
}

/** 当前生效的中枢能力：优先中枢声明，叠加运行时被旧中枢 400 拒绝过的类型 */
function currentHubCapabilities(): SyncCapabilities | null {
  if (!hubIdentity) return null;
  let kinds = [...hubIdentity.supportedKinds];
  if (hubRejectedKinds.size) kinds = kinds.filter((kind) => !hubRejectedKinds.has(kind));
  return { protocol: hubIdentity.protocol, supportedKinds: kinds, legacy: hubIdentity.legacy };
}

function hubSupportsKind(kind: SyncKind): boolean {
  const caps = currentHubCapabilities();
  // 还没探测到中枢能力时乐观发送：旧中枢不认识的类型会由 400 识别并暂存，不会丢
  return caps ? capabilitiesSupportKind(caps, kind) : true;
}

function unsupportedHubKinds(): SyncKind[] {
  const caps = currentHubCapabilities();
  if (!caps) return [];
  return SYNC_KINDS.filter((kind) => !capabilitiesSupportKind(caps, kind));
}

function heldHubKinds(): SyncKind[] {
  const seen = new Set<SyncKind>();
  for (const item of heldQueue) seen.add(item.kind);
  return SYNC_KINDS.filter((kind) => seen.has(kind));
}

function hubInfoForStatus(): HubConnectionInfo | null {
  if (!syncConfigEnabled() || !hubIdentity) return null;
  return {
    ...hubIdentity,
    supportedKinds: [...hubIdentity.supportedKinds],
    unsupportedKinds: unsupportedHubKinds(),
    heldKinds: heldHubKinds(),
    error: hubInfoError || undefined,
  };
}

/** 旧中枢/版本未知时的保守能力：支持协商引入前已有的类型（PROTOCOL_1_KINDS） */
function applyLegacyHubInfo(version: string, commit: string, source: string): void {
  const caps = legacyCapabilities();
  applyHubInfo({
    version,
    commit,
    protocol: caps.protocol,
    supportedKinds: caps.supportedKinds,
    legacy: true,
  }, source);
}

/** 应用中枢身份/能力；能力变化时释放暂存队列并记录一条可读日志 */
function applyHubInfo(raw: Partial<StoredHubInfo> | null | undefined, source: string): void {
  if (!raw) return;
  const parsedProtocol = parseSyncProtocol(raw.protocol);
  let next: StoredHubInfo;
  if (parsedProtocol !== null && parsedProtocol >= 2) {
    const caps = normalizeCapabilities(parsedProtocol, raw.supportedKinds);
    next = {
      version: String(raw.version || ''),
      commit: String(raw.commit || ''),
      protocol: caps.protocol,
      supportedKinds: caps.supportedKinds,
      legacy: false,
      fetchedAt: new Date().toISOString(),
    };
  } else {
    const caps = legacyCapabilities();
    next = {
      version: String(raw.version || ''),
      commit: String(raw.commit || ''),
      protocol: caps.protocol,
      supportedKinds: raw.supportedKinds?.length ? [...raw.supportedKinds] : caps.supportedKinds,
      legacy: true,
      fetchedAt: new Date().toISOString(),
    };
  }
  const prev = hubIdentity;
  hubIdentity = next;
  hubInfoError = '';
  // 中枢能力声明覆盖旧中枢 400 的推断：只有中枢明确声明支持时才解除拒绝标记
  if (!next.legacy) {
    for (const kind of Array.from(hubRejectedKinds)) {
      if (next.supportedKinds.includes(kind)) hubRejectedKinds.delete(kind);
    }
  }
  const signature = `${next.version}|${next.commit}|${next.protocol}|${next.supportedKinds.join(',')}|${next.legacy}`;
  if (signature !== hubInfoLastLogged) {
    hubInfoLastLogged = signature;
    const versionText = next.version ? `v${next.version}${next.commit ? ` · ${next.commit}` : ''}` : '版本未知';
    if (next.legacy) {
      logEvent('warn', 'hub-legacy', `中枢 ${versionText} 未提供同步协议协商（旧版本中枢）：已按协议 1 保守兼容，部分较新功能可能不可用`, {
        hubVersion: next.version || undefined,
        commit: next.commit || undefined,
        source,
      });
    } else {
      logEvent('info', 'hub-info', `中枢 ${versionText} · 同步协议 v${next.protocol}（支持 ${next.supportedKinds.length} 类同步）`, {
        hubVersion: next.version || undefined,
        commit: next.commit || undefined,
        protocol: next.protocol,
        source,
      });
    }
  }
  const capsChanged = !prev
    || prev.legacy !== next.legacy
    || prev.protocol !== next.protocol
    || prev.supportedKinds.join(',') !== next.supportedKinds.join(',');
  if (capsChanged) releaseHeldQueue();
  void source;
}

/**
 * 拉取中枢身份与协议能力；旧中枢没有 /api/sync/hub-info（404）时尝试从 update/state 补版本。
 * 并发调用合并为同一个请求；`force=true` 忽略 15 秒节流。
 */
function refreshHubInfo(force = false, timeoutMs = 10_000): Promise<void> {
  if (!syncConfigEnabled()) return Promise.resolve();
  if (!force && Date.now() - hubInfoFetchedAt < 15_000) return Promise.resolve();
  if (hubInfoInflight) return hubInfoInflight;
  const run = (async () => {
    try {
      const res = await hubRequest(`/api/sync/hub-info?${hubProtocolQuery()}`, {
        headers: authHeaders(),
        signal: AbortSignal.timeout(timeoutMs),
      });
      hubInfoFetchedAt = Date.now();
      if (res.ok) {
        const data = await res.json() as Partial<StoredHubInfo>;
        if (data && typeof data === 'object' && parseSyncProtocol(data.protocol) !== null) {
          applyHubInfo(data, 'hub-info');
        } else {
          applyLegacyHubInfo('', '', 'hub-info-invalid');
        }
        return;
      }
      if (res.status === 404 || res.status === 405) {
        // 旧中枢不认识 hub-info：版本号尽量从 /api/update/state 获取（旧版可能仅 owner 可用）
        let version = '';
        let commit = '';
        try {
          const st = await hubRequest('/api/update/state', {
            headers: authHeaders(),
            signal: AbortSignal.timeout(8000),
          });
          if (st.ok) {
            const state = await st.json() as { currentVersion?: string; commit?: string };
            version = String(state?.currentVersion || '');
            commit = String(state?.commit || '');
          }
        } catch { /* 取不到版本号就留空，不影响按旧中枢兼容处理 */ }
        applyLegacyHubInfo(version, commit, 'legacy-fallback');
        return;
      }
      hubInfoError = `中枢身份接口返回 ${res.status}`;
    } catch (error: any) {
      hubInfoError = String(error?.message || error);
    }
  })();
  hubInfoInflight = run.finally(() => {
    hubInfoInflight = null;
  });
  return hubInfoInflight;
}

/**
 * 立即重探中枢身份/能力（忽略 15 秒节流、并发合并）：
 * 中枢远程更新完成、检查更新或读取更新状态发现提交号变化时调用，
 * 避免「中枢已经是新构建，`sync/status` 仍带旧提交号导致界面继续显示中枢落后/版本不一致」。
 */
export function refreshHubInfoNow(): Promise<void> {
  return refreshHubInfo(true);
}

/**
 * `/api/sync/status` 读取前的身份刷新：非强制（15 秒节流，SSE 断流会重置时间戳）、短超时 1.5 秒。
 * 正常中枢几毫秒返回；断流/切网后第一次读 sync/status 就能拿到新身份，中枢不可达时也不拖慢本地状态接口。
 */
export function refreshHubInfoForStatus(): Promise<void> {
  return refreshHubInfo(false, 1500);
}

/** 把因中枢版本较旧而暂存的条目放回推送队列（中枢能力变化 / 升级后调用） */
function releaseHeldQueue(): void {
  if (!heldQueue.length) return;
  const remaining: QueueItem[] = [];
  let released = 0;
  for (const item of heldQueue) {
    if (hubSupportsKind(item.kind)) {
      queue.push(item);
      released += 1;
    } else {
      remaining.push(item);
    }
  }
  heldQueue.length = 0;
  heldQueue.push(...remaining);
  if (!released) return;
  heldKindsLogged.clear();
  logEvent('info', 'hub-unsupported-released', `中枢已支持此前暂存的 ${released} 项同步改动，继续补推`, {
    released,
    remaining: heldQueue.length,
  });
  void pushLoop();
}

/** 因中枢不支持该类型而暂存一条改动（不删除本机 outbox，等中枢升级后自动重试） */
function holdUnsupportedItem(item: QueueItem, reason: string): void {
  if (!heldQueue.some((held) => held.kind === item.kind
    && held.target === item.target
    && Boolean(held.deleted) === Boolean(item.deleted))) {
    heldQueue.push(item);
  }
  if (heldKindsLogged.has(item.kind)) return;
  heldKindsLogged.add(item.kind);
  logEvent('warn', 'hub-unsupported-kind', `中枢版本较旧，暂不支持「${SYNC_KIND_LABELS[item.kind] || item.kind}」同步：本机改动已保留，待中枢更新后自动补推`, {
    kind: item.kind,
    target: item.target,
    reason,
    held: heldQueue.length,
  });
}

/** 中枢明确拒绝「未知同步类型」（新版带 code，旧版看文本）：不是永久失败，是中枢版本旧 */
export function isHubUnsupportedKindError(error: unknown): boolean {
  const e = error as { code?: string; body?: string; message?: string } | null;
  if (!e) return false;
  if (e.code === HUB_UNSUPPORTED_KIND_CODE) return true;
  const text = `${e.body || ''} ${e.message || ''}`;
  return /未知同步类型|hub-unsupported-kind/.test(text);
}

/** 中枢发来本端不认识的同步类型：告警一次并触发全量对账兜底（不再静默吞掉） */
function noteUnknownOpKind(kind: string, seq: number, target: string): void {
  const first = !unknownOpKinds.has(kind);
  unknownOpKinds.add(kind);
  if (first) {
    logEvent('error', 'unknown-op-kind', `中枢发来本端不认识的同步类型「${kind}」：可能是中枢比本端新，已跳过该条并触发全量对账；请升级本端`, {
      kind,
      seq,
      target,
      protocol: SYNC_PROTOCOL_VERSION,
    });
  }
  if (unknownOpReconcileTimer) return;
  unknownOpReconcileTimer = setTimeout(() => {
    unknownOpReconcileTimer = null;
    if (running) void reconcile('heal').catch(() => { /* reconcile 内部已记日志 */ });
  }, 1000);
  unknownOpReconcileTimer.unref?.();
}

/** 协议能力查询串里本端支持的 kinds（供旧中枢/新中枢校验） */
function localSupportedKinds(): SyncKind[] {
  return [...SYNC_KINDS];
}

/** 原子写远端页面并同步索引（不触发 recordLocalChange，防止回声） */
function writeRemotePage(relPath: string, raw: string): void {
  const abs = safeJoin(relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const temp = atomicTempPath(abs, `${Date.now()}-${crypto.randomUUID()}.sync.tmp`);
  try {
    fs.writeFileSync(temp, raw);
    fs.renameSync(temp, abs);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
  // 自己写的：文件系统监听据此跳过回声（拉回的页面已经由本函数推过 SSE 了）
  noteAppWrite(abs);
  const meta = syncPageFile(relPath);
  if (meta) {
    enqueuePagePipeline(meta.id);
    emit('page-changed', { path: relPath, id: meta.id });
  }
}

/** 原子写远端文件（收集箱 .md 等非页面路径：不做页面规范化、不建 pages 行） */
function writeRemoteFile(relPath: string, raw: string): void {
  const abs = safeJoin(relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const temp = atomicTempPath(abs, `${Date.now()}-${crypto.randomUUID()}.sync.tmp`);
  try {
    fs.writeFileSync(temp, raw);
    fs.renameSync(temp, abs);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
  // 自己写的：文件系统监听据此跳过回声
  noteAppWrite(abs);
  emit('file-changed', { path: relPath });
}

/** 应用远端页面内容：内容相同只推进版本号（回声抑制），不同则落盘 */
function applyRemotePage(relPath: string, raw: string, revision: number): void {
  if (!syncAllowed('page', relPath)) return;
  const localRaw = readPageRaw(relPath);
  if (localRaw === raw) {
    setPageSyncRevision(relPath, revision);
    return;
  }
  // 收集箱里的 .md（占位稿 / 转换产物）不是页面：旧版中枢会把它们当页面广播，
  // 这里按文件落地——不补 id/创建日期、不重排 YAML、不建 pages 行。
  // 走页面规范化会改写出不同的 frontmatter，下次对账又被推回中枢，最终生成「原名-时间戳」冲突副本，
  // 收集箱里多出一份产物，已入库条目就会被判回未入库。
  if (isInboxPath(relPath)) writeRemoteFile(relPath, raw);
  else writeRemotePage(relPath, raw);
  setPageSyncRevision(relPath, revision);
}

async function pullFile(relPath: string, mtimeMs?: number, expectedHash?: string): Promise<number> {
  if (!syncAllowed('file', relPath)) return 0;
  const startedAt = Date.now();
  const res = await hubRequest(`/api/sync/file?path=${encodeURIComponent(relPath)}`, {
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error(`拉取文件失败 ${res.status}: ${relPath}`);
  const declaredLengthHeader = res.headers.get('content-length');
  const declaredLength = declaredLengthHeader !== null ? Number(declaredLengthHeader) : -1;
  const abs = safeJoin(relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const temp = atomicTempPath(abs, `${Date.now()}-${crypto.randomUUID()}.sync.tmp`);
  try {
    let receivedBytes = 0;
    let actualHash = '';
    if (isInboxPath(relPath)) {
      if (!res.body) throw new Error(`拉取文件响应没有内容: ${relPath}`);
      const hasher = crypto.createHash('sha256');
      const meter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          receivedBytes += chunk.length;
          hasher.update(chunk);
          callback(null, chunk);
        },
      });
      await streamPipeline(Readable.fromWeb(res.body as any), meter, fs.createWriteStream(temp));
      actualHash = hasher.digest('hex');
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      receivedBytes = buf.length;
      actualHash = sha256Buf(buf);
      fs.writeFileSync(temp, buf);
    }
    if (Number.isFinite(declaredLength) && declaredLength >= 0 && receivedBytes !== declaredLength) {
      throw new Error(`拉取文件被截断（期望 ${declaredLength} B，实际 ${receivedBytes} B）: ${relPath}`);
    }
    if (expectedHash && actualHash !== expectedHash) {
      throw new Error(`拉取文件校验不一致（内容已变化或传输损坏）: ${relPath}`);
    }
    if (!syncAllowed('file', relPath)) { fs.rmSync(temp, { force: true }); return 0; }
    fs.renameSync(temp, abs);
    // 写入时间对齐中枢的 mtime：对账判断「谁更新」用的是文件 mtime，若落地就变成 now，
    // 下一次对账会误认为本端更新，把刚拉到的内容又推回中枢（真实的文件覆盖回环）。
    if (mtimeMs && mtimeMs > 0) {
      try {
        const stamp = new Date(mtimeMs);
        fs.utimesSync(abs, stamp, stamp);
      } catch { /* 时间对齐失败不影响内容正确性 */ }
    }
    try {
      const st = fs.statSync(abs);
      localFileHashCache.set(abs, { mtimeMs: st.mtimeMs, size: st.size, hash: actualHash });
    } catch { /* ignore */ }
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
  noteAppWrite(abs);
  // 同步落地的文件也要通知前端：页面有 page-changed，文件类变更（收集箱、原始资料附件、
  // 图片资产）没有别的通道；缺这一拍就是「文件已经在磁盘上、界面一直不出现」，用户看到的
  // 就是「文件没同步」。与本地上传/删除路径（routes/files.ts、routes/inbox.ts、assets 等）
  // 保持一致，都推 file-changed 让列表与角标即时刷新。
  emit('file-changed', { path: relPath });
  // 单个文件拉取只在「值得看一眼」时单独成条（≥ 512 KB 的大附件）：
  // 首次接入可能有成百上千个小文件，逐条记会把日志刷满、把真正有用的记录挤出去；
  // 数量与总字节数由所在批次（reconcile-done / replay）汇总。
  let size = 0;
  try {
    size = fs.statSync(abs).size;
    if (size >= 512 * 1024) {
      logEvent('info', 'file-pull-ok', `拉取文件 ${relPath}（${formatBytes(size)}）`, {
        path: relPath,
        bytes: size,
        ms: Date.now() - startedAt,
      });
    }
  } catch { /* 文件刚被移走时忽略 */ }
  // 原始资料文件拉取后补调度文本提取（与启动扫描/上传路径同一套机制）
  try {
    const { supportsFileExtraction, scheduleFileExtraction } = await import('../pipeline/fileExtraction.js');
    if (supportsFileExtraction(relPath)) scheduleFileExtraction(relPath, { mode: 'auto' });
  } catch { /* 非原始资料目录或提取模块不可用时忽略 */ }
  lastSyncAt = new Date().toISOString();
  return size;
}

/**
 * 应用远端 move：目标路径已就位（新成员「先全量对账、再从头重放 oplog」时必然如此，
 * 成员离线期间页面在中枢被改名也一样）说明页面已经在新路径上，旧路径只是残留副本——
 * 直接入回收站收敛掉，绝不能搬过去覆盖目标正文。
 * 旧实现直接 renameSync：覆盖目标页正文后 `UPDATE pages SET path` 撞唯一约束抛错并被
 * 静默吞掉，旧路径留下 deleted = 0 却无文件的幽灵行（侧栏列出、点开报「文件不存在」，
 * 只有重启扫描才清）。
 */
function applyRemoteMove(oldPath: string, target: string, revision: number): void {
  if (!oldPath || oldPath === target) return;
  try {
    const moved = movePage(oldPath, target, 'sync');
    // 与中枢同口径：原始资料改名/换分类时，按路径存的账本（已提炼标记、证据来源）
    // 必须一起搬到新路径，否则本端会在新路径上显示「未提炼」。
    if (moved && isRawPath(oldPath)) remapRawSourcePaths(oldPath, target);
  } catch (error: any) {
    if (!(error instanceof PagePathTakenError)) {
      // 源不存在（本端从没拉到）等：后续内容同步会补齐新路径
      return;
    }
    try {
      moveToTrash(oldPath, 'sync');
    } catch {
      markPageDeleted(oldPath);
    }
    logEvent('info', 'move-superseded', `${oldPath} → ${target}：目标已就位，旧路径入回收站`, {
      from: oldPath,
      to: target,
    });
  }
  // 页面改名由 movePage 推 page-moved；非页面文件（收集箱、原始资料附件、图片资产）没有
  // 对应事件，补一条让文件列表当场换路径。
  if (classifyBrainEntry(target) === 'file') emit('file-changed', { path: target, oldPath });
  setPageSyncRevision(target, revision);
}

/**
 * 远端变更应用批次：SSE 是一条条推来的，逐条记日志会在别人批量改动时刷屏，
 * 这里按 200ms 合并成一条「应用中枢变更 N 项」——但**逐项写清文件名与增量**
 * （「中枢修改页面「周报」（+3 −1 行）；中枢新增文件「…」」），不是只有个数字。
 * 只记实时 SSE 来的变更：重连补拉（replay）已经有自己的汇总记录，不必再重复一遍。
 */
const appliedBatch: SyncOpSummary[] = [];
let appliedTimer: ReturnType<typeof setTimeout> | null = null;

function noteAppliedOp(summary: SyncOpSummary): void {
  appliedBatch.push(summary);
  if (appliedTimer) return;
  appliedTimer = setTimeout(() => {
    appliedTimer = null;
    const batch = appliedBatch.splice(0, appliedBatch.length);
    if (!batch.length) return;
    const visible = batch.filter((item) => isNoteworthyOp(item));
    const counts: Partial<Record<SyncKind, number>> = {};
    for (const item of batch) counts[item.kind] = Number(counts[item.kind] || 0) + 1;
    logEvent('info', 'pull-applied', visible.length
      ? `应用中枢变更 ${batch.length} 项：${describeOpList(visible)}${visible.length < batch.length ? `（另有 ${batch.length - visible.length} 项系统页/无变化）` : ''}`
      : `应用中枢变更 ${batch.length} 项（均为系统页或无变化：${kindSummary(counts)}）`, {
      count: batch.length,
      kinds: { ...counts },
      items: visible.slice(0, 10).map(describeOpSummary),
      paths: visible.slice(0, 10).map((item) => item.path),
      changes: flattenChangeLines(visible),
    });
  }, 200);
  appliedTimer.unref?.();
}

/** 应用一条 hub 广播/补拉 op（seq 单调 guard 防重复应用）。
 *  cursor 只在应用成功后推进：page 应用失败向上抛断开事件流，重连后从 cursor 重放，
 *  避免「失败也前推水位」造成静默丢更新（对齐 fast-note-sync 的未确认不算完成语义） */
function applyRemoteOp(op: any, source: 'live' | 'replay' = 'live'): void {
  const seq = Number(op.seq || 0);
  if (seq <= getCursor()) return;
  const target = String(op.target || '');
  const kind = String(op.kind || '');
  // 中枢按分类关闭的占位 op（enrichReplayOp 把 kind 改成 disabled）：只推进水位
  if (kind === 'disabled') { setCursor(seq); return; }
  // 先于分类门禁识别未知类型：categoryFor(未知类型) 返回 null，syncAllowed 会 false，
  // 若放在后面就会被当成「分类关闭」静默跳过并推进水位——必须在这里告警 + 触发对账。
  if (!isSyncKind(kind)) {
    noteUnknownOpKind(kind, seq, target);
    setCursor(seq);
    return;
  }
  if (!syncAllowed(kind, target, String(op.old_path || ''))) { setCursor(seq); return; }
  /** 本端是否真的落盘应用了这条变更（页面被暂存、文件改走异步拉取时不算） */
  let applied = false;
  /** 应用了什么（文件名 + 增量），批次记录逐项展示用 */
  let appliedSummary: SyncOpSummary | null = null;
  try {
    if (op.kind === 'page') {
      const revision = Number(op.revision || 0);
      const localExists = readPageRaw(target) !== null;
      if (localExists && revision > 0 && revision <= getPageSyncRevision(target)) {
        // 对账/推送确认可能已拿到更高版本，随后补拉的历史 op 只推进游标，不能回退正文。
        // 本端文件已被删除（!localExists）时不跳过，避免删后重建页面的回放 op 被旧 sync_revision 误跳过。
      } else if (pendingTargets.has(target) || queue.some((item) => item.kind === 'page' && item.target === target)) {
        // 本端同页已排队或推送在途：暂存，等 ack 后按版本决定，保留待发送的离线改动。
        const prev = stashed.get(target);
        if (!prev || seq > prev.seq) {
          stashed.set(target, { seq, kind: 'page', target, old_path: '', revision: Number(op.revision || 0), content: op.content, evidence: op.evidence });
        }
      } else {
        const raw = String(op.content ?? '');
        const before = readPageRaw(target);
        applyRemotePage(target, raw, Number(op.revision || 0));
        if (op.evidence) applyEvidenceSnapshot(op.evidence);
        applied = true;
        appliedSummary = summarizePageChange(target, before, raw);
      }
    } else if (op.kind === 'file') {
      // 文件不进内存队列：hash 不同才拉取；失败记入待补拉集合周期重试（水位照常推进）
      // 单个文件拉取的记录由 pullFile 自己写（≥512 KB），这里不计入批次
      const remoteHash = String(op.hash || '');
      const remoteMtime = Number(op.mtime || 0) || 0;
      const localPending = pendingTargets.has(target)
        || queue.some((item) => item.kind === 'file' && item.target === target);
      // 本端有尚未上传的编辑时，入站广播不能无条件盖掉：中枢 mtime 更新才拉，
      // 否则保留本机内容、等推送收口（文件不可合并，按 mtime 较新者胜）。
      const localMtime = mtimeMsOf(target);
      const localEditWins = localPending && (!remoteMtime || localMtime > remoteMtime);
      if (localEditWins) {
        logEvent('info', 'pull-local-edit-kept', `文件「${target}」本机有尚未推送的改动，本轮不覆盖，等推送后由中枢裁决`, {
          path: target,
          localMtime,
          remoteMtime,
        });
      }
      // 没有 hash 分三种情况：
      //  - live 广播（新中枢一定带 hash）：读到空说明文件已不存在/读取失败，按旧行为跳过，
      //    否则会对已删文件每分钟 404 重试；
      //  - replay 且本端同文件有待推送改动：等推送收口（ack 后以中枢裁决为准）；
      //  - replay 的旧行（旧中枢/旧 oplog 没有 hash 列）：无条件拉一次，内容不同才落盘，
      //    这是「离线期间文件更新永久丢失」的修复点。
      const shouldPull = !localEditWins && (remoteHash
        ? true
        : source === 'replay' && !localPending);
      if (shouldPull) {
        void pullFileIfChanged(target, remoteHash, remoteMtime || undefined).catch((error: any) => {
          const message = String(error?.message || error);
          if (/拉取文件失败 404/.test(message)) {
            // 中枢已经没有这个文件（op 之后被删）：不是失败，不必每分钟重试。
            logEvent('info', 'file-pull-missing', `文件「${target}」在中枢已不存在，跳过补拉`, { path: target });
            return;
          }
          pendingFilePulls.set(target, { hash: remoteHash, mtime: remoteMtime });
          logEvent('warn', 'file-pull-deferred', `文件「${target}」没能从中枢取回：${message}；已加入待补拉队列，每分钟自动重试`, {
            path: target,
            error: message,
            pending: pendingFilePulls.size,
          });
        });
      }
    } else if (op.kind === 'delete') {
      const opRev = Number(op.revision || 0);
      const localPageRev = getPageSyncRevision(target);
      if (opRev > 0 && localPageRev > opRev && readPageRaw(target) !== null) {
        logEvent('info', 'delete-skipped-newer-local', `跳过过期删除「${target}」（本端已持有更新版本 rev=${localPageRev} > ${opRev}）`, {
          path: target,
          opRevision: opRev,
          localRevision: localPageRev,
        });
      } else if (
        pendingTargets.has(target)
        || queue.some((item) => (item.kind === 'page' || item.kind === 'file') && item.target === target)
      ) {
        logEvent('info', 'delete-deferred-local-edit', `「${target}」本机有未推送的新改动，暂不按中枢删除移入回收站，等待推送裁决`, {
          path: target,
          opRevision: opRev,
        });
      } else {
        const bytes = (() => {
          try { return fs.statSync(safeJoin(target)).size; } catch { return 0; }
        })();
        try {
          moveToTrash(target, 'sync');
        } catch {
          // 本端没有该文件（从没拉到/已被带外删除）：索引行仍要落删除标记，
          // 否则行停在 deleted = 0，侧栏留下点开报「文件不存在」的幽灵页
          markPageDeleted(target);
        }
        // 页面删除由 moveToTrash 推 page-deleted；文件类（收集箱 .md 也算文件、原始资料附件、
        // 图片资产）没有页面行，也就没有事件——补齐，否则别端删掉的文件本机磁盘上已经消失、
        // 界面却一直挂着（同样会被当成「文件不同步」）。
        if (classifyBrainEntry(target) === 'file') emit('file-changed', { path: target });
        applied = true;
        appliedSummary = summarizeDelete(target, bytes, /\.(md|markdown)$/i.test(target));
      }
    } else if (op.kind === 'move') {
      applyRemoteMove(String(op.old_path || ''), target, Number(op.revision || 0));
      applied = true;
      appliedSummary = summarizeMove(String(op.old_path || ''), target);
    } else if (op.kind === 'session') {
      if (op.deleted) {
        const deletedAt = String(op.deleted_at || '');
        const localUpdatedAt = sessionUpdatedAt(target);
        if (deletedAt && localUpdatedAt && localUpdatedAt > deletedAt) {
          // 本端在删除之后又聊出了更新的内容：删除迟到，不能把新消息一起删掉。
          // 保留本端版本并补推给中枢；中枢会按 updatedAt 拒绝这条过期删除并广播复活。
          logEvent('info', 'session-delete-skipped', `会话「${target}」的中枢删除晚于本端新内容，已保留本端版本并排队补推`, {
            session: target,
            deletedAt,
            localUpdatedAt,
          });
          removeSessionTombstone(target);
          enqueueLocalChange('session', target);
          applied = true;
          appliedSummary = summarizeSessionChange(target, '');
        } else {
          // 别端删了会话：本端删副本并记墓碑（否则对账会把本地副本推回去，把已删会话复活）
          deleteSessionWithTombstone(target, String(op.node_id || ''), deletedAt || undefined);
          applied = true;
          appliedSummary = summarizeSessionChange(target, '', 0, true);
          emit('session-changed', { id: target, deleted: true });
        }
      } else {
        // 快照正文不进广播（可能很大）：按 hash 判断要不要拉；失败进待补拉队列周期重试（水位照常推进）
        const remoteHash = String(op.hash || '');
        const originNodeId = String(op.node_id || '');
        const originNodeLabel = String(op.node_label || '');
        if (!remoteHash || remoteHash !== sessionContentHash(target)) {
          void pullSessionIfChanged(target, remoteHash, originNodeId, originNodeLabel).catch(
            (error: any) => {
              pendingSessionPulls.set(target, { hash: remoteHash, nodeId: originNodeId, nodeLabel: originNodeLabel });
              logEvent('warn', 'session-pull-deferred', `会话「${target}」没能从中枢取回：${error?.message || error}；已加入待补拉队列，每分钟自动重试`, {
                session: target,
                error: error?.message || String(error),
                pending: pendingSessionPulls.size,
              });
            }
          );
        }
      }
    } else if (op.kind === 'research') {
      // 报告正文不进广播（可能很大）：按 hash 判断要不要拉；失败进待补拉队列周期重试（水位照常推进）
      const remoteHash = String(op.hash || '');
      void pullResearchIfChanged(target, remoteHash).catch((error: any) => {
        pendingResearchPulls.set(target, { hash: remoteHash });
        logEvent('warn', 'research-pull-deferred', `客户调研记录「${target}」没能从中枢取回：${error?.message || error}；已加入待补拉队列，每分钟自动重试`, {
          research: target,
          error: error?.message || String(error),
          pending: pendingResearchPulls.size,
        });
      });
    } else if (op.kind === 'preference') {
      mergePreference(target, op.preference);
    } else if (op.kind === 'board') {
      // 看板内容很小，直接随广播下发，不需要再拉一趟
      if (op.board && mergeBoardPayload(op.board)) {
        applied = true;
        appliedSummary = summarizeBoardChange();
        emit('board-changed', { from: String(op.node_id || '') });
      }
    }
  } catch (error: any) {
    logEvent('error', 'apply-failed', `中枢对「${target}」的改动没能写到本端：${error?.message || error}（将断开重连并重放这条变更，本端内容未被破坏）`, {
      kind: op.kind,
      path: target,
      seq,
      error: error?.message || String(error),
    });
    throw error;
  }
  if (seq > 0) setCursor(seq);
  lastSyncAt = new Date().toISOString();
  // 只记实时 SSE 来的变更：重连补拉已有 replay 汇总，逐条再记一遍是重复噪声
  if (applied && appliedSummary && source === 'live') noteAppliedOp(appliedSummary);
}

async function pullFileIfChanged(relPath: string, remoteHash: string, mtimeMs?: number): Promise<number> {
  try {
    if (remoteHash && cachedLocalFileSha256(safeJoin(relPath)) === remoteHash) return 0;
  } catch {
    // 本端没有该文件 → 拉取
  }
  // 旧中枢/旧 oplog 行的 file op 没有 hash：不能像旧实现那样直接 return 0（等于静默丢更新）。
  // 无条件拉一次，由内容比对兜底；失败由调用方记入待补拉队列。
  return pullFile(relPath, mtimeMs, remoteHash || undefined);
}

/** 推送在途结束后的收尾：应用暂存的同页广播（仅当其版本比 ack 结果新） */
function drainStash(target: string, ackedRevision: number): void {
  if (!syncAllowed('page', target)) { stashed.delete(target); return; }
  // 在途推送期间又有同页本地写入：留给下一次确认裁决，不能覆盖尚未发送的新正文。
  if (queue.some((item) => item.kind === 'page' && item.target === target)) return;
  const op = stashed.get(target);
  stashed.delete(target);
  if (!op) return;
  if (op.revision > ackedRevision && op.content !== undefined) {
    applyRemotePage(target, op.content, op.revision);
    if (op.evidence) applyEvidenceSnapshot(op.evidence);
  }
}

interface PushOutcome {
  /** 本次真正上行的字节数（页面正文 / 文件字节；delete、move 为 0） */
  bytes: number;
  /** hub 做过合并或规范化，返回内容与本端不同（已按 hub 结果写回本端） */
  merged: boolean;
  /** 中枢回执里的「哪个文件 + 什么增量」摘要（两端记录用同一句人话） */
  op?: SyncOpSummary;
}

function isRegularFileRel(relPath: string): boolean {
  try {
    return fs.statSync(safeJoin(relPath)).isFile();
  } catch {
    return false;
  }
}

async function pushOne(item: QueueItem): Promise<PushOutcome> {
  if (!syncAllowed(item.kind, item.target, item.oldPath)) return { bytes: 0, merged: false };
  pendingTargets.add(item.target);
  try {
    if (item.kind === 'page') {
      const raw = readPageRaw(item.target);
      if (raw === null) return { bytes: 0, merged: false }; // 本地文件已消失（如已被删除入队）→ 丢弃
      const payload: Record<string, unknown> = {
        node_id: currentNodeId(),
        kind: 'page',
        target: item.target,
        base_revision: getPageSyncRevision(item.target),
        content: raw,
        // 冲突裁决「最新者胜」的依据：源文件修改时间
        mtime: mtimeMsOf(item.target),
      };
      const evidence = collectEvidenceForPage(item.target);
      if (evidence) payload.evidence = evidence;
      const res = await postJson('/api/sync/push', payload);
      // 中枢按同步分类拒收（skipped，seq/revision 都是 0）：不能把 0 写进本地基线——base_revision
      // 被抹掉后下次推送找不到共同祖先，只能按 mtime 裁决并生成冲突副本。本机内容照旧保留。
      if (res.skipped) {
        logEvent('warn', 'push-skipped', `页面「${item.target}」中枢未接收（该同步分类可能已在中枢关闭），本机改动保留、未写入同步基线`, { path: item.target });
        return { bytes: Buffer.byteLength(raw, 'utf8'), merged: false, op: undefined };
      }
      const ackedRevision = Number(res.revision || 0);
      if (res.deleted) {
        // 中枢已经删了这页，本端这次只是迟到的旧稿：按中枢的删除裁决删掉本端副本，
        // 不能把已删页面重新写回去（用户看到的就是「删了又回来」）。
        try {
          moveToTrash(item.target, 'sync');
        } catch {
          markPageDeleted(item.target);
        }
        logEvent('info', 'push-deleted-stale', `页面「${item.target}」在中枢已被删除，本次迟到推送已丢弃并删除本端副本`, {
          path: item.target,
        });
        return { bytes: 0, merged: false, op: undefined };
      }
      // ack 内容与本端不同 → hub 做过合并/规范化，以 hub 为准写回
      const merged = res.content !== undefined && res.content !== raw;
      // 推送请求在途时用户可能又保存了一次：不能拿请求前的旧正文覆盖新编辑。
      // 未发生合并时（中枢收到的就是 raw），新编辑正是基于这个版本，可以推进基线；
      // 中枢做过合并时不能推进：否则下一次推送会拿合并版当共同祖先，把别端的合并内容顶掉。
      const currentRaw = readPageRaw(item.target);
      const localChanged = currentRaw === null || currentRaw !== raw;
      // 中枢判定「本端只是旧版本、没有本地改动」：内容会写回，但不是「双方都改了」，
      // 不能记成 push-merged，否则用户会以为自己有一次不存在的编辑被合并。
      const stale = res.merge === 'stale';
      if (localChanged) {
        if (currentRaw !== null && !merged) setPageSyncRevision(item.target, ackedRevision);
        logEvent('info', 'push-kept-local', currentRaw === null
          ? `页面「${item.target}」在推送途中已被删除，本次回执不再写回`
          : `页面「${item.target}」在推送途中又有新编辑，本次回执未覆盖本机正文（稍后继续推送新内容）`, {
          path: item.target,
          revision: ackedRevision,
        });
      } else if (merged) {
        applyRemotePage(item.target, String(res.content), ackedRevision);
        // 合并是「本端内容被别人改过」的唯一信号，旧版只在界面看板里体现为内容变了，
        // 日志里连一行都没有——排查「我的改动去哪了」时缺的正是这一条。
        // 系统页（AIWorks/）的合并由应用自己维护，不进用户记录。
        const op = res.op as SyncOpSummary | undefined;
        if (!String(item.target).startsWith('AIWorks/')) {
          const delta = op?.added || op?.removed ? `（合并后 ${formatLineDelta(op.added, op.removed)}）` : '';
          if (stale) {
            logEvent('info', 'push-stale', `页面「${op?.title || item.target}」本端是旧版本（没有本地改动），已按中枢最新版写回`, {
              path: item.target,
              title: op?.title,
              revision: ackedRevision,
              localBytes: Buffer.byteLength(raw, 'utf8'),
              mergedBytes: Buffer.byteLength(String(res.content), 'utf8'),
            });
          } else {
            logEvent('info', 'push-merged', `页面「${op?.title || item.target}」本端与中枢都有改动，已按中枢合并结果写回本端${delta}`, {
              path: item.target,
              title: op?.title,
              revision: ackedRevision,
              added: op?.added,
              removed: op?.removed,
              localBytes: Buffer.byteLength(raw, 'utf8'),
              mergedBytes: Buffer.byteLength(String(res.content), 'utf8'),
            });
          }
        }
      } else {
        setPageSyncRevision(item.target, ackedRevision);
      }
      // 本机已把页面删掉（currentRaw=null）就别再应用在途的旧广播，否则会把它写回来；
      // 删除队列会在中枢收口。
      if (currentRaw !== null) drainStash(item.target, ackedRevision);
      lastSyncAt = new Date().toISOString();
      return { bytes: Buffer.byteLength(raw, 'utf8'), merged, op: res.op as SyncOpSummary | undefined };
    }
    if (item.kind === 'file') {
      if (!isRegularFileRel(item.target)) return { bytes: 0, merged: false };
      // 必须用 undici 自己的 FormData：hubRequest 走包内 fetch（要按协议族选连接），
      // 而它只认自己的 FormData 实例——传 Node 全局 FormData 会把 "[object FormData]" 当纯文本发出去，
      // 中枢 @fastify/multipart 直接 406「the request is not multipart」。
      const form = new UndiciFormData();
      form.append('path', item.target);
      form.append('node_id', currentNodeId());
      const localMtime = Math.round(mtimeMsOf(item.target));
      if (localMtime > 0) form.append('mtime', String(localMtime));
      const abs = safeJoin(item.target);
      const fileBody = isInboxPath(item.target)
        ? await fs.openAsBlob(abs, { type: 'application/octet-stream' })
        : new Blob([new Uint8Array(fs.readFileSync(abs))]);
      // Node 的 Blob 与 undici 的类型同名不同源，运行时按鸭子类型（stream/arrayBuffer/type/size）识别
      type UndiciFormValue = Parameters<UndiciFormData['append']>[1];
      form.append('file', fileBody as unknown as UndiciFormValue, path.basename(item.target));
      const res = await hubRequest('/api/sync/file', {
        method: 'POST',
        headers: authHeaders(),
        body: form,
      });
      if (!res.ok) throw new Error(`文件推送失败 ${res.status}: ${item.target}`);
      // 本端刚推上去的版本才是中枢最新：之前排队的补拉作废，别再把旧计划拉回来
      pendingFilePulls.delete(item.target);
      // 中枢在回执里带回「新增还是覆盖、体积变化」，本端记录直接复用同一句
      const ack = (await res.json().catch(() => null)) as {
        op?: SyncOpSummary;
        skipped?: boolean;
        deleted?: boolean;
        stale?: boolean;
        deduped?: boolean;
        hash?: string;
        mtime?: number;
      } | null;
      if (ack?.skipped) {
        return { bytes: 0, merged: false, op: undefined };
      }
      if (ack?.deleted) {
        try { moveToTrash(item.target, 'sync'); } catch { /* 已不存在 */ }
        emit('file-changed', { path: item.target });
        lastSyncAt = new Date().toISOString();
        return { bytes: 0, merged: false, op: undefined };
      }
      if (ack?.stale) {
        // 中枢已持有更新的文件版本：立刻反拉中枢最新版覆盖本端旧副本，确保多端收敛
        const hubMtime = Number(ack.mtime || 0) || undefined;
        const hubHash = String(ack.hash || '');
        await pullFileIfChanged(item.target, hubHash, hubMtime).catch(() => {
          pendingFilePulls.set(item.target, { hash: hubHash, mtime: hubMtime || 0 });
        });
        lastSyncAt = new Date().toISOString();
        return { bytes: 0, merged: true, op: ack.op };
      }
      lastSyncAt = new Date().toISOString();
      return { bytes: ack?.deduped ? 0 : fileBody.size, merged: false, op: ack?.deduped ? undefined : ack?.op };
    }
    if (item.kind === 'session') {
      // 删除：本地已经没有快照可推，推的是墓碑标记
      if (item.deleted) {
        const res = await postJson('/api/sync/push', {
          node_id: currentNodeId(),
          node_label: deviceLabel(),
          kind: 'session',
          target: item.target,
          deleted: true,
          deleted_at: item.deletedAt || undefined,
        });
        lastSyncAt = new Date().toISOString();
        return { bytes: 0, merged: false, op: res.op as SyncOpSummary | undefined };
      }
      // 只推「完成态」快照：正在跑的轮次与那一轮的消息都不在快照里（见 sync/sessions.ts）
      const snapshot = collectSessionSnapshot(item.target);
      if (!snapshot) return { bytes: 0, merged: false };
      const res = await postJson('/api/sync/push', {
        node_id: currentNodeId(),
        node_label: deviceLabel(),
        kind: 'session',
        target: item.target,
        session: snapshot,
      });
      lastSyncAt = new Date().toISOString();
      return { bytes: 0, merged: false, op: res.op as SyncOpSummary | undefined };
    }
    if (item.kind === 'research') {
      // 只推完成态（有报告）与墓碑（deleted=1，记录被清除）：进行中/失败的任务留在本机执行端
      // （见 sync/research.ts；墓碑的 report 本来就为空，但必须推出去，否则删除不跨端）
      const snapshot = collectResearchSnapshot(item.target);
      if (!snapshot) return { bytes: 0, merged: false };
      const res = await postJson('/api/sync/push', {
        node_id: currentNodeId(),
        kind: 'research',
        target: item.target,
        research: snapshot,
      });
      lastSyncAt = new Date().toISOString();
      return { bytes: 0, merged: false, op: res.op as SyncOpSummary | undefined };
    }
    if (item.kind === 'preference') {
      const preference = preferenceValue(item.target);
      if (preference) {
        const ack = await postJson('/api/sync/push', { node_id: currentNodeId(), kind: 'preference', target: item.target, preference });
        mergePreference(item.target, ack.preference);
      }
      return { bytes: 0, merged: false };
    }
    if (item.kind === 'board') {
      // 看板只推本机那一份（不是同步下来的那份）：本机没生成过就看板会话为空，直接跳过
      const board = collectBoardPayload();
      if (!board) return { bytes: 0, merged: false };
      const res = await postJson('/api/sync/push', {
        node_id: currentNodeId(),
        node_label: deviceLabel(),
        kind: 'board',
        target: BOARD_SYNC_ID,
        board,
      });
      lastSyncAt = new Date().toISOString();
      return { bytes: 0, merged: false, op: res.op as SyncOpSummary | undefined };
    }
    const res = item.kind === 'delete'
      ? await postJson('/api/sync/push', { node_id: currentNodeId(), kind: 'delete', target: item.target })
      : await postJson('/api/sync/push', {
        node_id: currentNodeId(),
        kind: 'move',
        target: item.target,
        old_path: item.oldPath || '',
      });
    lastSyncAt = new Date().toISOString();
    return { bytes: 0, merged: false, op: res.op as SyncOpSummary | undefined };
  } finally {
    pendingTargets.delete(item.target);
  }
}

/**
 * 推送永久失败判定：中枢明确拒绝（4xx）且不是临时状态时，重试毫无意义——旧实现把所有
 * 错误都塞回队首指数退避，一条永久失败的条目（如 >200MB 文件被 413 拒绝、路径非法 400）
 * 会永远堵在队首，它后面的所有本端改动都推不上去（用户看到某客户端一直不同步）。
 * 401/403（令牌/权限可能重新配对恢复）与 408/429（临时/限流）仍按可重试处理。
 */
export function isPermanentPushError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error || '');
  // postJson 抛「hub 返回 400: …」；文件上传抛「文件推送失败 413: …」
  const match = /(?:hub 返回|文件推送失败)\s*(\d{3})/.exec(text);
  if (!match) return false;
  const status = Number(match[1]);
  if (!Number.isFinite(status) || status < 400 || status >= 500) return false;
  return status !== 401 && status !== 403 && status !== 408 && status !== 429;
}

async function pushLoop(): Promise<void> {
  if (pushInflight) return pushInflight;
  pushInflight = runPushLoop().finally(() => {
    pushInflight = null;
    pushing = false;
  });
  return pushInflight;
}

async function runPushLoop(): Promise<void> {
  if (pushing) return;
  pushing = true;
  const startedAt = Date.now();
  const counts: Partial<Record<SyncKind, number>> = {};
  const ops: SyncOpSummary[] = [];
  let bytes = 0;
  let merged = 0;
  /**
   * 批次摘要落日志：成功的推送以前一条记录都没有（只有失败才写 push-retry），
   * 用户看到的「记录」自然只有报错和空列表。这里按批次聚合，但**逐条写清文件名与增量**：
   * 「推送 3 项：新增页面「会议纪要」（+18 行，1.2 KB）；修改页面「周报」（+3 −1 行）」，
   * 超过 3 条只列前 3 条 + 「等 N 项」，其余在展开的结构化字段里。
   */
  const flush = (): void => {
    const total = (Object.keys(counts) as SyncKind[]).reduce((sum, kind) => sum + Number(counts[kind] || 0), 0);
    if (!total) return;
    // 只列「真的改了东西」的条目：AIWorks 系统页与内容没变的占位推送不进用户记录
    const visible = ops.filter((op) => isNoteworthyOp(op));
    if (visible.length) {
      const systemOnly = total - visible.length;
      logEvent('info', 'push-ok', `推送 ${visible.length} 项变更：${describeOpList(visible)}`
        + (systemOnly > 0 ? `（另有 ${systemOnly} 项系统页/无变化，未展开）` : ''), {
        count: visible.length,
        systemCount: systemOnly,
        kinds: { ...counts },
        bytes,
        merged,
        ms: Date.now() - startedAt,
        items: visible.slice(0, 10).map(describeOpSummary),
        paths: visible.slice(0, 10).map((op) => op.path),
        changes: flattenChangeLines(visible),
      });
    }
    for (const kind of Object.keys(counts) as SyncKind[]) counts[kind] = 0;
    ops.length = 0;
    bytes = 0;
    merged = 0;
  };
  try {
    while (queue.length > 0 && syncConfigEnabled()) {
      // 先出队再推送：推送在途时同目标的新写入仍可入队（否则最新内容会被去重吞掉）
      const item = queue.shift()!;
      // 中枢已声明不支持的同步类型：直接暂存，不再拿它去撞旧中枢的 400
      if (!hubSupportsKind(item.kind)) {
        holdUnsupportedItem(item, 'hub-capabilities');
        continue;
      }
      try {
        const outcome = await pushOne(item);
        removePendingOp(item.dbId);
        counts[item.kind] = Number(counts[item.kind] || 0) + 1;
        bytes += outcome.bytes;
        if (outcome.merged) merged += 1;
        // 中枢回执里带的条目摘要（哪个文件、什么增量）；老中枢不带 op 时兜底用路径
        ops.push(outcome.op || {
          kind: item.kind,
          verb: item.kind === 'delete' ? 'delete' : item.kind === 'move' ? 'move' : 'update',
          path: item.target,
        });
      } catch (error: any) {
        flush(); // 已经推上去的部分先留痕，否则「推了一半又失败」在日志里看不出来
        if (item.kind === 'page' && readPageRaw(item.target) === null) {
          removePendingOp(item.dbId);
          continue;
        }
        if (item.kind === 'file' && !isRegularFileRel(item.target)) {
          removePendingOp(item.dbId);
          continue;
        }
        if (isHubUnsupportedKindError(error)) {
          // 旧中枢返回 400「未知同步类型」：这是中枢版本旧，不是本机数据错。
          // 不能当永久失败丢掉——记住该类型并暂存本条，等中枢更新后自动补推；其余类型继续推。
          if (isSyncKind(item.kind)) hubRejectedKinds.add(item.kind);
          holdUnsupportedItem(item, String(error?.message || error));
          continue;
        }
        if (isPermanentPushError(error)) {
          // 中枢明确拒绝且不会自愈：丢弃这一条、继续推后面的改动，不让毒条目永久阻塞队列。
          // 内容仍在本端磁盘上，只是无法跨端同步；日志写明「为什么被跳过」。
          lastError = String(error?.message || error);
          const statusMatch = /(?:hub 返回|文件推送失败)\s*(\d{3})/.exec(lastError);
          const status = statusMatch ? Number(statusMatch[1]) : 0;
          logEvent('error', 'push-dropped', status === 413
            ? `「${item.target}」文件超过同步上限，无法同步（${lastError}）；已跳过该条，继续推送其余改动`
            : `「${item.target}」被中枢拒绝且不会自动恢复（${lastError}）；已跳过该条，继续推送其余改动`, {
            kind: item.kind,
            path: item.target,
            status,
            error: lastError,
            queued: queue.length,
          });
          removePendingOp(item.dbId);
          if (item.kind === 'file') pendingFilePulls.delete(item.target);
          continue;
        }
        // 网络/hub 错误：塞回队首保序，指数退避后自动重试（3s→30s，成功复位）
        queue.unshift(item);
        lastError = String(error?.message || error);
        logEvent('warn', 'push-retry', `「${item.target}」没能推送到中枢：${lastError}；${Math.round(pushRetryMs / 1000)} 秒后自动重试（队列还有 ${queue.length} 项）`, {
          kind: item.kind,
          path: item.target,
          error: lastError,
          retryInMs: pushRetryMs,
          queued: queue.length,
        });
        if (!retryTimer) {
          retryTimer = setTimeout(() => {
            retryTimer = null;
            void pushLoop();
          }, pushRetryMs);
          pushRetryMs = Math.min(pushRetryMs * 2, 30_000);
        }
        return;
      }
    }
    pushRetryMs = 3000;
    flush();
  } finally {
    pushing = false;
  }
}

/** 本端变更入队（sync/index.ts 调用）：同类内容操作按 target 去重（后写为准），move/delete 不合并保序 */
export function enqueueLocalChange(kind: SyncKind, target: string, oldPath?: string, deleted = false, deletedAt?: string): void {
  if (!syncAllowed(kind, target, oldPath)) return;
  if (kind === 'page' || kind === 'file' || kind === 'session' || kind === 'board'
    || kind === 'preference' || kind === 'research') {
    let barrierIndex = -1;
    if (kind === 'page' || kind === 'file') {
      for (let i = queue.length - 1; i >= 0; i -= 1) {
        const qItem = queue[i];
        if ((qItem.kind === 'delete' && qItem.target === target)
          || (qItem.kind === 'move' && (qItem.target === target || qItem.oldPath === target))) {
          barrierIndex = i;
          break;
        }
      }
    }
    const existing = queue.find((item, index) => index > barrierIndex && item.kind === kind && item.target === target);
    if (existing) {
      // 同一会话先排了快照、随后被删：不能因为去重把删除丢掉（轮到时本地已无快照，那条会直接
      // return，墓碑永远发不出去）。把已有条目改成删除并带上删除时刻。
      if (deleted) {
        existing.deleted = true;
        existing.deletedAt = deletedAt;
      } else if (existing.deleted) {
        // 删除还没推上去时会话又被较新的快照复活：后写的快照要能撤销这条删除，
        // 否则队列里那条 delete 会把刚复活的会话再删一次。
        existing.deleted = false;
        existing.deletedAt = undefined;
      }
      if (!existing.dbId) existing.dbId = persistPendingOp(kind, target, oldPath, deleted, deletedAt) || undefined;
    } else {
      const next: QueueItem = { kind, target, oldPath, deleted, deletedAt };
      next.dbId = persistPendingOp(kind, target, oldPath, deleted, deletedAt) || undefined;
      queue.push(next);
    }
  } else {
    const next: QueueItem = { kind, target, oldPath, deleted, deletedAt };
    next.dbId = persistPendingOp(kind, target, oldPath, deleted, deletedAt) || undefined;
    queue.push(next);
  }
  void pushLoop();
}

async function syncMissedChanges(): Promise<void> {
  // oplog 缺口（落后超过保留窗口）不能只重放保留区：缺口里的删除/移动 op 与证据账本
  // 再也取不回来，必须补一次全量对账。但保留区里的 op 仍要先逐条应用——它们带着账本快照
  // 与删除语义，而且应用后游标会推过保留区起点，缺口判据随之消失，不会每轮重连都触发对账。
  let gap = false;
  for (;;) {
    const beforeCursor = getCursor();
    const res = await getJson(`/api/sync/changes?since=${beforeCursor}&${hubProtocolQuery()}`);
    connected = true;
    markConnected('补拉远端变更');
    if (res?.resync) gap = true;
    const ops: any[] = res?.ops || [];
    if (ops.length > 0) {
      // 补拉回来的变更逐条写清文件名与类型：只写「N 条」用户看不出同步了什么；
      // 页面条目再带上改动正文，用户直接看到「中枢把这一页改成了什么」。
      // oplog 里同一个页面有多个版本，采样规则见 pickReplaySamples（只取最后一条，避免
      // 把稍后又被加回来的内容显示成删除）。
      const items: string[] = [];
      const changedOps: SyncOpSummary[] = [];
      const kinds: Record<string, number> = {};
      for (const op of ops) kinds[String(op.kind)] = (kinds[String(op.kind)] || 0) + 1;
      for (const op of pickReplaySamples(ops)) {
        const described = describeReplayOp(op);
        items.push(described.text);
        if (described.summary) changedOps.push(described.summary);
      }
      logEvent('info', 'replay', `补拉 ${ops.length} 条远端变更（自水位 ${getCursor()}）：${items.length ? items.join('；') : kindSummary(kinds as Partial<Record<SyncKind, number>>)}${ops.length > items.length ? `；等 ${ops.length - items.length} 条` : ''}`, {
        count: ops.length,
        from: getCursor(),
        kinds,
        items,
        // 路径列表：同步详情按「原始资料 / 概念 / 实体 / 内置 Agent」归类要靠它（补拉同样要能归类）
        paths: changedOps.slice(0, 10).map((op) => op.path),
        changes: flattenChangeLines(changedOps),
      });
    }
    for (const op of ops) applyRemoteOp(op, 'replay');
    // 新中枢带 cursor/hasMore：被协议能力过滤掉的 op 也能让游标安全越过去；
    // 旧中枢没有这两个字段时退回按 ops.length 分页。
    const consideredCursor = Number(res?.cursor || 0);
    if (Number.isFinite(consideredCursor) && consideredCursor > getCursor()) setCursor(consideredCursor);
    const hasMore = typeof res?.hasMore === 'boolean' ? res.hasMore : ops.length >= 500;
    if (!hasMore) break;
    if (getCursor() <= beforeCursor) break; // 防御：中枢没有前进时不空转
  }
  if (gap) {
    logEvent('info', 'oplog-trimmed', `落后超过保留窗口，补一次全量对账补齐内容与提炼账本（cursor=${getCursor()}）`, {
      cursor: getCursor(),
    });
    await reconcile('oplog-gap');
  }
}

/**
 * SSE 长连接静默超时：中枢每 15 秒发送 `: ping\n\n` 心跳，超过 45 秒未收到任何字节
 * 说明 TCP 已半开（笔记本休眠唤醒 / 切网 / NAT 超时 / 反代断连），主动中断并触发重连补拉。
 */
const SSE_IDLE_TIMEOUT_MS = 45_000;

/** 解析 SSE 字节流（事件流断开或出错时返回，重连由 runLoop 负责） */
async function consumeStream(): Promise<void> {
  // stopClient 可能落在本轮迭代更早的阶段（如 syncMissedChanges 在途请求）：那时 abort
  // 打在旧 controller 上无害，若此处仍开新流，会得到一条无人 abort 的僵尸 SSE——
  // 中枢 keepalive 使其永不断开，loopPromise 永不 resolve，stopClientAndWait 死锁。
  // 该检查与下方 fetch 之间无 await（同步段），stopClient 只能落在 fetch 之后命中新
  // controller，二者必居其一，窗口确定闭合。
  if (!running) return;
  streamAbort = new AbortController();
  // 上报给中枢的「本机名称」是**中枢配置里的成员名**（见 deviceLabel.ts）：中枢把它显示在
  // 成员列表与同步日志里，用户要看到的是「书房电脑」而不是这台机器的主机名
  const deviceName = deviceLabel();
  const url = `/api/sync/events?node_id=${encodeURIComponent(currentNodeId())}`
    + `&name=${encodeURIComponent(deviceName)}&since=${getCursor()}&${hubProtocolQuery()}`;
  const res = await hubRequest(url, { headers: authHeaders(), signal: streamAbort.signal });
  if (!res.ok || !res.body) throw new Error(`事件流连接失败: ${res.status}`);
  connected = true;
  syncing = false;
  backoffMs = 1000;
  lastError = null;
  markConnected('事件流已建立');
  logEvent('info', 'connected', `已与中枢建立实时连接${deviceName ? `（本机名称 ${deviceName}）` : ''}`, {
    hub: hubUrl(),
    device: deviceName || undefined,
  });
  let idleTimedOut = false;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const resetIdleWatchdog = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimedOut = true;
      try { streamAbort?.abort(); } catch { /* already aborted */ }
    }, SSE_IDLE_TIMEOUT_MS);
    idleTimer.unref?.();
  };
  resetIdleWatchdog();
  try {
    // 应用失败（含写盘异常）由回调经共享解析器向外抛：断开本条流，重连后从 cursor 重放
    await consumeSseStream(
      res.body,
      (_event, data) => {
        if (_event === 'sync-scope-changed') { void reconcile('manual'); return; }
        // 新中枢重放被协议能力过滤的 op 后会补发游标终点，避免旧水位反复重放
        if (_event === 'sync-tail' && data && typeof data === 'object') {
          const cursor = Number((data as { cursor?: unknown }).cursor || 0);
          if (Number.isFinite(cursor) && cursor > getCursor()) setCursor(cursor);
          return;
        }
        if (data && typeof data === 'object') applyRemoteOp(data);
      },
      { onActivity: resetIdleWatchdog },
    );
  } catch (error) {
    if (idleTimedOut && running) {
      throw new Error(`实时事件流心跳超时（${Math.round(SSE_IDLE_TIMEOUT_MS / 1000)} 秒无响应），准备自动重连`);
    }
    throw error;
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
    connected = false;
    streamAbort = null;
    // 事件流一断（例如中枢升级重启容器）就清掉 15 秒节流时间戳：下一次重连前必定重探 hub-info，
    // 不再因为「15 秒内刚读过」而跳过重探、把旧提交号缓存一直留在已重连的流上。
    hubInfoFetchedAt = 0;
  }
}

/** 全量对账：首次接入、手动触发、oplog 落后过多、周期自愈时使用（并发触发时仅跑一轮） */
export async function reconcile(reason: ReconcileReason = 'manual'): Promise<void> {
  if (reconcileRunning) { reconcileRequested = true; return; }
  reconcileRunning = true;
  const startedAt = Date.now();
  const cursorBeforeReconcile = getCursor();
  try {
    logEvent('info', 'reconcile-start', `开始全量对账（${REASON_LABELS[reason]}）`, { reason, label: REASON_LABELS[reason] });
    const snap = await getJson('/api/sync/snapshot');
    // 中枢已应答即视为已连接：首次接入的全量对账可能持续数分钟，此前不能显示「未连接」
    connected = true;
    markConnected('全量对账');
    // 中枢身份/协议能力随快照一起下发（旧中枢没有 hubInfo 字段，保持原有探测结果）
    if (snap?.hubInfo && typeof snap.hubInfo === 'object') applyHubInfo(snap.hubInfo as Partial<StoredHubInfo>, 'snapshot');
    // 本机叫什么由中枢说了算：用户在中枢给这台设备起的成员名随清单回来（旧中枢不给这个字段，
    // 那就不动——设备名继续用主机名兜底，别的什么都不受影响）
    const named = learnDeviceLabelFromHub(snap?.device);
    if (named.changed) {
      logEvent('info', 'device-named', `本机名称已按中枢配置更新为「${named.label}」（会话列表里其他设备看到的就是这个名字）`, {
        device: named.label,
      });
    }
    const entries: {
      kind: 'page' | 'file';
      path: string;
      hash: string;
      revision: number;
      /** 中枢端该路径是否已提炼（旧中枢不带此字段 → 视为未知，跳过账本补齐） */
      distilled?: boolean;
      /** 中枢端文件/页面 mtime（ms）；旧中枢不带 → 0（文件冲突退回旧行为） */
      mtime?: number;
    }[] = snap?.entries || [];
    const hubTargets = new Set(entries.map((e) => e.path));
    /**
     * 中枢见过、但当前不持有的路径（已删除、已改名移走的旧路径）。
     * 反向补推只对「中枢从没见过」的本端内容成立：把这类路径推回去等于让中枢
     * 复活已删页面并广播给所有端（成员停用期间中枢删页 → 重新接入即复活）。
     * 旧中枢不带该字段 → 视为空集，退回旧行为。
     */
    const hubStale = new Set<string>(Array.isArray(snap?.stale) ? snap.stale.map(String) : []);
    let pulled = 0;
    /** 本端补拉/补推的字节数（文件大小求和），对账摘要里显示，省得用户去猜同步了多少东西 */
    let pulledBytes = 0;
    let queued = 0;
    let itemFailed = 0;
    /** 对账涉及的具体文件名（各留前 3 个）：只写「拉取 4 项」用户不知道是哪些文件 */
    const pulledSamples: string[] = [];
    const queuedSamples: string[] = [];
    /** 中枢已提炼、本端账本缺失的来源路径：页面全部落位后统一补拉账本 */
    const ledgerRepairs: string[] = [];

    // hub → 本端
    const localPendingPaths = pendingPathGuards();
    for (let i = 0; i < entries.length; i += 1) {
      if (i > 0 && i % 24 === 0) await yieldEventLoop();
      const entry = entries[i];
      if (!syncAllowed(entry.kind, entry.path)) continue;
      // 本机已经删除 / 改名移走、只是还没推给中枢：中枢清单里的旧路径不能再拉回来，
      // 否则就是「删了又回来」「改名后新旧两份」。这两个集合来自落库的 outbox，重启后仍在。
      if (localPendingPaths.deleteTargets.has(entry.path) || localPendingPaths.moveOldPaths.has(entry.path)) {
        logEvent('info', 'pull-pending-local', `「${entry.path}」本机已删除或改名、尚未推送，中枢里的旧路径不再拉回`, {
          path: entry.path,
        });
        continue;
      }
      try {
        // 「已提炼」标记不在页面/文件正文里，内容 hash 一致≠账本一致：
        // 本端账本为空就记下来，循环结束后按来源路径补（页面先到位，账本才挂得上）
        if (entry.distilled === true && !isDistilledPath(entry.path)) ledgerRepairs.push(entry.path);
        if (entry.kind === 'page') {
          const localRaw = readPageRaw(entry.path);
          if (localRaw !== null && sha256Text(localRaw) === entry.hash) {
            setPageSyncRevision(entry.path, entry.revision);
            continue;
          }
          const localPagePending = pendingTargets.has(entry.path)
            || queue.some((item) => item.kind === 'page' && item.target === entry.path)
            || localPendingPaths.pageTargets.has(entry.path);
          if (localRaw !== null && (getPageSyncRevision(entry.path) > 0 || localPagePending)) {
            // 两端都有且内容不同、本端同步过该页或有尚未推送的离线改动 → 推本端内容由 hub 裁决（离线改动不丢）
            queued++;
            pushSample(queuedSamples, entry.path);
            enqueueLocalChange('page', entry.path);
            continue;
          }
          // 本端没有、或从未同步过（首次接入）→ 以 hub 为准拉取
          const detail = await getJson(`/api/sync/page-content?path=${encodeURIComponent(entry.path)}`);
          applyRemotePage(entry.path, String(detail.content ?? ''), entry.revision);
          pulled++;
          pushSample(pulledSamples, entry.path);
        } else {
          let localHash = '';
          try {
            localHash = cachedLocalFileSha256(safeJoin(entry.path));
          } catch { /* 本端没有 */ }
          if (localHash === entry.hash) {
            pendingFilePulls.delete(entry.path);
            continue;
          }
          const hubMtime = Number(entry.mtime || 0);
          const localPending = pendingTargets.has(entry.path)
            || queue.some((item) => item.kind === 'file' && item.target === entry.path)
            || localPendingPaths.fileTargets.has(entry.path);
          if (localHash) {
            // 两端文件内容不同：文件不可合并，按「较新者胜」裁决，而不是无条件本端优先。
            // 旧实现只要本端有文件就推，离线成员的旧副本会覆盖中枢新文件（真实回环：
            // 三个节点依次把同一对文件推来推去，最后谁跑对账谁赢）。
            // 本端已有待推送改动、或中枢没给 mtime（旧中枢）时保留旧行为。
            if (localPending) {
              queued++;
              pushSample(queuedSamples, entry.path);
              enqueueLocalChange('file', entry.path);
              continue;
            }
            const localMtime = mtimeMsOf(entry.path);
            if (hubMtime > 0 && localMtime <= hubMtime) {
              // 中枢那份更新（或同时刻）→ 拉中枢，别把旧内容推回去
              pulledBytes += await pullFile(entry.path, hubMtime, entry.hash || undefined);
              pendingFilePulls.delete(entry.path);
              pulled++;
              pushSample(pulledSamples, entry.path);
              continue;
            }
            queued++;
            pushSample(queuedSamples, entry.path);
            enqueueLocalChange('file', entry.path);
            continue;
          }
          pulledBytes += await pullFile(entry.path, hubMtime || undefined, entry.hash || undefined);
          pendingFilePulls.delete(entry.path);
          pulled++;
          pushSample(pulledSamples, entry.path);
        }
      } catch (error: any) {
        lastError = String(error?.message || error);
        itemFailed++;
        logEvent('warn', 'reconcile-item-failed', `「${entry.path}」对账没对上：${lastError}（已跳过，下一轮对账会再试一次）`, {
          kind: entry.kind,
          path: entry.path,
          error: lastError,
        });
      }
    }

    // 会话与看板：与页面/文件同一轮对账
    //  - 中枢清单里的会话：指纹不一致才拉完整快照合并（指纹是一条 SQL 聚合，不搬正文）
    //  - 中枢已删的会话（墓碑）：本端副本更旧就删掉，否则下面的补推会把它复活
    //  - 本端有、中枢没有的会话：补推（首次接入、中枢重装时的追赶）
    //  - 看板：全端唯一一份，谁的最新用谁
    const hubSessions: Array<{
      id: string;
      title?: string;
      hash?: string;
      updatedAt?: string;
      originNodeId?: string;
      originNodeLabel?: string;
    }> = syncAllowed('session', '') && Array.isArray(snap?.sessions) ? snap.sessions : [];
    const hubSessionById = new Map(hubSessions.map((item) => [String(item.id), item]));
    const hubTombstones: Array<{ sessionId: string; deletedAt: string }> = syncAllowed('session', '') && Array.isArray(snap?.tombstones)
      ? snap.tombstones
      : [];
    const hubTombstoneIds = new Set(hubTombstones.map((item) => String(item.sessionId)));
    const hubTombstoneById = new Map(hubTombstones.map((item) => [String(item.sessionId), item]));
    // 本端清单算一次：既要补推中枢没有的，也要把「本端比中枢新」的已有会话补推出去
    // （改名、沉淀、离线跑完一轮后重启都走这条，不能只看 id 是否存在）。
    const localSessions = syncAllowed('session', '') ? sessionManifest() : [];
    let sessionsPulled = 0;
    let labelsRepaired = 0;
    for (const entry of hubSessions) {
      const id = String(entry.id || '');
      if (!id || hubTombstoneIds.has(id) || isSystemSession(id)) continue;
      try {
        const originNodeId = String(entry.originNodeId || '');
        const originNodeLabel = String(entry.originNodeLabel || '');
        // 名字以中枢为准：本端记的是别端会话、名字却还是空着或那台设备的主机名时，就地刷成
        // 用户在中枢给设备起的名字——不必为一行名字再拉整份会话正文（旧中枢不带这两个字段，
        // 补不了就留给界面显示「其他设备」）
        if (repairSessionOriginLabel(id, originNodeLabel)) {
          labelsRepaired++;
          emit('session-changed', { id });
          continue;
        }
        // 本端更新时间比中枢新：本端有尚未上推的改动，先别拉中枢旧快照（会把改名/沉淀等覆盖），
        // 留给下面的「本端更新则补推」处理。旧中枢的清单没有 updatedAt，不能拿空串比较
        // （否则任何本机会话都会判成「更新」而永远不拉）。
        const localEntry = localSessions.find((item) => item.id === id);
        const hubUpdatedAt = String(entry.updatedAt || '');
        if (hubUpdatedAt && localEntry && localEntry.updatedAt > hubUpdatedAt) continue;
        const beforeFp = sessionFingerprint(id);
        if (beforeFp === String(entry.hash || '')) continue;
        const detail = await getJson(`/api/sync/session?id=${encodeURIComponent(id)}`);
        const snapshot = detail?.snapshot as SessionSnapshot | undefined;
        if (!snapshot) continue;
        // 清单里没有来源 id 的会话（旧版中枢上「建好但还没产生过变更」的行）：它只可能是中枢那边的
        // ——按中枢记来源，否则成员端会把它当成自己聊出来的，聊天列表里错标「本机」
        const mergedSession = mergeSessionSnapshot(
          snapshot,
          originNodeId || 'hub',
          originNodeLabel || (originNodeId ? '' : HUB_DEVICE_LABEL),
        );
        pendingSessionPulls.delete(id);
        if (mergedSession.created || sessionFingerprint(id) !== beforeFp) {
          sessionsPulled++;
        }
      } catch (error: any) {
        itemFailed++;
        logEvent('warn', 'reconcile-item-failed', `会话「${entry.title || id}」对账没对上：${error?.message || error}（已跳过，下一轮对账会再试一次）`, {
          kind: 'session',
          path: id,
          error: String(error?.message || error),
        });
      }
    }
    for (const item of hubTombstones) {
      const id = String(item.sessionId || '');
      if (!id) continue;
      const localUpdatedAt = sessionUpdatedAt(id);
      if (!localUpdatedAt || !item.deletedAt || localUpdatedAt > item.deletedAt) continue;
      // 墓碑时刻必须沿用中枢的删除时刻，不能写成「本机收到的时间」：否则别端在
      // 删除之后聊出的新内容会被这个更晚的本机墓碑永久挡在门外，甚至把它反删回去。
      deleteSessionWithTombstone(id, '', item.deletedAt);
      emit('session-changed', { id, deleted: true });
    }
    for (const entry of localSessions) {
      const hubEntry = hubSessionById.get(entry.id);
      const tombstone = hubTombstoneById.get(entry.id);
      // 旧中枢清单没有 updatedAt：没有可比的时间就维持旧行为（已有会话不主动补推），
      // 否则每次对账都会把所有本机会话重推一遍。
      const hubUpdatedAt = hubEntry ? String(hubEntry.updatedAt || '') : '';
      const localNewer = Boolean(hubEntry) && Boolean(hubUpdatedAt) && entry.updatedAt > hubUpdatedAt;
      const revivesDeleted = Boolean(tombstone?.deletedAt) && entry.updatedAt > String(tombstone?.deletedAt || '');
      if (hubEntry || tombstone) {
        if (!localNewer && !revivesDeleted) continue;
      }
      queued++;
      pushSample(queuedSamples, entry.title || entry.id);
      enqueueLocalChange('session', entry.id);
    }
    // 本端墓碑补推：离线删除后进程重启，内存队列没了；只靠「中枢清单里没有这个 id」永远
    // 不会处理本端墓碑，结果本机删了、中枢和其他设备一直保留。这里把中枢当前仍有、
    // 且不比自己墓碑新的会话补一条删除推送（中枢按 deleted_at 判断，过期删除会被拒）。
    if (syncAllowed('session', '')) {
      for (const item of listSessionTombstones()) {
        if (hubTombstoneIds.has(item.sessionId)) continue;
        const hubEntry = hubSessionById.get(item.sessionId);
        if (!hubEntry) continue;
        if (String(hubEntry.updatedAt || '') > item.deletedAt) continue;
        queued++;
        pushSample(queuedSamples, item.sessionId);
        enqueueLocalChange('session', item.sessionId, undefined, true, item.deletedAt);
      }
    }
    if (syncAllowed('board', BOARD_SYNC_ID)) {
      const localBoard = collectBoardPayload();
      const hubBoard = snap?.board as BoardPayload | undefined;
      if (localBoard && (!hubBoard || boardWins(localBoard, hubBoard))) {
        queued++;
        pushSample(queuedSamples, '任务看板');
        enqueueLocalChange('board', BOARD_SYNC_ID);
      } else if (hubBoard && mergeBoardPayload(hubBoard)) {
        emit('board-changed', { from: String(hubBoard.nodeId || '') });
      }
    }
    // 客户调研：与页面/文件同一轮对账
    //  - 中枢清单里的完成态记录与墓碑：快照 hash 不一致才拉完整快照合并（清单只带 hash，不搬报告正文）
    //  - 拉回来仍对不上、且本端更新（典型：离线期间删除产生的墓碑）：补推本端这一份，
    //    否则「中枢删了本端没有」或「本端删了中枢没有」会一直停在两端不一致
    //  - 本端有、中枢清单没有的记录：补推（首次接入、中枢重装时的追赶）
    const hubResearch: Array<{ id: string; customer?: string; updatedAt?: string; hash?: string }> =
      syncAllowed('research', '') && Array.isArray(snap?.research) ? snap.research : [];
    const hubResearchIds = new Set(hubResearch.map((item) => String(item.id)));
    let researchPulled = 0;
    for (const entry of hubResearch) {
      const id = String(entry.id || '');
      if (!id) continue;
      try {
        const hubHash = String(entry.hash || '');
        if (researchContentHash(id) === hubHash) continue;
        const localAt = researchUpdatedAt(id);
        const hubAt = String(entry.updatedAt || '');
        const detail = await getJson(`/api/sync/research?id=${encodeURIComponent(id)}`);
        const snapshot = detail?.snapshot as ResearchSnapshot | undefined;
        const merged = snapshot ? mergeResearchSnapshot(snapshot) : { created: false, updated: false };
        if (merged.created || merged.updated) researchPulled++;
        pendingResearchPulls.delete(id);
        // 拉下来合并后仍不一致：本端那一份更新（或本端是墓碑——删除必须传出去），补推
        const localSnapshot = collectResearchSnapshot(id);
        const stillDiffers = researchContentHash(id) !== hubHash;
        const localNewer = Boolean(localAt) && (!hubAt || localAt > hubAt);
        if (stillDiffers && localSnapshot && (localNewer || localSnapshot.deleted === 1)) {
          queued++;
          pushSample(queuedSamples, entry.customer || localSnapshot.customer || id);
          enqueueLocalChange('research', id);
        }
      } catch (error: any) {
        itemFailed++;
        logEvent('warn', 'reconcile-item-failed', `客户调研记录「${entry.customer || id}」对账没对上：${error?.message || error}（已跳过，下一轮对账会再试一次）`, {
          kind: 'research',
          path: id,
          error: String(error?.message || error),
        });
      }
    }
    for (const entry of syncAllowed('research', '') ? researchManifest() : []) {
      if (hubResearchIds.has(entry.id)) continue;
      queued++;
      pushSample(queuedSamples, entry.customer || entry.id);
      enqueueLocalChange('research', entry.id);
    }

    // 本端 → hub：只补推 hub「从没见过」的页面/文件。hub 报过的已删/已改名旧路径不推，
    // 否则等于把中枢已删页面复活并广播给所有端（成员停用期间中枢删页 → 重新接入即复活）。
    for (const key of PREFERENCE_KEYS) {
      if (!syncAllowed('preference', key)) continue;
      const remote = snap?.preferences?.[key];
      const local = preferenceValue(key);
      if (remote) mergePreference(key, remote);
      if (local && preferenceWins(local, remote || null)) enqueueLocalChange('preference', key);
    }
    const localEntries = localSnapshot();
    for (let i = 0; i < localEntries.length; i += 1) {
      if (i > 0 && i % 24 === 0) await yieldEventLoop();
      const entry = localEntries[i];
      if (!syncAllowed(entry.kind, entry.path) || hubTargets.has(entry.path)) continue;
      if (hubStale.has(entry.path)) {
        const hasPending = pendingTargets.has(entry.path)
          || queue.some((item) => (item.kind === 'page' || item.kind === 'file') && item.target === entry.path)
          || localPendingPaths.pageTargets.has(entry.path)
          || localPendingPaths.fileTargets.has(entry.path);
        // 长期离线成员在 oplog 裁剪后收不到删除 op：中枢已删且本端无未推改动（页面需已纳管）时移入回收站。
        const canClean = cursorBeforeReconcile > 0 && !hasPending
          && (entry.kind === 'file' || getPageSyncRevision(entry.path) > 0);
        if (canClean) {
          try {
            moveToTrash(entry.path, 'sync');
          } catch {
            markPageDeleted(entry.path);
          }
          if (entry.kind === 'file') emit('file-changed', { path: entry.path });
          logEvent('info', 'reconcile-stale-cleaned', `中枢已删除「${entry.path}」，对账时已将本机旧副本移入回收站`, {
            kind: entry.kind,
            path: entry.path,
          });
        }
        continue;
      }
      if (localPendingPaths.moveTargets.has(entry.path)) continue;
      queued++;
      pushSample(queuedSamples, entry.path);
      enqueueLocalChange(entry.kind, entry.path);
    }
    // 证据账本补齐：中枢已提炼而本端账本为空（载体页面 op 早已被 oplog 裁剪、或本端是后加入的）。
    // 排在页面拉取之后——贡献按页路径落位，页面到位才能挂上；但产物页面在中枢已删除时
    // 本端永远不会有该页，此时快照里的 active 版本行也已足以恢复「已提炼」标记
    // （isDistilledPath 认版本行）。这一步可重复执行（applyEvidenceSnapshot 按来源路径精确替换）。
    let repaired = 0;
    for (const sourcePath of ledgerRepairs) {
      try {
        const res = await getJson(`/api/sync/evidence?path=${encodeURIComponent(sourcePath)}`);
        const snapshot = (res?.snapshot || null) as EvidenceSnapshot | null;
        if (snapshot) {
          applyEvidenceSnapshot(snapshot);
          if (isDistilledPath(sourcePath)) repaired++;
        }
      } catch (error: any) {
        logEvent('warn', 'ledger-repair-failed', `「${sourcePath}」的提炼账本没能补上：${error?.message || error}（下轮对账会再试）`, {
          path: sourcePath,
          error: error?.message || String(error),
        });
      }
    }
    const ms = Date.now() - startedAt;
    lastSyncAt = new Date().toISOString();
    logEvent(
      'info',
      'reconcile-done',
      `全量对账完成（${REASON_LABELS[reason]}，${formatDuration(ms)}）：中枢共 ${entries.length} 项 · 从中枢拉取 ${pulled} 项${pulledBytes ? `（${formatBytes(pulledBytes)}）` : ''}${sampleText(pulledSamples)} · 本机补推 ${queued} 项${sampleText(queuedSamples)} · 失败 ${itemFailed} 项 · 待补拉文件 ${pendingFilePulls.size} · 补齐提炼账本 ${repaired}/${ledgerRepairs.length}${sessionsPulled ? ` · 补拉会话 ${sessionsPulled} 条` : ''}${researchPulled ? ` · 补拉客户调研 ${researchPulled} 条` : ''}${labelsRepaired ? ` · 对齐会话来源名 ${labelsRepaired} 条` : ''}`,
      {
        reason,
        ms,
        hubEntries: entries.length,
        pulled,
        pulledBytes,
        queued,
        failed: itemFailed,
        pendingPulls: pendingFilePulls.size,
        ledgerRepaired: repaired,
        ledgerTotal: ledgerRepairs.length,
        sessionsPulled,
        researchPulled,
        sessionLabelsRepaired: labelsRepaired,
        localEntries: localEntries.length,
        pulledSamples,
        queuedSamples,
      }
    );
    if (cursorBeforeReconcile === 0 && Number(snap?.cursor) > 0) {
      setCursor(Number(snap.cursor));
    }
    await pushLoop();
  } catch (error: any) {
    logEvent('error', 'reconcile-failed', `全量对账失败（${REASON_LABELS[reason]}）：${error?.message || error}；本端内容保持原样，联网后会自动重试`, {
      reason,
      error: error?.message || String(error),
      ms: Date.now() - startedAt,
    });
    throw error;
  } finally {
    reconcileRunning = false;
    if (reconcileRequested) {
      reconcileRequested = false;
      if (syncConfigEnabled()) void reconcile('manual');
    }
  }
}

/** 本端 brain 目录路径清单（只用于发现「本端有、中枢没有」的补推条目，不再无谓全库读盘算 hash） */
function localSnapshot(): { kind: 'page' | 'file'; path: string }[] {
  const out: { kind: 'page' | 'file'; path: string }[] = [];
  function walk(rel: string): void {
    const absDir = safeJoin(rel);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (isTransientBrainPath(childRel)) continue;
      // vault 内嵌套的 brain/ 副本不进清单：本端即使残留这份副本，也不该再推给中枢
      if (isNestedVaultPath(childRel)) continue;
      if (e.isDirectory()) {
        walk(childRel);
      } else if (classifyBrainEntry(childRel) === 'page') {
        out.push({ kind: 'page', path: childRel });
      } else {
        out.push({ kind: 'file', path: childRel });
      }
    }
  }
  walk('');
  return out;
}

/**
 * 拉一个会话的完整快照并合并；远端 hash 与本端一致时直接跳过（省一趟请求）。
 * 与文件拉取同构：失败由调用方记入 pendingSessionPulls，由 retryPendingPulls 周期重试。
 */
async function pullSessionIfChanged(
  sessionId: string,
  remoteHash: string,
  nodeId: string,
  nodeLabel: string
): Promise<boolean> {
  if (!sessionId || !syncAllowed('session', sessionId)) return false;
  if (remoteHash && remoteHash === sessionContentHash(sessionId)) return false;
  let snapshot: SessionSnapshot | undefined;
  try {
    const res = await getJson(`/api/sync/session?id=${encodeURIComponent(sessionId)}`);
    snapshot = res?.snapshot as SessionSnapshot | undefined;
  } catch (error: any) {
    // 中枢已经删掉这个会话（清单是拉取前取的）：没有可拉的内容，不算失败、不进待补拉
    if (String(error?.message || '').includes('404')) {
      pendingSessionPulls.delete(sessionId);
      return false;
    }
    throw error;
  }
  if (!snapshot || !syncAllowed('session', sessionId)) return false;
  const merged = mergeSessionSnapshot(snapshot, nodeId, nodeLabel);
  pendingSessionPulls.delete(sessionId);
  emit('session-changed', { id: sessionId, created: merged.created, messages: merged.messages });
  return true;
}

/**
 * 拉一条客户调研记录的完整快照并合并；远端 hash 与本端一致时直接跳过（省一趟请求）。
 * 与文件/会话拉取同构：失败由调用方记入 pendingResearchPulls，由 retryPendingFilePulls 周期重试。
 */
async function pullResearchIfChanged(taskId: string, remoteHash: string): Promise<boolean> {
  if (!taskId || !syncAllowed('research', taskId)) return false;
  if (remoteHash && remoteHash === researchContentHash(taskId)) return false;
  let snapshot: ResearchSnapshot | undefined;
  try {
    const res = await getJson(`/api/sync/research?id=${encodeURIComponent(taskId)}`);
    snapshot = res?.snapshot as ResearchSnapshot | undefined;
  } catch (error: any) {
    // 中枢已经没有这条记录（清单是拉取前取的）：没有可拉的内容，不算失败、不进待补拉
    if (String(error?.message || '').includes('404')) {
      pendingResearchPulls.delete(taskId);
      return false;
    }
    throw error;
  }
  if (!snapshot || !syncAllowed('research', taskId)) return false;
  const merged = mergeResearchSnapshot(snapshot);
  pendingResearchPulls.delete(taskId);
  return merged.created || merged.updated;
}

/** 重试此前拉取失败的文件、会话与客户调研（成功移出集合；失败留待下一轮） */
async function retryPendingFilePulls(): Promise<void> {
  if (pendingFilePulls.size === 0 && pendingSessionPulls.size === 0 && pendingResearchPulls.size === 0) return;
  for (const [relPath, pending] of Array.from(pendingFilePulls)) {
    const localPending = pendingTargets.has(relPath)
      || queue.some((item) => item.kind === 'file' && item.target === relPath);
    // 本机有尚未推送的编辑且比中枢那份新：等推送收口，别让补拉把编辑盖掉
    if (localPending && (!pending.mtime || mtimeMsOf(relPath) > pending.mtime)) continue;
    try {
      const bytes = await pullFileIfChanged(relPath, pending.hash, pending.mtime || undefined);
      pendingFilePulls.delete(relPath);
      logEvent('info', 'file-pull-retry-ok', `补拉文件成功 ${relPath}${bytes ? `（${formatBytes(bytes)}）` : ''}`, {
        path: relPath,
        bytes,
        pending: pendingFilePulls.size,
      });
    } catch (error: any) {
      const message = String(error?.message || error);
      if (/拉取文件失败 404/.test(message)) {
        // 中枢已经没有这个文件（等待期间被删）：移出队列，避免每分钟 404 重试。
        pendingFilePulls.delete(relPath);
        logEvent('info', 'file-pull-missing', `补拉文件「${relPath}」时中枢已不存在，移出待补拉队列`, { path: relPath });
        continue;
      }
      logEvent('warn', 'file-pull-retry-failed', `补拉文件仍失败 ${relPath}：${message}`, {
        path: relPath,
        error: message,
        pending: pendingFilePulls.size,
      });
    }
  }
  // 会话快照与文件同一节拍补拉：会话正文更大，一次失败不该让它永远停在「历史不全」的状态
  for (const [sessionId, pending] of Array.from(pendingSessionPulls)) {
    if (!syncAllowed('session', sessionId)) { pendingSessionPulls.delete(sessionId); continue; }
    try {
      await pullSessionIfChanged(sessionId, pending.hash, pending.nodeId, pending.nodeLabel);
      pendingSessionPulls.delete(sessionId);
      logEvent('info', 'session-pull-retry-ok', `补拉会话成功「${sessionId}」`, {
        session: sessionId,
        pending: pendingSessionPulls.size,
      });
    } catch (error: any) {
      logEvent('warn', 'session-pull-retry-failed', `补拉会话仍失败「${sessionId}」：${error?.message || error}`, {
        session: sessionId,
        error: error?.message || String(error),
        pending: pendingSessionPulls.size,
      });
    }
  }
  // 客户调研记录同一节拍补拉：报告正文可能不小，一次失败不该让它永远缺在对端
  for (const [taskId, pending] of Array.from(pendingResearchPulls)) {
    if (!syncAllowed('research', taskId)) { pendingResearchPulls.delete(taskId); continue; }
    try {
      await pullResearchIfChanged(taskId, pending.hash);
      pendingResearchPulls.delete(taskId);
      logEvent('info', 'research-pull-retry-ok', `补拉客户调研记录成功「${taskId}」`, {
        research: taskId,
        pending: pendingResearchPulls.size,
      });
    } catch (error: any) {
      logEvent('warn', 'research-pull-retry-failed', `补拉客户调研记录仍失败「${taskId}」：${error?.message || error}`, {
        research: taskId,
        error: error?.message || String(error),
        pending: pendingResearchPulls.size,
      });
    }
  }
}

/** 周期自愈：全量对账兜底未知路径的漏同步（SSE/补拉都修不了的静默不一致） */
const HEAL_INTERVAL_MS = 15 * 60_000;
const PULL_RETRY_MS = 60_000;

function isSelfAbort(error: any): boolean {
  return error?.name === 'AbortError';
}

async function runLoop(): Promise<void> {
  while (running) {
    try {
      // 每轮连接前先择优一次（内部有 20 秒节流）：刚开机/刚换网络时第一轮就试对地址
      await probeLinkChannel();
      // 先探一次中枢身份/协议能力：旧中枢→新成员的推送要据此判断哪些类型能推
      await refreshHubInfo();
      await syncMissedChanges();
      await pushLoop();
      await retryPendingFilePulls();
      await consumeStream();
    } catch (error: any) {
      // 停用/改配置导致的主动中断不是故障：不写「最近错误」，避免误报
      if (!isSelfAbort(error)) {
        connected = false;
        lastError = String(error?.message || error);
        markDisconnected(error);
        // 断联要写清「断了多久、为什么、本地改动会不会丢」：队列里的改动等重连后自动补推
        const downFor = disconnectedSince ? formatDuration(Date.now() - disconnectedSince) : '刚刚';
        logEvent('warn', 'disconnected', `与中枢的联系中断（已持续 ${downFor}，第 ${disconnectAttempts} 次重试）：${lastError}；${Math.round(backoffMs / 1000)} 秒后自动重连`
          + `${queue.length ? `，本机 ${queue.length} 项改动仍保存在本地，连上后自动补推` : ''}`, {
          error: lastError,
          backoffMs,
          attempts: disconnectAttempts,
          pending: queue.length,
          downMs: disconnectedSince ? Date.now() - disconnectedSince : 0,
        });
      }
    }
    if (!running) break;
    await sleep(backoffMs);
    backoffMs = Math.min(backoffMs * 2, 30_000);
  }
}

/** 换中枢 / 解除绑定：清掉只对旧关系成立的运行期状态（队列、暂存、补拉、退避） */
export function resetClientRuntime(clearOutbox = true): void {
  queue.length = 0;
  heldQueue.length = 0;
  hubRejectedKinds.clear();
  heldKindsLogged.clear();
  unknownOpKinds.clear();
  hubIdentity = null;
  hubInfoFetchedAt = 0;
  hubInfoError = '';
  hubInfoLastLogged = '';
  if (unknownOpReconcileTimer) {
    clearTimeout(unknownOpReconcileTimer);
    unknownOpReconcileTimer = null;
  }
  pendingTargets.clear();
  stashed.clear();
  pendingFilePulls.clear();
  pendingSessionPulls.clear();
  pendingResearchPulls.clear();
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  pushRetryMs = 3000;
  reconcileRequested = false;
  syncing = false;
  connected = false;
  lastError = null;
  if (clearOutbox) clearPendingOps();
}

/** 启动/重连时恢复落库的 outbox：离线删除、改名、编辑在进程重启后继续补推 */
export function restorePendingOps(): void {
  for (const op of loadPendingOps()) {
    if (!syncAllowed(op.kind, op.target, op.oldPath)) {
      removePendingOp(op.id);
      continue;
    }
    if (queue.some((item) => item.dbId === op.id)) continue;
    queue.push({
      kind: op.kind as SyncKind,
      target: op.target,
      oldPath: op.oldPath || undefined,
      deleted: op.deleted,
      deletedAt: op.deletedAt || undefined,
      dbId: op.id,
    });
  }
}

export function startClient(): void {
  if (running) return;
  running = true;
  // 引导阶段开始：全量对账 + 从头补拉走完、SSE 连上之前，面板显示「同步中」
  syncing = true;
  bootstrapStartedAt = Date.now();
  backoffMs = 1000;
  pushRetryMs = 3000;
  restorePendingOps();
  logEvent('info', 'start', `同步客户端启动（节点 ${currentNodeId().slice(0, 8)}）`, {
    node: currentNodeId(),
    hub: hubUrl(),
  });
  loopPromise = runLoop();
  loopPromise.catch(() => {
    running = false;
  });
  if (pullRetryTimer) clearInterval(pullRetryTimer);
  pullRetryTimer = setInterval(() => {
    void retryPendingFilePulls();
  }, PULL_RETRY_MS);
  pullRetryTimer.unref();
  if (healTimer) clearInterval(healTimer);
  healTimer = setInterval(() => {
    if (!running) return;
    void reconcile('heal').catch(() => { /* reconcile 内部已记日志 */ });
  }, HEAL_INTERVAL_MS);
  healTimer.unref();
  // 定期重探中枢身份/协议：中枢升级后即使 SSE 没断，也能及时解除「版本较旧」限制并释放暂存改动
  if (hubInfoTimer) clearInterval(hubInfoTimer);
  hubInfoTimer = setInterval(() => {
    if (!running) return;
    void refreshHubInfo(true);
  }, HUB_INFO_REFRESH_MS);
  hubInfoTimer.unref();
  // 定期复探：从公司回到家、或局域网恢复后自动升回局域网直连
  if (linkTimer) clearInterval(linkTimer);
  linkTimer = setInterval(() => {
    if (!running) return;
    void probeLinkChannel(true).catch(() => { /* 探测失败由下一轮重试 */ });
  }, LINK_REPROBE_INTERVAL_MS);
  linkTimer.unref();
}

export function stopClient(): void {
  const wasRunning = running;
  running = false;
  connected = false;
  syncing = false;
  // 下次启动重新择优：回落到配置的中枢地址，避免拿着上一段会话选中的地址直接连
  activeBase = null;
  if (wasRunning) logEvent('info', 'stopped', '同步客户端已停止', { pending: queue.length, pendingPulls: pendingFilePulls.size });
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  if (pullRetryTimer) {
    clearInterval(pullRetryTimer);
    pullRetryTimer = null;
  }
  if (healTimer) {
    clearInterval(healTimer);
    healTimer = null;
  }
  if (linkTimer) {
    clearInterval(linkTimer);
    linkTimer = null;
  }
  if (hubInfoTimer) {
    clearInterval(hubInfoTimer);
    hubInfoTimer = null;
  }
  // 唤醒可能在退避 sleep 中的后台循环，让它立即观察到 running=false
  try {
    sleepAbort?.();
  } catch { /* already done */ }
  try {
    streamAbort?.abort();
  } catch { /* 已结束 */ }
}

/**
 * 首次接入引导开始：reinitClient 在「对账 → 进常驻循环」之前调用。
 * 面板据此在整段引导期间显示「同步中」，而不是在中枢已应答、内容正在进来时显示「未连接」。
 */
export function beginBootstrap(): void {
  syncing = true;
  bootstrapStartedAt = Date.now();
}

/** /api/sync/status 里带的日志尾巴条数（见 clientStatus 注释） */
const STATUS_LOG_TAIL = 60;

export function clientStatus(): ClientStatus {
  return {
    enabled: syncConfigEnabled(),
    connected,
    syncing: syncing && (!bootstrapStartedAt || Date.now() - bootstrapStartedAt < BOOTSTRAP_STALE_MS),
    reconciling: reconcileRunning,
    hubUrl: hubUrl(),
    hubToken: hubToken(),
    nodeId: currentNodeId(),
    cursor: getCursor(),
    pending: queue.length + heldQueue.length,
    pendingPulls: pendingFilePulls.size,
    lastSyncAt,
    lastError,
    protocol: SYNC_PROTOCOL_VERSION,
    supportedKinds: localSupportedKinds(),
    hub: hubInfoForStatus(),
    link: linkStatus(),
    // 兼容旧口径：/api/sync/status 仍带一段日志尾巴（首页状态条与「立即同步」只认最新事件时间，
    // 状态日志尾巴 60 条足够）；完整分页/筛选走 /api/sync/log。首轮全量对账期间界面每 5 秒轮询一次
    // 这个接口，不再白搬 200 条。
    log: recentSyncLog(STATUS_LOG_TAIL),
  };
}

/** 等待后台循环退出（配置变更/测试收尾用） */
export async function stopClientAndWait(): Promise<void> {
  stopClient();
  try {
    await loopPromise;
  } catch { /* 循环内已兜底 */ }
  if (probeInflight) {
    try {
      await probeInflight;
    } catch { /* 探测已兜底 */ }
  }
  if (pushInflight) {
    try {
      await pushInflight;
    } catch { /* 推送已兜底 */ }
  }
  loopPromise = null;
}
