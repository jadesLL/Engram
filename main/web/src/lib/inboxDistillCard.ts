import type { ChatMessage, ChatRun } from '../stores/chat';
import type { InboxItem } from '../stores/inbox';

/**
 * 内置 Agent 特殊卡片：收集箱提炼的请求卡与结果卡（纯函数层，便于单测）。
 *
 * 请求侧：用户消息 metadata.inboxDistillPath（由服务端写入，随消息落库与同步）→ 渲染成任务卡。
 * 结果侧：助手消息 metadata.card.type === 'inbox-distill-result' → 渲染成结果卡；
 *   一键入库走 /api/inbox/adopt（入库的是提炼产物，不是对话沉淀）。
 */

export const INBOX_DISTILL_RESULT_CARD = 'inbox-distill-result';

export interface InboxDistillRequestInfo {
  path: string;
  name: string;
}

export interface InboxDistillResultCard {
  type: typeof INBOX_DISTILL_RESULT_CARD;
  sourcePath: string;
  sourceName: string;
  derivedPath: string;
  title: string;
  chars: number;
  excerpt: string;
}

export type InboxSourceKind = 'text' | 'image' | 'pdf' | 'video' | 'audio' | 'link' | 'unsupported';

/** GET /api/inbox/source 的回执：原文预览按 kind 渲染文本 / 图片 / PDF / 音视频 / 视频链接 / 不支持 */
export interface InboxSourcePreview {
  path: string;
  name: string;
  ext: string;
  category?: string;
  capability?: string;
  size?: number;
  kind: InboxSourceKind;
  text?: string;
  chars?: number;
  truncated?: boolean;
  mime?: string;
  url?: string;
  link?: string;
  title?: string;
  note?: string;
  downloadUrl?: string;
}

function basename(rel: string): string {
  const parts = String(rel || '').replace(/\\/g, '/').split('/');
  return parts[parts.length - 1] || String(rel || '');
}

/** 用户消息是不是收集箱提炼任务：是 → 返回原件路径与展示名 */
export function inboxDistillRequestOf(message: ChatMessage): InboxDistillRequestInfo | null {
  if (message.role !== 'user') return null;
  const meta = (message.metadata || {}) as Record<string, unknown>;
  const raw = typeof meta.inboxDistillPath === 'string' ? meta.inboxDistillPath.trim() : '';
  if (!raw) return null;
  const files = Array.isArray(meta.inboxFiles)
    ? (meta.inboxFiles as Array<{ path?: unknown; name?: unknown }>)
    : [];
  const found = files.find((file) => file && file.path === raw);
  const name = typeof found?.name === 'string' && found.name.trim() ? found.name : basename(raw);
  return { path: raw, name };
}

/** 助手消息是不是收集箱提炼结果卡：是 → 返回规整后的卡片数据；坏数据一律当普通消息 */
export function inboxDistillResultOf(message: ChatMessage): InboxDistillResultCard | null {
  if (message.role !== 'assistant') return null;
  const card = (message.metadata as any)?.card;
  if (!card || typeof card !== 'object') return null;
  if (card.type !== INBOX_DISTILL_RESULT_CARD) return null;
  const sourcePath = typeof card.sourcePath === 'string' ? card.sourcePath.trim() : '';
  const derivedPath = typeof card.derivedPath === 'string' ? card.derivedPath.trim() : '';
  if (!sourcePath || !derivedPath) return null;
  const title = typeof card.title === 'string' && card.title.trim()
    ? card.title.trim()
    : basename(derivedPath).replace(/\.md$/i, '');
  const sourceName = typeof card.sourceName === 'string' && card.sourceName.trim()
    ? card.sourceName.trim()
    : basename(sourcePath);
  const chars = Number.isFinite(Number(card.chars)) ? Math.max(0, Math.round(Number(card.chars))) : 0;
  return {
    type: INBOX_DISTILL_RESULT_CARD,
    sourcePath,
    sourceName,
    derivedPath,
    title,
    chars,
    excerpt: typeof card.excerpt === 'string' ? card.excerpt : '',
  };
}

/** 文件类型徽标与图标（请求卡、结果卡、预览弹窗共用） */
export function inboxFileKind(name: string, capability?: string): { label: string; icon: string } {
  const ext = (String(name || '').split('.').pop() || '').toLowerCase();
  const map: Record<string, [string, string]> = {
    doc: ['DOC', 'word'], docx: ['DOCX', 'word'], odt: ['DOC', 'word'], rtf: ['RTF', 'word'],
    xls: ['XLS', 'excel'], xlsx: ['XLSX', 'excel'], csv: ['CSV', 'excel'], ods: ['ODS', 'excel'],
    ppt: ['PPT', 'ppt'], pptx: ['PPTX', 'ppt'], odp: ['ODP', 'ppt'],
    pdf: ['PDF', 'pdf'],
    png: ['PNG', 'image'], jpg: ['JPG', 'image'], jpeg: ['JPEG', 'image'], gif: ['GIF', 'image'],
    webp: ['WEBP', 'image'], svg: ['SVG', 'image'], bmp: ['BMP', 'image'], heic: ['HEIC', 'image'],
    avif: ['AVIF', 'image'], tif: ['TIF', 'image'], tiff: ['TIFF', 'image'],
    md: ['MD', 'markdown'], markdown: ['MD', 'markdown'], txt: ['TXT', 'file'], json: ['JSON', 'file'],
    log: ['LOG', 'file'], yaml: ['YAML', 'file'], yml: ['YAML', 'file'], xml: ['XML', 'file'],
    html: ['HTML', 'globe'], htm: ['HTML', 'globe'],
    mp3: ['MP3', 'file'], wav: ['WAV', 'file'], m4a: ['M4A', 'file'], aac: ['AAC', 'file'],
    flac: ['FLAC', 'file'], ogg: ['OGG', 'file'], amr: ['AMR', 'file'],
    mp4: ['MP4', 'play'], mov: ['MOV', 'play'], mkv: ['MKV', 'play'], avi: ['AVI', 'play'],
    webm: ['WEBM', 'play'], flv: ['FLV', 'play'], wmv: ['WMV', 'play'],
    zip: ['ZIP', 'file'], rar: ['RAR', 'file'], '7z': ['7Z', 'file'], tar: ['TAR', 'file'], gz: ['GZ', 'file'],
  };
  if (capability === 'video' && ext === 'md') return { label: '视频', icon: 'play' };
  if (map[ext]) return { label: map[ext][0], icon: map[ext][1] };
  if (capability === 'agent-only') return { label: '图片', icon: 'image' };
  if (capability === 'video') return { label: '视频', icon: 'play' };
  return { label: ext ? ext.toUpperCase().slice(0, 5) : '文件', icon: 'file' };
}

