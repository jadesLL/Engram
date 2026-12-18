import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { safeJoin, syncPageFile, pagePathTaken, movePage, notifySyncChange } from '../lib/vault.js';
import { emit } from '../lib/events.js';
import { noteAppWrite } from '../lib/appWrites.js';
import {
  completeText,
  ModelOutputTruncatedError,
  type ChatMessage,
} from '../lib/modelClient.js';
import type { AgentConfig } from '../assistant/config.js';
import { videoConfigHint, videoConfigReady } from '../lib/videoConfig.js';
import { findSkill } from '../content/skills/index.js';
import { officeToText } from './office.js';
import { enqueuePagePipeline } from '../jobQueue.js';
import { appendWikiLog } from './indexFile.js';
import {
  INBOX_DERIVED_DIR,
  isInboxPath,
  stemOf,
} from '../lib/brainPaths.js';
import { derivedPathsBySource, derivedPathForSource } from '../lib/inboxDerived.js';
import { RAW_DOC_DIR } from '../lib/rawSections.js';
import { stripLeadingHeading, splitFrontmatter } from '../lib/rawBody.js';
import { decodeHtmlBytes, extractHtmlArticle, htmlArticleToPrompt } from '../lib/htmlArticle.js';
import { localizeInboxMarkdown } from '../lib/inboxImages.js';

/**
 * 收集箱 → Markdown 的语义转换（服务端通道）。
 *
 * 与 Agent 通道（CLI `engram inbox write`）共用同一份规范：
 * `content/skills/inboxSemanticToMd.ts` 的正文就是这里的 system prompt。
 * 两条通道产出必须落在同一位置、同一套结构，用户看不出差别。
 *
 * 产物写在 `收集箱/转换结果/`：仍然属于收集箱，所以不建 pages 行、不写 FTS、检索不到；
 * 用户点「入库」把它复制进 `原始资料/文档/` 之后才成为可引用的知识。
 */

/** 转换口径版本：写进 frontmatter，便于以后区分产物是哪一版规范生成的 */
export const INBOX_CONVERT_VERSION = 'semantic-v3';

/** 单次送模型的正文上限；超过就按结构化边界分块（见 chunkText） */
const CHUNK_CHARS = 24_000;
/** 最多分几块（再多就明说只转前几块，不静默截断） */
const MAX_CHUNKS = 12;
/**
 * 每块最多产出多少 token。
 *
 * 不能按「正文只有十几个 token」来估：内置 Agent 默认路由是推理型模型（deepseek-flash），
 * 它先把预算花在 reasoning 上。2026-10-18 实测：24k 字符的宽表 → reasoning 8193 tokens、
 * 正文 0，finish_reason=length，旧值 8192 因此稳定报「模型没有返回内容」。
 * 给到 32k 后同一段 reasoning 约 1.8 万、正文正常产出（约 83 秒）。
 */
const MAX_TOKENS = 32_768;
/** 单块输出仍被截断时，把它对半拆开重试的层数（2 层后最小约 6k 字符） */
const MAX_SPLIT_DEPTH = 2;

const OFFICE_EXTS = new Set(['docx', 'xlsx', 'pptx']);
const PDF_EXTS = new Set(['pdf']);
/** 网页原件：转换前先抽正文（整份 HTML 里脚本/样式占 95%+，直接分块只会喂给模型一堆代码） */
const HTML_EXTS = new Set(['html', 'htm']);
const TEXT_EXTS = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'log', 'yaml', 'yml', 'xml', 'html', 'htm', 'ini', 'conf',
]);
/** 服务端转不了、但 Agent 通道可以（图片识别） */
const AGENT_ONLY_EXTS = new Set([
  'png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tif', 'tiff', 'heic', 'avif', 'svg',
]);
/** 音视频原件：配置了视频理解模型后由服务端直接提炼（见 pipeline/inboxVideo.ts） */
const VIDEO_AUDIO_EXTS = new Set([
  'mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'amr',
  'mp4', 'mov', 'mkv', 'avi', 'webm', 'flv', 'wmv', 'm4v', '3gp',
]);

