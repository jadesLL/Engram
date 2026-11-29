import fs from 'node:fs';
import { INBOX_DIR, INBOX_DERIVED_DIR, stemOf } from './brainPaths.js';
import { RAW_DOC_DIR } from './rawSections.js';
import { safeJoin } from './vault.js';

/**
 * 收集箱转换产物的清单，以及「这份产物入库了没有」的判定。
 *
 * 产物以 frontmatter 的「来源」绑定原件；文件名可随语义标题变化。
 * 入库是「复制产物进 原始资料/文档/」，副本 frontmatter 里逐字节保留着 `来源: 收集箱/…`，
 * 所以按「产物同名候选页 + 来源一致」就能确定是否已入库，不必另存状态表，
 * 多端同步落地后刷新即可看到一致状态。
 */

export interface InboxProduct {
  /** 收集箱/转换结果/xxx.md */
  path: string;
  /** 入库后的知识库副本路径（原始资料/文档/…）；null 表示还没入库 */
  adoptedPath: string | null;
}

function readSource(abs: string): string | null {
  try {
    return parseSource(fs.readFileSync(abs, 'utf8'));
  } catch {
    return null;
  }
}

/** 从正文头部解析 frontmatter 的「来源」（与整份读取同一口径） */
function parseSource(content: string): string | null {
  const text = content.replace(/^\uFEFF/, '');
  if (!text.startsWith('---\n')) return null;
  const end = text.indexOf('\n---', 4);
  if (end < 0) return null;
  return text.slice(4, end).match(/^来源: (.+)$/m)?.[1]?.trim() || null;
}

/** 只读文件头部（frontmatter 一定在最前面；入库副本正文可能很长，来源索引不必整份读） */
function readSourceHead(abs: string): string | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(abs, 'r');
    const buffer = Buffer.alloc(4 * 1024);
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
    return bytes > 0 ? parseSource(buffer.subarray(0, bytes).toString('utf8')) : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* 关闭失败不影响结果 */ }
    }
  }
}

/** 读产物 frontmatter 的某个字段（只读顶层单行键；值去掉两侧引号） */
function readFrontmatterField(abs: string, key: string): string | null {
  try {
    const content = fs.readFileSync(abs, 'utf8');
    if (!content.startsWith('---\n')) return null;
    const end = content.indexOf('\n---', 4);
    if (end < 0) return null;
    const prefix = key + ':';
    for (const line of content.slice(4, end).split(/\r?\n/)) {
      if (!line.startsWith(prefix)) continue;
      return line.slice(prefix.length).trim().replace(/^['"]|['"]$/g, '') || null;
    }
    return null;
  } catch {
    return null;
  }
}

function normalizeVideoLink(value: string): string {
  return String(value || '').trim().replace(/^['"]|['"]$/g, '').replace(/\/+$/, '');
}

/**
 * 同一条视频链接的全部转换产物（收集箱/转换结果 内）。
 *
 * 为什么不能只按「来源」匹配：视频占位稿会因重新粘贴/改名产生新文件名（如
 * 抖音视频.md → 抖音视频-20261128T150136.md），来源不同但视频链接相同；
 * 旧产物会一直留在收集箱里，用户点开看到的还是上一代纪要。
 */
export function derivedPathsForVideoLink(link: string): string[] {
  const normalized = normalizeVideoLink(link);
  if (!normalized) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(safeJoin(INBOX_DERIVED_DIR), { withFileTypes: true });
  } catch {
    return [];
  }
  const paths: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith('.') || !entry.name.toLowerCase().endsWith('.md')) continue;
    const rel = `${INBOX_DERIVED_DIR}/${entry.name}`;
    if (normalizeVideoLink(readFrontmatterField(safeJoin(rel), '视频链接') || '') === normalized) {
      paths.push(rel);
    }
  }
  return paths;
}

/**
 * 产物 → 已入库副本。
 *
 * 入库文件固定落在 原始资料/文档/<产物同名>.md（同名加序号），所以只按「同名 + 序号」
 * 找候选，再核对 frontmatter 来源是否就是这份原件——不同原件同名、或同名是用户自己的
 * 资料，都不会被误判。副本被删掉就退回「已转换」。
 *
 * 目录只读一次名字；真正读文件的只有撞名的少数几个候选，不扫整棵原始资料。
 */
function adoptedCopies(): Map<string, string[]> {
  const byStem = new Map<string, string[]>();
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(safeJoin(RAW_DOC_DIR), { withFileTypes: true });
  } catch {
    return byStem;
  }
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith('.') || !entry.name.toLowerCase().endsWith('.md')) continue;
    // 「周报.md」与「周报 (2).md」都归到 stem「周报」下
    const stem = entry.name.slice(0, -3).replace(/ \(\d+\)$/, '');
    const list = byStem.get(stem) || [];
    list.push(`${RAW_DOC_DIR}/${entry.name}`);
    byStem.set(stem, list);
  }
  return byStem;
}

