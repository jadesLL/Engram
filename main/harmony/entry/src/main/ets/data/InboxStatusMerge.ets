/**
 * 收集箱状态合并与能力/分类判定（纯逻辑，对齐 Android InboxStatusMerge.kt 与 server inboxItems.ts / inboxConvert.ts）。
 *
 * 合并优先级：
 *  1. 中枢成功响应（最新）> 本地持久化缓存（updatedAt 新者）> 本地磁盘推导；
 *  2. 任何情况下磁盘上已存在转换产物或入库副本都不得降回 pending，
 *     也不得把本机已入库降回已转换；
 *  3. 中枢没返回或本轮离线时保留缓存与本地推导结果，避免列表整体倒回「待整理」。
 */

export const INBOX_STATUS_PENDING: string = 'pending';
export const INBOX_STATUS_CONVERTING: string = 'converting';
export const INBOX_STATUS_CONVERTED: string = 'converted';
export const INBOX_STATUS_ADOPTED: string = 'adopted';
export const INBOX_STATUS_FAILED: string = 'failed';

export interface InboxItemStatus {
  path: string;
  /** pending / converting / converted / adopted / failed */
  status: string;
  derivedPath: string | null;
  adoptedPath: string | null;
  error: string;
  /** 状态观测时刻（毫秒）：0 表示本地磁盘推导，永远让缓存与中枢响应优先 */
  updatedAt: number;
  /** 本地磁盘确证存在转换产物（derivedPath）或入库副本（adoptedPath） */
  artifactOnDisk: boolean;
}

const OFFICE_EXTS: Set<string> = new Set<string>(['docx', 'xlsx', 'pptx']);
const PDF_EXTS: Set<string> = new Set<string>(['pdf']);
const TEXT_CAP_EXTS: Set<string> = new Set<string>([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'log', 'yaml', 'yml', 'xml', 'html', 'htm', 'ini', 'conf'
]);
const AGENT_ONLY_EXTS: Set<string> = new Set<string>([
  'png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tif', 'tiff', 'heic', 'avif', 'svg'
]);
const VIDEO_AUDIO_EXTS: Set<string> = new Set<string>([
  'mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'amr',
  'mp4', 'mov', 'mkv', 'avi', 'webm', 'flv', 'wmv', 'm4v', '3gp'
]);

