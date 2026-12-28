import path from 'node:path';

/**
 * 「收集箱」的路径约定与分类——全库唯一来源。
 *
 * 收集箱是拖入文件的暂存区：内容**不属于知识库**，在用户确认「入库」之前
 * 不建 pages 行、不写 FTS、不参与检索、不可被 Agent 引用，也不在文件树里出现。
 * 入库（搬到 原始资料/）之后才成为正式来源。
 *
 * 判定必须只从这里取：目录常量、扫描（vault）、同步分类（routes/sync、sync/client）、
 * 检索权重（retrieval/hybrid）、通用文件接口（routes/files）都引用本模块，
 * 避免把 '收集箱' 字面量散落到各处——漏一处就是隔离被破。
 */

/** 收集箱根目录（brain 下的 vault 相对路径） */
export const INBOX_DIR = '收集箱';

/** 语义转换产物目录（与原件同区，因此同样不参与检索） */
export const INBOX_DERIVED_DIR = `${INBOX_DIR}/转换结果`;

/**
 * 内置 Agent 对话附件目录（隐藏目录，落在收集箱内但**不是收集箱条目**）。
 *
 * 用户粘贴 / 拖入 / 上传到聊天输入区的图片与文件，只是「让 Agent 读一眼」的临时输入：
 *  - 收集箱列表、计数、挑选弹层都按「跳过点开头的目录」把它排除在外；
 *  - 同步扫描同样跳过隐藏项，因此不会作为收集箱内容同步到其它端；
 *  - 仍位于 收集箱/ 下，是为了复用收集箱的读取链路（`engram inbox read` 能取原件、
 *    图片落文件），但提示词按「对话附件」单独说明，不允许当作收集箱待整理条目处理。
 * 生命周期由 lib/chatAttachments 管：删会话时清理，服务启动时清理超期孤儿。
 */
export const CHAT_ATTACHMENT_DIR = `${INBOX_DIR}/.对话附件`;

