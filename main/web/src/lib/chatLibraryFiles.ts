import type { ChatLibraryFile } from '../stores/chat';

/**
 * 内置 Agent 的「知识库文件引用」：路径规整、合并去重、默认话术与消息 metadata 解析。
 *
 * 与收集箱附件（chatInboxFiles）是两条通道：
 *  - 收集箱附件 / 对话附件是「还没入库的输入」，服务端按收集箱口径处理；
 *  - 知识库文件是用户从库里挑的正式内容（Wiki 页面 / 原始资料文件），整份交给 Agent
 *    读，必要时按既有证据与写入规则修改。两者可以同时挂在这一条消息上。
 *
 * 这里只放纯逻辑：选择器负责列数据，ChatDrawer 负责渲染与发请求。
 */

/** 一条消息最多引用多少份知识库文件（与服务端 normalizeLibraryFiles 的上限一致） */
export const MAX_CHAT_LIBRARY_FILES = 20;

/** 统一成正斜杠、去掉首尾斜杠的 vault 相对路径 */
function normalizePath(path: unknown): string {
  return String(path ?? '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
}

/** 是否知识库文件：只认 Wiki/ 页面与 原始资料/ 下的文件（收集箱/AIWorks 不在此列） */
export function isLibraryFilePath(path: string): boolean {
  const rel = normalizePath(path);
  return (rel.startsWith('Wiki/') && rel.length > 5)
    || (rel.startsWith('原始资料/') && rel.length > 5);
}

/**
 * 引用类型：Wiki 页面按 pages 读/写；原始资料按 files 读（Markdown 仅允许位置插入）。
 * 服务端会按同一路径口径重新判定，前端这份只用于 chip 图标与提示。
 */
export function libraryFileKind(path: string): 'page' | 'file' {
  return normalizePath(path).startsWith('Wiki/') ? 'page' : 'file';
}

/** 展示名：路径末段（去掉 .md 扩展名，页面标题通常由服务端口径给出） */
export function chatLibraryFileName(path: string): string {
  const segments = normalizePath(path).split('/').filter(Boolean);
  const base = segments[segments.length - 1] || String(path || '') || '未命名文件';
  return base.replace(/\.(md|markdown)$/i, '') || base;
}

/** 由路径造一条引用；路径不合法（非 Wiki/原始资料）返回 null */
export function chatLibraryFileFromPath(path: string, name?: string, pageId?: string): ChatLibraryFile | null {
  const rel = normalizePath(path);
  if (!isLibraryFilePath(rel)) return null;
  const label = String(name ?? '').trim() || chatLibraryFileName(rel);
  return {
    path: rel,
    name: label,
    kind: libraryFileKind(rel),
    ...(pageId ? { pageId: String(pageId) } : {}),
  };
}

/** 合并：按 path 去重、保持先来后到，总数封顶 20 */
export function mergeChatLibraryFiles(
  current: ChatLibraryFile[] | null | undefined,
  incoming: ChatLibraryFile[] | null | undefined
): ChatLibraryFile[] {
  const result: ChatLibraryFile[] = [];
  const seen = new Set<string>();
  for (const file of [...(current || []), ...(incoming || [])]) {
    if (!file || !isLibraryFilePath(file.path) || seen.has(file.path)) continue;
    seen.add(file.path);
    result.push({
      path: normalizePath(file.path),
      name: String(file.name || '').trim() || chatLibraryFileName(file.path),
      kind: libraryFileKind(file.path),
      ...(file.pageId ? { pageId: String(file.pageId) } : {}),
    });
    if (result.length >= MAX_CHAT_LIBRARY_FILES) break;
  }
  return result;
}

/** 移除一条引用（按 path） */
export function removeChatLibraryFile(current: ChatLibraryFile[], path: string): ChatLibraryFile[] {
  return current.filter((file) => file.path !== path);
}

/**
 * 从消息 metadata 还原引用（快照重放 / 多端同步 / 排队转正后仍要能画出当时引了什么）。
 * metadata 是历史数据，坏形状直接当没有，不抛错。
 */
export function chatLibraryFilesFromMetadata(metadata: unknown): ChatLibraryFile[] {
  if (!metadata || typeof metadata !== 'object') return [];
  const raw = (metadata as { libraryFiles?: unknown }).libraryFiles;
  if (!Array.isArray(raw)) return [];
  const files: ChatLibraryFile[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rel = normalizePath((item as { path?: unknown }).path);
    if (!isLibraryFilePath(rel)) continue;
    const name = typeof (item as { name?: unknown }).name === 'string'
      ? (item as { name: string }).name.trim()
      : '';
    files.push({
      path: rel,
      name: name || chatLibraryFileName(rel),
      kind: libraryFileKind(rel),
    });
    if (files.length >= MAX_CHAT_LIBRARY_FILES) break;
  }
  return files;
}

/**
 * 真正发出去的文字：用户写了就用自己的；只挑文件没写字时补一句默认任务话术，
 * 否则 Agent 只会看到一串路径、不知道该干什么。文件名单不重复写进正文——
 * 输入区与消息里的引用 chip 已经列了。
 */
export function composeChatLibraryMessage(draft: string, files: ChatLibraryFile[]): string {
  const text = String(draft ?? '').trim();
  if (text) return text;
  if (!files.length) return '';
  return `我引用了知识库里的 ${files.length} 份文件。请先通读，并简要说明每份文件讲了什么；等我进一步安排。`;
}
