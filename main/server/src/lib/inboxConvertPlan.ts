import path from 'node:path';

/**
 * 收集箱提炼路径分流（纯函数，便于测试与跨模块共用）：
 *
 * 大文件（Office/PDF/长文本）不再让内置 Agent 把整份原件读进不断增长的对话上下文——
 * 那样一份 30 万字的 Excel 会变成十几步 × 十余万 token 的 prompt 总和，首轮缓存命中率
 * 天然很低。改回 dsh 时代的做法：先用服务端分块转换（convertInboxItem，当前内置 Agent
 * 模型）生成 Markdown 产物，再让 Agent 读取产物、汇报与追问。小文件继续由 Agent 直读直写，
 * 保持轻量。
 */

/** 超过该字节数的可转换原件走服务端分块转换（与 inbox_read 默认单次 28k 字符的量级相当） */
export const LARGE_INBOX_CONVERT_BYTES = 64 * 1024;

/** 服务端 convertInboxItem 支持的文档扩展名（与 pipeline/inboxConvert.ts 的 OFFICE/PDF/TEXT 集合一致） */
const CHUNKABLE_INBOX_EXTS = new Set([
  'docx', 'xlsx', 'pptx', 'pdf',
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'log', 'yaml', 'yml', 'xml', 'html', 'htm', 'ini', 'conf',
]);

export function inboxExtOf(relPath: string): string {
  return path.posix.extname(String(relPath || '')).slice(1).toLowerCase();
}

/** 该原件是否适合走服务端分块转换（只看格式，不看大小） */
export function isChunkableInboxFile(relPath: string): boolean {
  return CHUNKABLE_INBOX_EXTS.has(inboxExtOf(relPath));
}

/**
 * 是否走「大文件先分块转换」路径：
 *  - 只有 convertInboxItem 支持的文档格式；
 *  - 文件大小达到阈值（sizeBytes 缺失/非法时按小文件处理，退回 Agent 直读）。
 */
export function shouldUseChunkedInboxConvert(relPath: string, sizeBytes?: number | null): boolean {
  if (!isChunkableInboxFile(relPath)) return false;
  const size = Number(sizeBytes);
  return Number.isFinite(size) && size >= LARGE_INBOX_CONVERT_BYTES;
}
