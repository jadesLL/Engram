import { codeIdentity, currentVersion } from '../lib/version.js';
import type { SyncKind } from './store.js';

/**
 * 多端同步协议版本与能力协商。
 *
 * 背景：中枢与成员端各自更新（桌面端/Android 自动更新，Docker 中枢手动更新），
 * 两端代码版本可能长期错位。没有协商时：
 *  - 新成员向旧中枢推新 SyncKind → 旧中枢 400「未知同步类型」，成员端把它当永久失败丢弃；
 *  - 新中枢向旧成员广播新 SyncKind → 旧成员静默跳过并推进水位，内容无声缺失。
 *
 * 协议约定：
 *  - protocol 1 = 未协商的旧端；假定支持协商引入前已有的全部类型（PROTOCOL_1_KINDS）。
 *  - protocol 2 = 显式协商：成员在 SSE / changes 请求里上报 protocol + kinds，
 *    中枢按对端能力过滤广播与补拉；成员按中枢声明的 supportedKinds 决定能否推送。
 *  - 以后新增 SyncKind / 破坏性字段语义时递增 SYNC_PROTOCOL_VERSION，
 *    且不得往 PROTOCOL_1_KINDS 里追加——旧端永远不该收到它们不认识的类型。
 */
export const SYNC_PROTOCOL_VERSION = 2;
export const LEGACY_SYNC_PROTOCOL = 1;

/** 当前版本支持的全部同步类型（协议 2） */
export const SYNC_KINDS: readonly SyncKind[] = [
  'page',
  'file',
  'delete',
  'move',
  'session',
  'board',
  'preference',
  'research',
];

/**
 * 未做协议协商的旧端（protocol 1）能安全处理的类型集合。
 * 这是「协商引入时已经发布」的类型快照，后续新增类型严禁加进来。
 */
export const PROTOCOL_1_KINDS: readonly SyncKind[] = [
  'page',
  'file',
  'delete',
  'move',
  'session',
  'board',
  'preference',
  'research',
];

export interface SyncCapabilities {
  /** 对端声明的同步协议版本（未声明时为 LEGACY_SYNC_PROTOCOL） */
  protocol: number;
  /** 对端支持、可以安全收发/广播的 SyncKind */
  supportedKinds: SyncKind[];
  /** true = 对端没有做协议协商（旧版本），按 PROTOCOL_1_KINDS 保守处理 */
  legacy: boolean;
}

export function isSyncKind(value: unknown): value is SyncKind {
  return typeof value === 'string' && (SYNC_KINDS as readonly string[]).includes(value);
}

/** 解析协议版本号：只接受 1..999 的正整数，其余视为未声明 */
export function parseSyncProtocol(value: unknown): number | null {
  const n = typeof value === 'number' ? value : Number(String(value ?? '').trim());
  if (!Number.isInteger(n) || n < 1 || n > 999) return null;
  return n;
}

/**
 * 解析对端声明的 SyncKind 列表：支持逗号分隔字符串或数组；
 * 过滤未知值并按 SYNC_KINDS 的稳定顺序去重。
 */
export function parseSyncKinds(value: unknown): SyncKind[] {
  const raw: string[] = Array.isArray(value)
    ? value.map((item) => String(item).trim())
    : typeof value === 'string'
      ? value.split(',').map((item) => item.trim())
      : [];
  const seen = new Set(raw);
  return SYNC_KINDS.filter((kind) => seen.has(kind));
}

export function legacyCapabilities(): SyncCapabilities {
  return {
    protocol: LEGACY_SYNC_PROTOCOL,
    supportedKinds: [...PROTOCOL_1_KINDS],
    legacy: true,
  };
}

/**
 * 把对端显式声明的 protocol/kinds 归一成能力集：
 *  - 未声明/旧协议（≤1）→ legacyCapabilities()
 *  - protocol ≥ 2 且声明了 kinds → 按声明过滤（未知值丢掉）
 *  - protocol ≥ 2 但没声明 kinds → 退回 PROTOCOL_1_KINDS（不假设支持更新类型）
 */
export function normalizeCapabilities(protocol: unknown, kinds: unknown): SyncCapabilities {
  const parsedProtocol = parseSyncProtocol(protocol);
  if (parsedProtocol === null || parsedProtocol <= LEGACY_SYNC_PROTOCOL) return legacyCapabilities();
  const parsedKinds = parseSyncKinds(kinds);
  return {
    protocol: parsedProtocol,
    supportedKinds: parsedKinds.length ? parsedKinds : [...PROTOCOL_1_KINDS],
    legacy: false,
  };
}

/** 中枢成员表里记录的对端能力（protocol=0 / supported_kinds 为空 => 旧成员） */
export function peerCapabilities(peer: {
  protocol?: number | null;
  supported_kinds?: string | null;
} | null | undefined): SyncCapabilities {
  if (!peer) return legacyCapabilities();
  const protocol = Number(peer.protocol || 0);
  if (protocol <= LEGACY_SYNC_PROTOCOL) return legacyCapabilities();
  return normalizeCapabilities(protocol, String(peer.supported_kinds || ''));
}

export function capabilitiesSupportKind(caps: SyncCapabilities | null | undefined, kind: string): boolean {
  if (!caps) return true; // 能力未知时乐观发送：旧中枢不认识的类型会由 400 识别并暂停
  if (!isSyncKind(kind)) return false;
  return caps.supportedKinds.includes(kind);
}

/** 中枢身份与协议能力（/api/sync/hub-info 与 /api/sync/snapshot 的 hubInfo 字段共用） */
export interface HubInfoPayload {
  version: string;
  commit: string;
  protocol: number;
  supportedKinds: SyncKind[];
}

export function hubInfoPayload(): HubInfoPayload {
  return {
    version: currentVersion(),
    commit: codeIdentity().commit,
    protocol: SYNC_PROTOCOL_VERSION,
    supportedKinds: [...SYNC_KINDS],
  };
}

/** 中枢对不支持的类型抛出的结构化错误（路由层映射为 400 + code） */
export const HUB_UNSUPPORTED_KIND_CODE = 'hub-unsupported-kind';

export class UnsupportedSyncKindError extends Error {
  readonly code = HUB_UNSUPPORTED_KIND_CODE;
  readonly kind: string;
  constructor(kind: unknown) {
    const label = String(kind ?? '');
    super(`未知同步类型: ${label}`);
    this.name = 'UnsupportedSyncKindError';
    this.kind = label;
  }
}