/** 统一成正斜杠、去掉首尾斜杠并折叠 `.` / `..` 段的 vault 相对路径 */
export function normalizeBrainRel(rel: string | null | undefined): string {
  const raw = String(rel ?? '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
  if (!raw) return '';
  const normalized = path.posix.normalize(raw).replace(/^\/+/, '').replace(/\/+$/, '');
  return normalized === '.' ? '' : normalized;
}

/** 是否位于收集箱内（含收集箱目录自身） */
export function isInboxPath(rel: string | null | undefined): boolean {
  const normalized = normalizeBrainRel(rel);
  return normalized === INBOX_DIR || normalized.startsWith(`${INBOX_DIR}/`);
}

/** 是否是内置 Agent 的对话附件（收集箱下的隐藏目录；不是收集箱条目） */
export function isChatAttachmentPath(rel: string | null | undefined): boolean {
  const normalized = normalizeBrainRel(rel);
  return normalized === CHAT_ATTACHMENT_DIR || normalized.startsWith(`${CHAT_ATTACHMENT_DIR}/`);
}

/** vault 根目录（DATA_DIR/brain）自身的目录名。vault 顶层再出现同名目录只可能是整库被复制/错误恢复。 */
export const VAULT_DIR_NAME = 'brain';

/**
 * 是否是「vault 里又套了一层 vault」的异常路径（顶层目录叫 brain）。
 *
 * 这类路径只可能来自数据卷被整库复制（例如把整库备份解压到 brain/ 而不是数据根目录），
 * 或被旧版本当成新页面收录后随同步传播出来。扫描、同步、备份三处都必须跳过：
 * 一旦放行，副本会被当成新内容互相推送，每同步一轮就再套一层，直到列表里同一篇出现 2–3 次。
 */
export function isNestedVaultPath(rel: string | null | undefined): boolean {
  const normalized = normalizeBrainRel(rel);
  if (!normalized) return false;
  return normalized.split('/')[0].toLowerCase() === VAULT_DIR_NAME;
}

/** 同步/原子写/下载残留的临时文件后缀（一律不进目录树、收集箱与多端同步） */
const TRANSIENT_FILE_SUFFIXES = ['.sync.tmp', '.tmp', '.part', '.crdownload', '.swp'];

/**
 * 是否是隐藏路径或同步/原子写临时文件。
 *
 * 同步流式写盘中途进程异常退出会留下 `*.sync.tmp`；若扫描、收集箱与同步清单只跳过点开头
 * 项而不拦截临时后缀，半截临时文件会被中枢收录并广播给全部成员，在收集箱里显示为「未提炼」。
 */
export function isTransientBrainPath(rel: string | null | undefined): boolean {
  const normalized = normalizeBrainRel(rel);
  if (!normalized) return false;
  const segments = normalized.split('/');
  for (const segment of segments) {
    if (segment.startsWith('.')) return true;
  }
  const lower = segments[segments.length - 1].toLowerCase();
  return TRANSIENT_FILE_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

/**
 * 生成同目录的点前缀原子临时路径：即便旧版客户端或外部工具扫描目录，也会按隐藏文件跳过，
 * 防止半截文件被收录或跨端扩散。
 */
export function atomicTempPath(absPath: string, suffix: string): string {
  return path.join(path.dirname(absPath), `.${path.basename(absPath)}.${suffix}`);
}

/** 是否收集箱里的转换产物 */
export function isInboxDerivedPath(rel: string | null | undefined): boolean {
  const normalized = normalizeBrainRel(rel);
  return normalized === INBOX_DERIVED_DIR || normalized.startsWith(`${INBOX_DERIVED_DIR}/`);
}

/**
 * 同步层的条目分类。
 *
 * brain 下的 `.md` 默认按页面同步（对端会写 pages 行并做三方合并），
 * 但收集箱里的 `.md`（原件或转换产物）**必须**按普通文件同步，
 * 否则箱内内容会在各端被登记成知识库页面并被检索到。
 */
export function classifyBrainEntry(rel: string | null | undefined): 'page' | 'file' {
  const normalized = normalizeBrainRel(rel);
  if (isInboxPath(normalized)) return 'file';
  return normalized.toLowerCase().endsWith('.md') ? 'page' : 'file';
}

/** 去掉扩展名的文件名（收集箱条目的展示名/产物名共用） */
export function stemOf(rel: string): string {
  const normalized = normalizeBrainRel(rel);
  const base = normalized.split('/').pop() || normalized;
  return base.replace(/\.[^.]+$/, '') || base;
}

/**
 * 原件路径 → 语义转换产物路径。
 *
 * 产物一律平铺在 INBOX_DERIVED_DIR 下（子目录只用于组织原件，不跟着产物走），
 * 因此同名原件需要由调用方做去重（`uniqueDerivedPath`）。
 */
export function inboxDerivedPath(rel: string, suffix = ''): string {
  return `${INBOX_DERIVED_DIR}/${stemOf(rel)}${suffix}.md`;
}

/** 产物路径存在时追加序号：`名.md` → `名 (2).md`，最多尝试 99 次 */
export function uniqueDerivedPath(rel: string, exists: (candidate: string) => boolean): string {
  for (let i = 1; i <= 99; i += 1) {
    const candidate = inboxDerivedPath(rel, i === 1 ? '' : ` (${i})`);
    if (!exists(candidate)) return candidate;
  }
  return inboxDerivedPath(rel, ` (${Date.now()})`);
}

/**
 * 通用文件接口的拒绝文案；返回 null 表示放行。
 * 收集箱条目只走 `routes/inbox.ts` 的专用接口：不支持内置浏览（预览/取内容），
 * 也不允许经通用上传接口写入。
 */
export function inboxAccessError(rel: string | null | undefined, action = '访问'): string | null {
  return isInboxPath(rel) ? `收集箱内容不支持${action}，请使用收集箱接口` : null;
}