function adoptedPathFor(derivedRel: string, source: string, copies: Map<string, string[]>): string | null {
  // 同一原件被重复入库会留下多份副本：按文件名排序让序号最小的（第一次那份）优先，结果稳定
  const candidates = [...(copies.get(stemOf(derivedRel)) || [])].sort();
  for (const candidate of candidates) {
    try {
      if (readSource(safeJoin(candidate)) === source) return candidate;
    } catch { /* 读不到就当没入库，下次刷新再看 */ }
  }
  return null;
}

/** 原始资料/文档 的目录签名：新增/删除/改名后变化，来源索引据此重建 */
function rawDocSignature(): string {
  try {
    const abs = safeJoin(RAW_DOC_DIR);
    const stat = fs.statSync(abs);
    return `${stat.mtimeMs}:${fs.readdirSync(abs).length}`;
  } catch {
    return '';
  }
}

let rawDocSourceIndex: { signature: string; bySource: Map<string, string> } | null = null;

/**
 * 入库副本的来源索引：`来源: 收集箱/…` → 副本路径（同名多份按文件名排序取第一份）。
 *
 * 为什么不能只按「产物同名」找副本：重新转换会换语义标题并替换旧产物（旧产物被删），
 * 视频重新提炼也会按链接清掉上一代产物——此时副本文件名对应的产物已经没了，
 * 只按同名匹配就会把已入库条目判回「已转换」，用户看到的就是「入库又退回去」。
 * 入库副本的 frontmatter 始终带着原件的 `来源`，按它反查才是稳定口径。
 *
 * 开销：原始资料/文档 只 readdir 一次并读各文件头部；按目录签名缓存，
 * 正常列表请求不会反复扫几百份正文。目录新增/删除/改名（入库、同步落地、删除）都会重建。
 */
function adoptedPathBySource(): Map<string, string> {
  const signature = rawDocSignature();
  if (rawDocSourceIndex?.signature === signature) return rawDocSourceIndex.bySource;
  const bySource = new Map<string, string>();
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(safeJoin(RAW_DOC_DIR), { withFileTypes: true });
  } catch {
    entries = [];
  }
  // readdir 顺序不保证稳定：按文件名排序，确保同名副本的取用规则与 adoptedPathFor 一致
  const names = entries
    .filter((entry) => entry.isFile() && !entry.name.startsWith('.') && entry.name.toLowerCase().endsWith('.md'))
    .map((entry) => entry.name)
    .sort();
  for (const name of names) {
    const rel = `${RAW_DOC_DIR}/${name}`;
    const source = readSourceHead(safeJoin(rel));
    if (!source || !source.startsWith(`${INBOX_DIR}/`)) continue;
    if (!bySource.has(source)) bySource.set(source, rel);
  }
  rawDocSourceIndex = { signature, bySource };
  return bySource;
}

/**
 * 这份收集箱原件在知识库里是否已有入库副本（只按副本 frontmatter 的来源判定）。
 * 与产物当前叫什么名字无关：重新转换换了标题、旧产物被替换后仍然认已入库。
 */
export function adoptedPathForSource(source: string): string | null {
  if (!source.startsWith(`${INBOX_DIR}/`)) return null;
  return adoptedPathBySource().get(source) || null;
}

/** 收集箱里所有转换产物，按来源原件分组（组内最新的在前） */
export function inboxProductsBySource(): Map<string, InboxProduct[]> {
  const result = new Map<string, InboxProduct[]>();
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(safeJoin(INBOX_DERIVED_DIR), { withFileTypes: true });
  } catch {
    return result;
  }
  const copies = adoptedCopies();
  const products: { source: string; product: InboxProduct; mtime: number }[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith('.') || !entry.name.toLowerCase().endsWith('.md')) continue;
    const rel = `${INBOX_DERIVED_DIR}/${entry.name}`;
    try {
      const abs = safeJoin(rel);
      const source = readSource(abs);
      if (!source) continue;
      products.push({
        source,
        product: { path: rel, adoptedPath: adoptedPathFor(rel, source, copies) },
        mtime: fs.statSync(abs).mtimeMs,
      });
    } catch { /* 损坏或正在同步的产物暂不关联到原件 */ }
  }
  products.sort((a, b) => b.mtime - a.mtime);
  for (const { source, product } of products) {
    const list = result.get(source) || [];
    list.push(product);
    result.set(source, list);
  }
  return result;
}

/** 来源 → 产物路径列表（组内最新的在前） */
export function derivedPathsBySource(): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const [source, products] of inboxProductsBySource()) {
    result.set(source, products.map((product) => product.path));
  }
  return result;
}

export function derivedPathForSource(relPath: string): string | null {
  return derivedPathsBySource().get(relPath)?.[0] || null;
}