export class InboxConvertError extends Error {}

export type ConvertCapability = 'office' | 'pdf' | 'text' | 'video' | 'agent-only' | 'unsupported';

/** 视频链接占位稿的 frontmatter 标记（保存链接时由 routes/inbox.ts 写入） */
const VIDEO_LINK_MARKER = /^类型:\s*video-link\s*$/m;

/**
 * 这份文件是不是「视频链接占位稿」。
 *
 * 保存视频链接时不抓网页正文，而是存一份带 frontmatter 的 Markdown：
 * 提炼时再由 pipeline/inboxVideo.ts 按平台去拿内容。
 */
export function isVideoLinkPlaceholder(relPath: string): boolean {
  const ext = (relPath.split('.').pop() || '').toLowerCase();
  if (ext !== 'md' && ext !== 'markdown') return false;
  try {
    const abs = safeJoin(relPath);
    if (!fs.existsSync(abs)) return false;
    const fd = fs.openSync(abs, 'r');
    try {
      const head = Buffer.alloc(4096);
      const read = fs.readSync(fd, head, 0, head.length, 0);
      return VIDEO_LINK_MARKER.test(head.subarray(0, read).toString('utf8'));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** 这份格式服务端能不能直接转（决定界面上按钮是否可点、给什么提示） */
export function convertCapability(relPath: string): ConvertCapability {
  const ext = (relPath.split('.').pop() || '').toLowerCase();
  if (OFFICE_EXTS.has(ext)) return 'office';
  if (PDF_EXTS.has(ext)) return 'pdf';
  if (TEXT_EXTS.has(ext)) return isVideoLinkPlaceholder(relPath) ? 'video' : 'text';
  if (VIDEO_AUDIO_EXTS.has(ext)) return 'video';
  if (AGENT_ONLY_EXTS.has(ext)) return 'agent-only';
  return 'unsupported';
}

/** 不可转/需 Agent 时的可读说明（界面与任务错误都用这一份文案） */
export function capabilityHint(relPath: string, capability = convertCapability(relPath)): string {
  if (capability === 'video') {
    // 配置齐全时不打扰：只有没配好才提示去哪配（任务错误里另有同源文案）
    return videoConfigReady() ? '' : videoConfigHint();
  }
  if (capability === 'agent-only') {
    return '这份文件需要 Agent 通道（图片识别）：让内置 Agent 或外部 Agent 处理它';
  }
  if (capability === 'unsupported') {
    return '这一版还转不了这种格式：压缩包与未知二进制请先解包成具体文件再拖进来';
  }
  return '';
}

function pdfPageText(items: any[]): string {
  const parts: string[] = [];
  for (const item of items || []) {
    const text = typeof item?.str === 'string' ? item.str : '';
    if (!text) continue;
    parts.push(text);
    if (item?.hasEOL) parts.push('\n');
  }
  return parts.join('').replace(/[ \t]+\n/g, '\n').trim();
}

/** 从原件取出可供模型阅读的文字；不带任何知识库副作用（不建 files 行、不写 FTS） */
export async function extractInboxText(relPath: string): Promise<string> {
  if (!isInboxPath(relPath)) throw new InboxConvertError('只能转换收集箱内的文件');
  const abs = safeJoin(relPath);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new InboxConvertError('文件不存在');
  const ext = (relPath.split('.').pop() || '').toLowerCase();
  const capability = convertCapability(relPath);
  const buffer = fs.readFileSync(abs);

  if (capability === 'office') {
    const text = await officeToText(ext, buffer);
    if (!text?.trim()) throw new InboxConvertError('这份 Office 文件里没有可读文字（可能是纯图片版）');
    return text;
  }
  if (capability === 'pdf') {
    const task = getDocument({
      data: new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength),
      disableWorker: true,
      useSystemFonts: true,
    } as any);
    const document = await task.promise;
    const pages: string[] = [];
    for (let number = 1; number <= document.numPages; number += 1) {
      const page = await document.getPage(number);
      const content = await page.getTextContent();
      const text = pdfPageText(content.items as any[]);
      pages.push(`## 第 ${number} 页\n\n${text || '（本页没有文字层）'}`);
    }
    const joined = pages.join('\n\n').trim();
    if (!joined.replace(/## 第 \d+ 页|（本页没有文字层）/g, '').trim()) {
      throw new InboxConvertError('这份 PDF 没有文字层（扫描件）：请让 Agent 通道按图像识别');
    }
    return joined;
  }
  if (capability === 'text') {
    if (HTML_EXTS.has(ext)) {
      // 网页原件不是「正文」：按页面声明的字符集解码（GBK 老站不再乱码），先抽出正文再交给模型。
      // 微信公众号文章是最典型的一类：整份 HTML 3.5MB 里 3.4MB 是内联脚本，正文在第 530KB 之后，
      // 直接按字符分块模型只看得到 <head> 和打包代码（2026-10-31 用户反馈「提炼出来都是乱码」）。
      const article = extractHtmlArticle(decodeHtmlBytes(buffer));
      if (!article.text.trim()) {
        throw new InboxConvertError(
          '这份网页里没有可读正文（可能只有脚本/样式，或正文由 JavaScript 动态渲染）：可在浏览器里打开后另存为文件再转换'
        );
      }
      return htmlArticleToPrompt(article);
    }
    return buffer.toString('utf8').replace(/\r\n/g, '\n');
  }
  throw new InboxConvertError(capabilityHint(relPath, capability));
}

/**
 * 把正文切成不超过 `size` 的若干块。
 *
 * 优先按结构边界切：Office 提取文本（office.ts）每张表/每页都是 `## 标题` 一节，
 * 直接按字符数硬切会把表格从中间断开——模型看到的是一段没有表头的数字矩阵，
 * 既容易输出超限也容易把列对错。这里：
 *   1. 先按 `## ` 章节切分，章节尽量整节进块；
 *   2. 单节超长时按**行**切（表格行永远不会被切断），并把表头复制到续块开头；
 *   3. 没有结构的纯文本才退回按行/硬切。
 * 只在超出 `max` 块时才标记 truncated（明说只覆盖前若干段，不静默丢内容）。
 */
export function chunkText(text: string, size = CHUNK_CHARS, max = MAX_CHUNKS): { chunks: string[]; truncated: boolean } {
  if (text.length <= size) return { chunks: [text], truncated: false };
  const units = markdownSections(text).flatMap((section) => splitLongSection(section, size));
  const chunks: string[] = [];
  let current = '';
  for (const unit of units) {
    if (!unit.trim()) continue;
    if (current && current.length + 2 + unit.length > size) {
      chunks.push(current.trim());
      current = unit;
    } else {
      current = current ? `${current}\n\n${unit}` : unit;
    }
  }
  if (current.trim()) chunks.push(current.trim());
  if (chunks.length > max) return { chunks: chunks.slice(0, max), truncated: true };
  return { chunks, truncated: false };
}

/** 按 Markdown 二级标题切节；没有二级标题时整篇算一节（返回原始顺序） */
function markdownSections(text: string): string[] {
  const starts = [...text.matchAll(/^## .+$/gm)].map((match) => match.index ?? 0);
  if (!starts.length) return [text];
  const parts: string[] = [];
  const preface = text.slice(0, starts[0]).trim();
  if (preface) parts.push(preface);
  for (let index = 0; index < starts.length; index += 1) {
    const end = index + 1 < starts.length ? starts[index + 1] : text.length;
    const section = text.slice(starts[index], end).trim();
    if (section) parts.push(section);
  }
  return parts;
}

/** 找表格头：首个 `|` 行 + 紧邻的 `|---|` 分隔行（跳过前面的标题/空行） */
function findTableHeader(lines: string[]): { index: number } | null {
  for (let index = 0; index < Math.min(lines.length - 1, 6); index += 1) {
    if (!lines[index].trimStart().startsWith('|')) continue;
    const next = lines[index + 1]?.trim() ?? '';
    if (next.startsWith('|') && /-/.test(next)) return { index };
    return null;
  }
  return null;
}

/**
 * 单节超长时切成多段：按行累计，表格段每段重复「章节标题 + 表头」，
 * 这样每段都是可独立理解的完整表格，而不是半张表。
 */
function splitLongSection(section: string, size: number): string[] {
  if (section.length <= size) return [section];
  const lines = section.split('\n');
  const heading = lines[0]?.trimStart().startsWith('## ') ? lines[0].trim() : '';
  const header = findTableHeader(lines);
  // 首段自然包含标题与表头；续段用「（续）」标题 + 原表头补上下文
  const prefixEnd = header ? header.index + 2 : heading ? 1 : 0;
  const continuationPrefix = header
    ? `${heading ? `${heading}（续）\n` : ''}${lines[header.index]}\n${lines[header.index + 1]}\n`
    : heading
      ? `${heading}（续）\n`
      : '';
  const pieces: string[] = [];
  let current = lines.slice(0, prefixEnd).join('\n');
  let currentLength = current.length;
  const flush = () => {
    const text = current.trim();
    if (text) pieces.push(text);
    current = continuationPrefix;
    currentLength = current.length;
  };
  for (const line of lines.slice(prefixEnd)) {
    const cost = line.length + 1;
    if (currentLength + cost > size && current.trim()) flush();
    if (line.length > size) {
      // 没有段落结构的超长单行（例如压缩成一行的纯文本）：硬切，避免永远超限
      for (let start = 0; start < line.length; start += size) {
        const part = line.slice(start, start + size);
        if (currentLength + part.length > size && current.trim()) flush();
        current += part;
        currentLength += part.length;
      }
      continue;
    }
    current = current ? `${current}\n${line}` : line;
    currentLength += cost;
  }
  const tail = current.trim();
  if (tail) pieces.push(tail);
  return pieces.length ? pieces : [section];
}

/** 模型输出被截断时，把这段正文对半拆成两段（优先落在章节/行边界） */
function splitForRetry(text: string): string[] {
  if (text.length < 200) return [];
  const { chunks } = chunkText(text, Math.max(120, Math.ceil(text.length / 2)), 2);
  if (chunks.length >= 2) return chunks;
  const half = Math.floor(text.length / 2);
  return [text.slice(0, half).trim(), text.slice(half).trim()].filter(Boolean);
}

function skillBody(): string {
  const skill = findSkill('inbox-semantic-to-md');
  if (skill) return skill.body;
  // skill 被误删时不让整条链路静默降级：至少保留最小口径
  return '把原件按内容语义重写成结构化、人类可读的 Markdown；数字与人名逐字保留，不补内容。';
}

function buildMessages(input: {
  name: string;
  ext: string;
  size: number;
  index: number;
  total: number;
  truncated: boolean;
  chunk: string;
  /** 本段因输出超限被对半拆分后的第几小段（保持 Markdown 连续） */
  part?: { index: number; total: number };
}): ChatMessage[] {
  const hasTable = /\n\|/.test(input.chunk) || input.chunk.trimStart().startsWith('|');
  const head = [
    `# 任务`,
    `把收集箱里的原件《${input.name}》转换成一份人类可读的 Markdown 文档。`,
    `- 原件格式：${input.ext || '未知'}；大小：${(input.size / 1024).toFixed(1)} KB`,
    input.total > 1
      ? `- 这是第 ${input.index}/${input.total} 段正文：只输出本段对应的 Markdown 正文，不要重复开头的概要与一级标题之外的内容。`
      : '- 一次给出完整文档。',
    input.part
      ? `- 本段较长，已拆成 ${input.part.total} 小段输出（当前第 ${input.part.index} 小段）：保持 Markdown 连续，不要重复「本文概要」。`
      : '',
    hasTable
      ? '- 这一段是表格内容：每张表都必须带表头再输出数据行，不要输出没有表头的裸数字矩阵；数字、单位、日期逐字保留。'
      : '',
    input.truncated
      ? '- 原件过长，本次只覆盖前面的内容：请在文末「待确认」里写明「原件过长，本文只覆盖前若干段」。'
      : '',
    '- 一级标题必须从正文语义提炼出具体主题，不照抄无意义的原文件名。文件名会另按「转换日期_核心内容」生成。',
    '',
    '只输出 Markdown 正文本身，不要用代码块包裹，不要输出任何解释性前后缀。',
    '',
    '# 原件正文',
    input.chunk,
  ].filter(Boolean);
  return [
    { role: 'system', content: skillBody() },
    { role: 'user', content: head.join('\n') },
  ];
}

/**
 * 转换一段正文；输出被输出上限截断时把这段对半拆开重试（最多 MAX_SPLIT_DEPTH 层）。
 * 拆分是为了让「输出体量」匹配 token 预算，而不是把一次失败原样抛给用户。
 */
async function convertChunk(
  base: { name: string; ext: string; size: number; index: number; total: number; truncated: boolean },
  chunk: string,
  options: InboxConvertOptions,
  depth = 0,
  part?: { index: number; total: number }
): Promise<{ text: string; model: string }> {
  options.signal?.throwIfAborted();
  try {
    const result = await completeText(
      buildMessages({ ...base, chunk, ...(part ? { part } : {}) }),
      { maxTokens: MAX_TOKENS, signal: options.signal, fetchImpl: options.fetchImpl, config: options.config }
    );
    return { text: result.text.trim(), model: result.model };
  } catch (error) {
    if (!(error instanceof ModelOutputTruncatedError) || depth >= MAX_SPLIT_DEPTH) throw error;
    const halves = splitForRetry(chunk);
    if (halves.length < 2) throw error;
    options.onProgress?.('语义转换', `第 ${base.index}/${base.total} 段输出被截断，拆成 ${halves.length} 小段重试`);
    const texts: string[] = [];
    let model = '';
    for (let index = 0; index < halves.length; index += 1) {
      const result = await convertChunk(base, halves[index], options, depth + 1, {
        index: index + 1,
        total: halves.length,
      });
      texts.push(result.text);
      model = result.model || model;
    }
    return { text: texts.join('\n\n'), model };
  }
}

function coreTitle(markdown: string, suggested?: string, fallback?: string): string {
  const heading = /^#\s+(.+)$/m.exec(markdown)?.[1] || '';
  for (const candidate of [suggested, heading, fallback]) {
    const firstLine = candidate?.split(/\r?\n/).find((line) => line.trim() && !line.trim().startsWith('```')) || '';
    const cleaned = firstLine
      .replace(/^(?:文件名|标题|核心内容)[:：]\s*/, '')
      .replace(/^#+\s*/, '')
      .replace(/^\d{4}[.\-年]\d{1,2}[.\-月]\d{1,2}日?[_\s-]*/, '')
      .replace(/\.md$/i, '')
      .replace(/[\\/:*?"<>|\r\n]+/g, '-')
      .replace(/[\u0000-\u001f]+/g, '')
      .replace(/^[.`'“”‘’\s_-]+|[.`'“”‘’\s_-]+$/g, '')
      .slice(0, 60);
    if (cleaned && !/^(?:转换结果|文档|资料|未命名|Document\d*)$/i.test(cleaned)) return cleaned;
  }
  return '待整理资料';
}

function localDate(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}.${pad(date.getMonth() + 1)}.${pad(date.getDate())}`;
}

export interface InboxConvertOptions {
  signal?: AbortSignal;
  onProgress?: (stage: string, detail?: string) => void;
  /** 仅供测试注入：模型请求与配置 */
  fetchImpl?: typeof fetch;
  config?: AgentConfig;
}

/** 把调用方给的额外元数据拼成 frontmatter 行；键限中文/字母开头，值压成单行并截断，避免注入坏 YAML */
function frontmatterExtras(input: Record<string, string> | undefined): string[] {
  if (!input) return [];
  const lines: string[] = [];
  for (const [key, value] of Object.entries(input)) {
    if (!/^[\u4e00-\u9fa5A-Za-z][\u4e00-\u9fa5A-Za-z0-9_]{0,19}$/.test(key)) continue;
    const text = String(value ?? '')
      .replace(/[\r\n]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200);
    if (!text) continue;
    lines.push(key + ': ' + text);
  }
  return lines;
}

/** 单独请模型从成稿提炼文件名，避免直接沿用上传时的名称或第一段标题。 */
export async function suggestCoreTitle(
  name: string,
  markdown: string,
  options: InboxConvertOptions
): Promise<string> {
  options.onProgress?.('提炼文件名', '根据转换正文提炼核心内容');
  try {
    const result = await completeText([
      { role: 'system', content: '你是资料归档员。只输出一个具体、准确的中文文件名短语，不含日期、扩展名、引号或说明。根据正文核心内容提炼，不照搬原文件名；保留关键对象与主题，不臆造事实，避免“转换结果”“文档”“资料”等空泛名称。' },
      { role: 'user', content: `原文件名：${name}\n\n转换后的 Markdown 正文：\n${markdown.slice(0, 16_000)}` },
      // 预算不能压到几十：推理型模型会把 128 全花在 reasoning 上、content 为空（官方路由实测：
      // completion_tokens=128、reasoning_tokens=128、finish_reason=length），512 仍会偶发吃光
    ], { maxTokens: 2048, signal: options.signal, fetchImpl: options.fetchImpl, config: options.config });
    return coreTitle(markdown, result.text, name.replace(/\.[^.]+$/, ''));
  } catch (error) {
    options.signal?.throwIfAborted();
    options.onProgress?.('提炼文件名', '命名请求未完成，使用正文的语义标题');
    return coreTitle(markdown, undefined, name.replace(/\.[^.]+$/, ''));
  }
}

export interface InboxConvertResult {
  derivedPath: string;
  chars: number;
  chunks: number;
  truncated: boolean;
  model: string;
}

/** 转换一份收集箱原件，产物写进 收集箱/转换结果/ */
export async function convertInboxItem(
  relPath: string,
  options: InboxConvertOptions = {}
): Promise<InboxConvertResult> {
  if (!isInboxPath(relPath)) throw new InboxConvertError('只能转换收集箱内的文件');
  const capability = convertCapability(relPath);
  if (capability === 'agent-only' || capability === 'unsupported') {
    throw new InboxConvertError(capabilityHint(relPath, capability));
  }
  const abs = safeJoin(relPath);
  const stat = fs.statSync(abs);
  const name = path.posix.basename(relPath);
  const ext = (name.split('.').pop() || '').toLowerCase();

  options.onProgress?.('读取原件');
  const text = await extractInboxText(relPath);
  const { chunks, truncated } = chunkText(text);

  const outputs: string[] = [];
  let model = '';
  try {
    for (let index = 0; index < chunks.length; index += 1) {
      options.signal?.throwIfAborted();
      if (chunks.length > 1) options.onProgress?.('语义转换', `第 ${index + 1}/${chunks.length} 段`);
      else options.onProgress?.('语义转换');
      const result = await convertChunk(
        {
          name,
          ext,
          size: stat.size,
          index: index + 1,
          total: chunks.length,
          truncated,
        },
        chunks[index],
        options
      );
      model = result.model || model;
      outputs.push(result.text);
    }
  } catch (error) {
    options.signal?.throwIfAborted();
    if (error instanceof ModelOutputTruncatedError) {
      // 拆分重试后仍被截断：说清原因与可走的路，而不是把「模型没有返回内容」原样甩给用户
      throw new InboxConvertError(
        `模型输出多次被截断，转换未完成：${error.message}。这份文件的内容过于密集，可改用「让 Agent 处理」入口，或先把原件拆分（例如按工作表/章节另存）再转换`
      );
    }
    throw error;
  }

  const body = outputs.join('\n\n');
  // 微信等图床的图片外链在应用内（带本机 Referer）会返回防盗链占位图：转换产物阶段就把
  // 它们下载成本地资产并改写成 /media/...，不要等到入库成页面后才由 remoteImages 补。
  options.onProgress?.('整理配图', '把正文图片下载到本地');
  const localized = await localizeInboxMarkdown(body, { signal: options.signal });
  const title = await suggestCoreTitle(name, localized.markdown, options);
  options.signal?.throwIfAborted();
  const written = writeInboxMarkdown(relPath, localized.markdown, undefined, {
    model,
    truncated,
    title,
    ...(localized.parentId ? { extraFrontmatter: { id: localized.parentId } } : {}),
  });
  return {
    derivedPath: written.derivedPath,
    chars: written.chars,
    chunks: chunks.length,
    truncated,
    model,
  };
}

/**
 * 落盘转换产物（服务端转换与 Agent 通道共用）。
 * frontmatter 记来源与口径：入库时 syncPageFile 会据此补齐页面标题，
 * 用户日后也能看出这份 Markdown 是从哪份原件、用哪版规范转出来的。
 */
export function writeInboxMarkdown(
  relPath: string,
  markdown: string,
  note?: string,
  extras: {
    model?: string;
    truncated?: boolean;
    title?: string;
    /** 额外 frontmatter（视频平台/作者/时长/链接/提炼依据等）；键值都做单行清洗，非法键直接丢弃 */
    extraFrontmatter?: Record<string, string>;
  } = {}
): { derivedPath: string; chars: number } {
  if (!isInboxPath(relPath)) throw new InboxConvertError('只能写收集箱原件的转换产物');
  const title = coreTitle(markdown, extras.title, stemOf(relPath));
  const stamp = new Date().toISOString();
  const frontmatter = [
    '---',
    `标题: ${title}`,
    '类型: note',
    `来源: ${relPath}`,
    `转换日期: ${stamp}`,
    ...(extras.model ? [`转换模型: ${extras.model}`] : []),
    `转换版本: ${INBOX_CONVERT_VERSION}`,
    ...frontmatterExtras(extras.extraFrontmatter),
    ...(extras.truncated ? ['转换范围: 部分（原件过长）'] : []),
    '---',
    '',
  ].join('\n');
  const tail = note?.trim() ? `\n\n> 转换注记：${note.trim()}\n` : '\n';

  const oldPaths = derivedPathsBySource().get(relPath) || [];
  const base = `${INBOX_DERIVED_DIR}/${localDate()}_${title}`;
  let derivedRel = `${base}.md`;
  for (let index = 2; fs.existsSync(safeJoin(derivedRel)) && !oldPaths.includes(derivedRel); index += 1) {
    derivedRel = `${base} (${index}).md`;
  }
  const derivedAbs = safeJoin(derivedRel);
  fs.mkdirSync(path.dirname(derivedAbs), { recursive: true });
  const temporaryAbs = path.join(path.dirname(derivedAbs), `.inbox-convert-${crypto.randomUUID()}.tmp`);
  fs.writeFileSync(temporaryAbs, `${frontmatter}${markdown.trim()}${tail}`, 'utf8');
  try {
    fs.renameSync(temporaryAbs, derivedAbs);
  } finally {
    if (fs.existsSync(temporaryAbs)) fs.rmSync(temporaryAbs);
  }
  noteAppWrite(derivedAbs);
  notifySyncChange('file', derivedRel);
  emit('file-changed', { path: derivedRel });
  for (const oldRel of oldPaths) {
    if (oldRel === derivedRel) continue;
    const oldAbs = safeJoin(oldRel);
    fs.rmSync(oldAbs, { force: true });
    noteAppWrite(oldAbs);
    notifySyncChange('delete', oldRel);
    emit('file-changed', { path: oldRel });
  }
  return { derivedPath: derivedRel, chars: markdown.length };
}

export interface InboxAdoptResult {
  pageId: string;
  pagePath: string;
  pageTitle: string;
}

/** 入库直接落在原始资料的「文档」二级目录，供目录列表与检索扫描（见 lib/rawSections.ts）。 */
export const INBOX_ADOPT_DIR = RAW_DOC_DIR;
const LEGACY_INBOX_ADOPT_DIR = '原始资料/收集箱';

function uniqueRawPath(stem: string): string {
  for (let i = 1; i <= 999; i += 1) {
    const candidate = `${INBOX_ADOPT_DIR}/${i === 1 ? stem : `${stem} (${i})`}.md`;
    if (!pagePathTaken(candidate)) return candidate;
  }
  return `${INBOX_ADOPT_DIR}/${stem}-${Date.now()}.md`;
}

/** 启动时把旧版入库文件移出多余的子目录；movePage 保留页面 ID 与检索引用。 */
export function migrateLegacyInboxAdoptions(): number {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(safeJoin(LEGACY_INBOX_ADOPT_DIR), { withFileTypes: true });
  } catch {
    return 0;
  }
  let moved = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
    const oldRel = `${LEGACY_INBOX_ADOPT_DIR}/${entry.name}`;
    const target = uniqueRawPath(stemOf(oldRel));
    if (movePage(oldRel, target)) moved += 1;
  }
  try { fs.rmdirSync(safeJoin(LEGACY_INBOX_ADOPT_DIR)); } catch { /* 留有用户其他文件时保留目录 */ }
  return moved;
}

/**
 * 入库 = 把转换产物复制进 `原始资料/文档/`，并登记成知识库页面。
 *
 * 这是「未纳入知识库的资产」变成可引用知识的唯一动作：
 * 入库后它会被 list_raw_files 列出、可作为 write_page 的逐字证据来源、也能被检索到。
 * 原件与产物都留在收集箱（用户可能想再转一版），因此这里是复制不是移动。
 */
export function adoptInboxItem(relPath: string): InboxAdoptResult {
  if (!isInboxPath(relPath)) throw new InboxConvertError('只能入库收集箱内的文件');
  const derived = uniqueDerivedPathFor(relPath);
  if (!derived) throw new InboxConvertError('这份文件还没有转换产物，请先转换');
  const target = uniqueRawPath(stemOf(derived));
  const targetAbs = safeJoin(target);
  fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
  // 入库后它就是原始资料：正文不再重复一级标题（标题已在文件名与 frontmatter 里，见 lib/rawBody.ts）。
  // 产物留在收集箱时保持原样；这里只改正文，frontmatter 头逐字节保留，不重新序列化 YAML。
  const { head, body } = splitFrontmatter(fs.readFileSync(safeJoin(derived), 'utf8'));
  fs.writeFileSync(targetAbs, `${head}${stripLeadingHeading(body).replace(/^\n+/, '')}`, 'utf8');
  noteAppWrite(targetAbs);

  const meta = syncPageFile(target);
  if (!meta) throw new InboxConvertError('入库失败：写入的 Markdown 读不回来');
  enqueuePagePipeline(meta.id);
  notifySyncChange('page', target);
  emit('page-changed', { path: target, id: meta.id });
  try {
    appendWikiLog('收集箱入库', `「${stemOf(relPath)}」（来源 ${relPath}）`);
  } catch { /* 日志失败不影响入库 */ }
  return { pageId: meta.id, pagePath: target, pageTitle: meta.title };
}

/** 找到这份原件当前的转换产物，以 frontmatter 来源精确关联。 */
export function uniqueDerivedPathFor(relPath: string): string | null {
  return derivedPathForSource(relPath);
}

/** 读取产物正文（供界面审阅；产物不是「收集箱原件」，所以允许在应用内查看） */
export function readDerivedMarkdown(relPath: string): { derivedPath: string; markdown: string } {
  const derived = uniqueDerivedPathFor(relPath);
  if (!derived) throw new InboxConvertError('这份文件还没有转换产物');
  return { derivedPath: derived, markdown: fs.readFileSync(safeJoin(derived), 'utf8') };
}