const DOC_CAT_EXTS: Set<string> = new Set<string>(['doc', 'docx', 'odt', 'rtf']);
const SHEET_CAT_EXTS: Set<string> = new Set<string>(['xls', 'xlsx', 'csv', 'ods']);
const SLIDE_CAT_EXTS: Set<string> = new Set<string>(['ppt', 'pptx', 'odp']);
const IMAGE_CAT_EXTS: Set<string> = new Set<string>([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'tif', 'tiff', 'heic', 'avif'
]);
const TEXT_CAT_EXTS: Set<string> = new Set<string>([
  'txt', 'md', 'markdown', 'json', 'log', 'yaml', 'yml', 'xml'
]);
const WEB_CAT_EXTS: Set<string> = new Set<string>(['html', 'htm']);
const AUDIO_CAT_EXTS: Set<string> = new Set<string>(['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'amr']);
const VIDEO_CAT_EXTS: Set<string> = new Set<string>(['mp4', 'mov', 'mkv', 'avi', 'webm', 'flv', 'wmv', 'm4v', '3gp']);
const ARCHIVE_CAT_EXTS: Set<string> = new Set<string>(['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz']);

export function isInboxOriginalPath(rel: string): boolean {
  if (!rel.startsWith('收集箱/')) return false;
  if (rel === '收集箱/转换结果' || rel.startsWith('收集箱/转换结果/')) return false;
  return true;
}

export function inboxCategoryOfExt(ext: string): string {
  const e = ext.toLowerCase();
  if (DOC_CAT_EXTS.has(e)) return 'document';
  if (SHEET_CAT_EXTS.has(e)) return 'spreadsheet';
  if (SLIDE_CAT_EXTS.has(e)) return 'presentation';
  if (e === 'pdf') return 'pdf';
  if (IMAGE_CAT_EXTS.has(e)) return 'image';
  if (TEXT_CAT_EXTS.has(e)) return 'text';
  if (WEB_CAT_EXTS.has(e)) return 'web';
  if (AUDIO_CAT_EXTS.has(e)) return 'audio';
  if (VIDEO_CAT_EXTS.has(e)) return 'video';
  if (ARCHIVE_CAT_EXTS.has(e)) return 'archive';
  return 'other';
}

export function inboxCapabilityOfExt(ext: string, isVideoPlaceholder: boolean): string {
  const e = ext.toLowerCase();
  if (OFFICE_EXTS.has(e)) return 'office';
  if (PDF_EXTS.has(e)) return 'pdf';
  if (TEXT_CAP_EXTS.has(e)) return isVideoPlaceholder ? 'video' : 'text';
  if (VIDEO_AUDIO_EXTS.has(e)) return 'video';
  if (AGENT_ONLY_EXTS.has(e)) return 'agent-only';
  return 'unsupported';
}

export function inboxHintOfCapability(capability: string): string {
  if (capability === 'agent-only') {
    return '这份文件需要 Agent 通道（图片识别）：让内置 Agent 或外部 Agent 处理它';
  }
  if (capability === 'unsupported') {
    return '这一版还转不了这种格式：压缩包与未知二进制请先解包成具体文件再拖进来';
  }
  return '';
}

/** 文件名 stem 归一：「周报」与「周报 (2)」都算「周报」（对齐 server 与 Android 口径）。 */
export function inboxStemKey(stem: string): string {
  const open = stem.lastIndexOf(' (');
  if (open <= 0 || !stem.endsWith(')')) return stem;
  const inner = stem.substring(open + 2, stem.length - 1);
  if (inner.length === 0) return stem;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner.charCodeAt(i);
    if (ch < 48 || ch > 57) return stem;
  }
  return stem.substring(0, open);
}

function copyStatus(
  src: InboxItemStatus,
  status: string,
  derivedPath: string | null,
  adoptedPath: string | null,
  error: string
): InboxItemStatus {
  return {
    path: src.path,
    status: status,
    derivedPath: derivedPath,
    adoptedPath: adoptedPath,
    error: error,
    updatedAt: src.updatedAt,
    artifactOnDisk: src.artifactOnDisk
  };
}

function preferHub(hub: InboxItemStatus, local: InboxItemStatus, base: InboxItemStatus): InboxItemStatus {
  if (hub.status !== INBOX_STATUS_PENDING) {
    if (hub.status === INBOX_STATUS_CONVERTED &&
      local.status === INBOX_STATUS_ADOPTED &&
      local.adoptedPath !== null) {
      return copyStatus(
        hub,
        INBOX_STATUS_ADOPTED,
        hub.derivedPath !== null ? hub.derivedPath : local.derivedPath,
        local.adoptedPath,
        hub.error
      );
    }
    const derivedPath = hub.derivedPath !== null
      ? hub.derivedPath
      : (local.derivedPath !== null ? local.derivedPath : base.derivedPath);
    let adoptedPath: string | null = hub.adoptedPath;
    if (adoptedPath === null && hub.status === INBOX_STATUS_ADOPTED) {
      adoptedPath = local.adoptedPath !== null ? local.adoptedPath : base.adoptedPath;
    }
    return copyStatus(hub, hub.status, derivedPath, adoptedPath, hub.error);
  }
  const derivedPath = hub.derivedPath !== null
    ? hub.derivedPath
    : (local.derivedPath !== null ? local.derivedPath : base.derivedPath);
  const adoptedPath = hub.adoptedPath !== null
    ? hub.adoptedPath
    : (local.adoptedPath !== null ? local.adoptedPath : base.adoptedPath);
  const error = hub.error.trim() !== '' ? hub.error : base.error;
  return copyStatus(hub, hub.status, derivedPath, adoptedPath, error);
}

function ensureArtifactVisible(
  merged: InboxItemStatus,
  local: InboxItemStatus,
  base: InboxItemStatus
): InboxItemStatus {
  if (merged.status !== INBOX_STATUS_PENDING) return merged;
  const adopted = merged.adoptedPath !== null
    ? merged.adoptedPath
    : (local.adoptedPath !== null ? local.adoptedPath : base.adoptedPath);
  const derived = merged.derivedPath !== null
    ? merged.derivedPath
    : (local.derivedPath !== null ? local.derivedPath : base.derivedPath);
  if (adopted !== null || (local.artifactOnDisk && local.adoptedPath !== null)) {
    return copyStatus(merged, INBOX_STATUS_ADOPTED, derived, adopted, merged.error);
  }
  if (derived !== null || (local.artifactOnDisk && local.derivedPath !== null)) {
    return copyStatus(merged, INBOX_STATUS_CONVERTED, derived, merged.adoptedPath, merged.error);
  }
  return merged;
}

export function mergeInboxStatuses(
  local: InboxItemStatus[],
  cached: InboxItemStatus[],
  hub: InboxItemStatus[] | null
): Map<string, InboxItemStatus> {
  const localByPath = new Map<string, InboxItemStatus>();
  for (const item of local) localByPath.set(item.path, item);

  const cacheByPath = new Map<string, InboxItemStatus>();
  for (const item of cached) cacheByPath.set(item.path, item);

  let hubByPath: Map<string, InboxItemStatus> | null = null;
  if (hub !== null) {
    hubByPath = new Map<string, InboxItemStatus>();
    for (const item of hub) hubByPath.set(item.path, item);
  }

  const out = new Map<string, InboxItemStatus>();
  localByPath.forEach((localItem: InboxItemStatus, path: string): void => {
    const cachedItem = cacheByPath.get(path);
    const base = (cachedItem !== undefined && cachedItem.updatedAt > localItem.updatedAt)
      ? cachedItem : localItem;
    let merged = base;
    if (hubByPath !== null) {
      const hubItem = hubByPath.get(path);
      if (hubItem !== undefined) {
        merged = preferHub(hubItem, localItem, base);
      }
    }
    out.set(path, ensureArtifactVisible(merged, localItem, base));
  });
  return out;
}