/** 卡片上的字数口径：1,234 字 / 1.2 万字 */
export function formatInboxChars(chars: number): string {
  const n = Number.isFinite(chars) ? Math.max(0, Math.round(chars)) : 0;
  if (n < 10000) return `${n.toLocaleString('zh-CN')} 字`;
  return `${(n / 10000).toFixed(n >= 100000 ? 0 : 1).replace(/\.0$/, '')} 万字`;
}

export function formatInboxSize(size: number | undefined): string {
  const n = Number.isFinite(Number(size)) ? Math.max(0, Number(size)) : 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export type InboxCardTone = 'busy' | 'ok' | 'warn' | 'error' | 'idle';

export interface InboxRequestStatus {
  tone: InboxCardTone;
  label: string;
  live: boolean;
  detail: string;
}

/**
 * 请求卡状态：优先看这一轮 run 的实时状态；历史会话没有 run 记录时回退到收集箱条目状态。
 * 两处状态都不靠猜：产物存在与否看 derivedPath / converted / adopted。
 */
export function inboxDistillRequestStatus(
  run: Pick<ChatRun, 'status' | 'error'> | null | undefined,
  item: Pick<InboxItem, 'status' | 'derivedPath' | 'adoptedPath' | 'error'> | null | undefined,
  capability?: string,
): InboxRequestStatus {
  const hasProduct = Boolean(item?.derivedPath || item?.status === 'converted' || item?.status === 'adopted');
  if (run) {
    if (run.status === 'queued') return { tone: 'idle', label: '排队中', live: false, detail: '' };
    if (run.status === 'running') {
      return {
        tone: 'busy',
        label: capability === 'video' ? '正在提炼视频…' : '正在提炼…',
        live: true,
        detail: '',
      };
    }
    if (run.status === 'completed') {
      if (item?.status === 'adopted') {
        return { tone: 'ok', label: '已入库', live: false, detail: item.adoptedPath || '' };
      }
      if (hasProduct) return { tone: 'ok', label: '提炼完成', live: false, detail: '' };
      return { tone: 'warn', label: '已结束，未生成产物', live: false, detail: '' };
    }
    if (run.status === 'failed') {
      return { tone: 'error', label: '提炼失败', live: false, detail: run.error || item?.error || '' };
    }
    return { tone: 'idle', label: '已停止', live: false, detail: '' };
  }
  if (item) {
    if (item.status === 'converting') {
      return {
        tone: 'busy',
        label: capability === 'video' ? '正在提炼视频…' : '正在提炼…',
        live: false,
        detail: '',
      };
    }
    if (item.status === 'adopted') return { tone: 'ok', label: '已入库', live: false, detail: item.adoptedPath || '' };
    if (item.status === 'converted') return { tone: 'ok', label: '提炼完成', live: false, detail: '' };
    if (item.status === 'failed') return { tone: 'error', label: '提炼失败', live: false, detail: item.error || '' };
    return { tone: 'idle', label: '等待提炼', live: false, detail: '' };
  }
  return { tone: 'idle', label: '已发送', live: false, detail: '' };
}

/** 结果卡跳转知识库副本的路由：优先页面 id，其次按原始资料路径打开 */
export function adoptedPageLink(pageId: string | undefined, adoptedPath: string | undefined): string {
  if (pageId && pageId.trim()) return `/page/${encodeURIComponent(pageId.trim())}`;
  if (adoptedPath && adoptedPath.trim()) return `/page?file=${encodeURIComponent(adoptedPath.trim())}`;
  return '';
}

/** 从提炼产物 Markdown 中剥掉 frontmatter，并取出 frontmatter 标题（预览弹窗用） */
export function splitDerivedPreview(markdown: string): { title: string; body: string } {
  const raw = String(markdown || '');
  const match = /^(---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$))/.exec(raw);
  if (!match) return { title: '', body: raw.trim() };
  const head = match[1];
  const body = raw.slice(head.length).trim();
  const titleMatch = /^标题:\s*(.+)$/m.exec(head);
  const title = titleMatch ? titleMatch[1].trim().replace(/^['"]|['"]$/g, '') : '';
  return { title, body };
}
