import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { safeJoin, syncPageFile, pagePathTaken, movePage, notifySyncChange } from '../lib/vault.js';
import { emit } from '../lib/events.js';
import { noteAppWrite } from '../lib/appWrites.js';
import {
  completeText,
  streamText,
  ModelOutputTruncatedError,
  ModelUnavailableError,
  type ChatMessage,
} from '../lib/modelClient.js';
import type { AgentConfig } from '../assistant/config.js';
import { videoConfigHint, videoConfigReady } from '../lib/videoConfig.js';
import { inboxEditorCandidates } from '../lib/inboxConfig.js';
import type { EditorCandidate } from '../lib/editorModel.js';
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
import { savePageAsset } from '../lib/pageAssets.js';
import { assemblePdfPages, layoutPdfPageLines, type PdfTextItem } from '../lib/pdfLayout.js';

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

/** 转换口径版本：写进 frontmatter，便于区分产物是哪一版规范生成的 */
export const INBOX_CONVERT_VERSION = 'semantic-v4';

/** 单次送模型的正文上限；超过就按结构化边界分块（见 chunkText） */
const CHUNK_CHARS = 24_000;
/** 最多分几块（再多就明说只转前几块，不静默截断） */
const MAX_CHUNKS = 12;
/**
 * 每块最多产出多少 token。
 *
 * 不能按「正文只有十几个 token」来估：内置 Agent 默认路由是推理型模型（deepseek-flash），
 * 它先把预算花在 reasoning 上。给到 32k 让思考与正文都能完整输出。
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
/** 音视频原件：配置了视频理解模型（或专用语音转写）后由服务端直接提炼（见 pipeline/inboxVideo.ts） */
const VIDEO_AUDIO_EXTS = new Set([
  'mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'amr',
  'mp4', 'mov', 'mkv', 'avi', 'webm', 'flv', 'wmv', 'm4v', '3gp',
]);

/** 标准 Markdown 表格分隔行（不再用宽泛的 `/-/`，防止把带日期或负号的数据行误认成表头分隔行） */
const TABLE_SEPARATOR_RE = /^\|\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?$/;

export class InboxConvertError extends Error {}

export type ConvertCapability = 'office' | 'pdf' | 'text' | 'video' | 'agent-only' | 'unsupported';

/** 文档体裁模式：按原件特征分流，避免把好文章嚼碎成干瘪要点 */
export type DocumentProfile = 'article' | 'structured' | 'table';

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

function imageExtFromContentType(contentType: string): string {
  const ct = String(contentType || '').split(';')[0].trim().toLowerCase();
  const map: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/bmp': 'bmp',
    'image/svg+xml': 'svg',
  };
  return map[ct] || 'png';
}

export interface ExtractInboxTextOptions {
  /** 可选：用于把 Word (.docx) 内嵌图片落为本地资产的父项 id */
  assetParentId?: string;
  /** 可选：记录落盘成功的本地图片数与路径 */
  onEmbeddedAsset?: (relPath: string) => void;
}

/** 从原件取出可供模型阅读的文字；不带任何知识库副作用（不建 files 行、不写 FTS） */
export async function extractInboxText(
  relPath: string,
  options: ExtractInboxTextOptions = {},
): Promise<string> {
  if (!isInboxPath(relPath)) throw new InboxConvertError('只能转换收集箱内的文件');
  const abs = safeJoin(relPath);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new InboxConvertError('文件不存在');
  const ext = (relPath.split('.').pop() || '').toLowerCase();
  const capability = convertCapability(relPath);
  const buffer = fs.readFileSync(abs);

  if (capability === 'office') {
    const text = await officeToText(ext, buffer, {
      onImage: options.assetParentId
        ? ({ buffer: imgBuf, contentType, index }) => {
            if (!imgBuf.length) return null;
            try {
              const imgExt = imageExtFromContentType(contentType);
              const asset = savePageAsset(
                options.assetParentId!,
                `docx-img-${String(index).padStart(2, '0')}.${imgExt}`,
                imgBuf,
              );
              options.onEmbeddedAsset?.(asset.relPath);
              return asset.url;
            } catch {
              return null;
            }
          }
        : undefined,
    });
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
    const pages: string[][] = [];
    for (let number = 1; number <= document.numPages; number += 1) {
      const page = await document.getPage(number);
      const content = await page.getTextContent();
      pages.push(layoutPdfPageLines(content.items as PdfTextItem[]));
    }
    const joined = assemblePdfPages(pages);
    if (!joined.replace(/（第 \d+ 页没有文字层）/g, '').trim()) {
      throw new InboxConvertError('这份 PDF 没有文字层（扫描件）：请让 Agent 通道按图像识别');
    }
    return joined;
  }
  if (capability === 'text') {
    if (HTML_EXTS.has(ext)) {
      const article = extractHtmlArticle(decodeHtmlBytes(buffer));
      if (!article.text.trim()) {
        throw new InboxConvertError(
          '这份网页里没有可读正文（可能只有脚本/样式，或正文由 JavaScript 动态渲染）：可在浏览器里打开后另存为文件，或改用「让 Agent 处理」'
        );
      }
      return htmlArticleToPrompt(article);
    }
    const text = buffer.toString('utf8').replace(/^\uFEFF/, '').trim();
    if (!text) throw new InboxConvertError('这份文件是空的');
    return text;
  }
  throw new InboxConvertError(capabilityHint(relPath, capability) || '暂不支持转换这种格式');
}

/**
 * 判别文档体裁模式：
 *  - `table`：Excel / CSV / TSV 或表格行占比高的原件 → 表格保真 + 关键指标摘要；
 *  - `article`：网页 HTML、已成形的 Markdown/长文 → 高保真整理（保留论述、段落、代码与图文）；
 *  - `structured`：PPT、会议/访谈零散记录、合同/制度、一般 PDF/文本 → 结构化提炼。
 */
export function detectDocumentProfile(ext: string, text: string): DocumentProfile {
  const lower = (ext || '').toLowerCase();
  if (lower === 'xlsx' || lower === 'csv' || lower === 'tsv') return 'table';
  if (HTML_EXTS.has(lower)) return 'article';
  if (lower === 'pptx') return 'structured';

  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return 'structured';
  const tableLines = lines.filter((l) => l.startsWith('|') && l.endsWith('|')).length;
  if (tableLines >= 6 && tableLines / lines.length >= 0.45) return 'table';

  const headings = lines.filter((l) => /^#{1,4}\s+\S/.test(l)).length;
  const paragraphs = text.split(/\n{2,}/).map((p) => p.trim()).filter((p) => p.length >= 60 && !p.startsWith('|'));
  const hasCodeFence = /```/.test(text);
  const hasImage = /!\[[^\]]*\]\([^)]+\)/.test(text);
  if (lower === 'md' || lower === 'markdown') {
    return paragraphs.length >= 2 || headings >= 2 || hasCodeFence || hasImage ? 'article' : 'structured';
  }
  if ((lower === 'docx' || lower === 'pdf' || lower === 'txt') && paragraphs.length >= 4 && (headings >= 2 || hasCodeFence || hasImage)) {
    return 'article';
  }
  return 'structured';
}

function profileLabel(profile: DocumentProfile): string {
  if (profile === 'article') return '高保真整理';
  if (profile === 'table') return '表格保真提炼';
  return '结构化提炼';
}

/**
 * 按结构化边界分块（纯函数，测试可直接覆盖）：
 *  - 优先按二级标题（`## `，如 Excel 工作表 / PPT 页 / 章节）切节；
 *  - 单节超过上限时按行拆，表格段每段自动重复「章节标题 + 表头」，保证模型不会看到没表头的裸数据；
 *  - 超过最大块数时截断并标记 `truncated = true`，由调用方在产物里明说，绝不静默丢内容。
 */
export function chunkText(
  text: string,
  size = CHUNK_CHARS,
  max = MAX_CHUNKS
): { chunks: string[]; truncated: boolean } {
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

/** 找表格头：首个 `|` 行 + 紧邻的标准 `|---|` 分隔行（跳过前面的标题/空行） */
function findTableHeader(lines: string[]): { index: number } | null {
  for (let index = 0; index < Math.min(lines.length - 1, 6); index += 1) {
    if (!lines[index].trimStart().startsWith('|')) continue;
    const next = lines[index + 1]?.trim() ?? '';
    if (TABLE_SEPARATOR_RE.test(next)) return { index };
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

/** 模型输出被截断时，把这段正文对半拆开重试（优先落在章节/行边界） */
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
  return '按原件体裁选择高保真整理或结构化提炼，写成清晰可读的 Markdown；数字、专有名词与图片引用逐字保留，不编造内容。';
}

/** 从已经转换完成的前置段落中抽出轻量大纲与结尾衔接句，供后续分段保持结构连续 */
export function buildPreviousContext(previousOutputs: string[]): string {
  if (!previousOutputs.length) return '';
  const joined = previousOutputs.join('\n\n');
  const headings = [...joined.matchAll(/^(#{1,3}\s+.+)$/gm)]
    .map((m) => m[1].trim())
    .slice(-14);
  const lastChunk = previousOutputs[previousOutputs.length - 1] || '';
  const tailLines = lastChunk
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('```'))
    .slice(-4)
    .join(' ')
    .slice(-300);
  const parts: string[] = [];
  if (headings.length) parts.push(`已建立的标题大纲：\n${headings.map((h) => `  ${h}`).join('\n')}`);
  if (tailLines) parts.push(`上一段末尾衔接：${tailLines}`);
  return parts.join('\n');
}

function profileInstructions(profile: DocumentProfile): string[] {
  if (profile === 'article') {
    return [
      '- **当前体裁：成形文章/网页（高保真整理模式）**。请完整保留原文的论述逻辑、自然段落、案例、代码块（```围栏）、引用块（>）和所有图片引用位置；只清除抓取残留噪声（导航、推荐阅读、求关注、广告）和乱序断行。',
      '- **不要把原文嚼碎成干瘪的要点提纲**，也不要擅自删减细节或用常识扩写。',
      '- 仅当原文确实存在乱码、残缺或明显存疑处时才在文末写 `## 待确认`；没有存疑不要写空节，也不要在文末重复「原件信息」。',
    ];
  }
  if (profile === 'table') {
    return [
      '- **当前体裁：数据报表/表格（表格保真模式）**。每张表都必须带清晰表头与 `| --- |` 分隔行输出完整数据行，不要把明细表压成散文，也不要漏行或改动任何数字、单位、日期。',
      '- 如数据有明确的汇总结论或关键维度，可在表格前用简短小节交代，不要编造表外数字。',
    ];
  }
  return [
    '- **当前体裁：文档/会议/PPT/杂乱记录（结构化提炼模式）**。按信息逻辑清晰分节重组（PPT 需融合各页内容与演讲备注为连贯章节，避免逐页碎片化），完整保留数字、金额、日期、专有名词、表格、图片引用与带引号的原话。',
    '- 仅当原文存在看不清、残缺或矛盾处时在文末写 `## 待确认`；无存疑不写空节，不重复「原件信息」。',
  ];
}

export function buildMessages(input: {
  name: string;
  ext: string;
  size: number;
  index: number;
  total: number;
  truncated: boolean;
  chunk: string;
  profile?: DocumentProfile;
  previousContext?: string;
  /** 本段因输出超限被对半拆分后的第几小段（保持 Markdown 连续） */
  part?: { index: number; total: number };
}): ChatMessage[] {
  const profile = input.profile ?? detectDocumentProfile(input.ext, input.chunk);
  const hasTable = /\n\|/.test(input.chunk) || input.chunk.trimStart().startsWith('|');
  const isFirst = input.index === 1;
  const isLast = input.index === input.total;

  let segmentInstruction: string;
  if (input.total === 1) {
    segmentInstruction = '- 一次给出完整文档：开头给 `# 一级标题` 和 2–4 句引用块导读（`> `），再展开正文。';
  } else if (isFirst) {
    segmentInstruction = `- 这是长文档的第 1/${input.total} 段：输出 \`# 一级标题\`、简明导读（\`> \`）与本段正文；**不要提前写全文总结或「待确认」收尾**，后文还有续段。`;
  } else if (isLast) {
    segmentInstruction = `- 这是长文档的最后一段（第 ${input.index}/${input.total} 段）：严格承接前文标题层级与术语继续输出本段正文，**绝对不要重复输出一级标题或开头导读**；如前文或本段有实质存疑项，可在本段末尾写 \`## 待确认\`。`;
  } else {
    segmentInstruction = `- 这是长文档的中间段（第 ${input.index}/${input.total} 段）：严格承接前文标题层级与术语继续输出本段正文，**绝对不要重复输出一级标题、开头导读、全文总结或「待确认」**。`;
  }

  const head = [
    `# 任务`,
    `把收集箱里的原件《${input.name}》整理成一份高质量、易读的 Markdown 文档。`,
    `- 原件格式：${input.ext || '未知'}；大小：${(input.size / 1024).toFixed(1)} KB；模式：${profileLabel(profile)}`,
    ...profileInstructions(profile),
    segmentInstruction,
    input.part
      ? `- 本段较长，已拆成 ${input.part.total} 小段输出（当前第 ${input.part.index} 小段）：保持 Markdown 连续，${input.part.index > 1 ? '不要重复一级标题和导读' : '只处理本小段内容'}。`
      : '',
    hasTable && profile !== 'table'
      ? '- 本段含表格：每张表都必须带表头与分隔行输出完整数据，数字、单位、日期逐字保留。'
      : '',
    input.truncated && isLast
      ? '- 原件过长，本次只覆盖前面的内容：请在文末 `## 待确认` 里写明「原件过长，本文只覆盖前若干段」。'
      : '',
    isFirst
      ? '- 一级标题必须从正文语义提炼具体主题，不照抄无意义的原文件名。'
      : '',
    input.previousContext ? `\n# 上文已生成的结构参考（请保持层级与术语连贯，不要重复输出）\n${input.previousContext}` : '',
    '',
    '只输出 Markdown 正文本身，不要用外层代码块包裹，不要输出任何解释性前后缀。',
    '',
    '# 原件正文',
    input.chunk,
  ].filter(Boolean);
  return [
    { role: 'system', content: skillBody() },
    { role: 'user', content: head.join('\n') },
  ];
}

/** 抽离一段 Markdown 里的 `## 待确认` 小节内容，返回剩余正文与条目 */
function extractPendingSection(markdown: string): { body: string; items: string[] } {
  const re = /^##\s*待确认[^\n]*$/m;
  const match = re.exec(markdown);
  if (!match) return { body: markdown, items: [] };
  const start = match.index;
  const after = markdown.slice(start + match[0].length);
  const nextHeading = after.search(/^##\s/m);
  const end = nextHeading >= 0 ? start + match[0].length + nextHeading : markdown.length;
  const rawSection = markdown.slice(start + match[0].length, end).trim();
  const body = (markdown.slice(0, start) + markdown.slice(end)).replace(/\n{3,}/g, '\n\n').trim();
  const items = rawSection
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !/^[-*]?\s*(?:无|暂无|无存疑|没有)[。.]?$/.test(line));
  return { body, items };
}

/** 剥掉续段中模型偶尔重复写的一级标题与「本文概要」小节 */
function stripContinuationBoilerplate(chunk: string): string {
  let out = chunk.trim();
  // 去掉开头重复的一级标题（只去单个 #，不碰 ##）
  out = out.replace(/^#\s+[^\n]+\n+/, '');
  // 去掉续段里误写的「## 本文概要 / ## 概要」小节
  const summaryMatch = /^##\s*(?:本文概要|文章概要|内容概要)\s*$/m.exec(out);
  if (summaryMatch && summaryMatch.index < 120) {
    const after = out.slice(summaryMatch.index + summaryMatch[0].length);
    const next = after.search(/^##\s/m);
    const end = next >= 0 ? summaryMatch.index + summaryMatch[0].length + next : out.length;
    out = (out.slice(0, summaryMatch.index) + out.slice(end)).trim();
  }
  return out;
}

/** 确定性全局统稿：合并多段输出、去掉续段重复标题/概要、合并去重分散的「待确认」到文末 */
export function mergeConvertedChunks(outputs: string[]): string {
  if (!outputs.length) return '';
  if (outputs.length === 1) return outputs[0].trim();

  const cleanedParts: string[] = [];
  const allPending: string[] = [];
  const seenPending = new Set<string>();

  for (let index = 0; index < outputs.length; index += 1) {
    let part = outputs[index].trim();
    if (!part) continue;
    if (index > 0) part = stripContinuationBoilerplate(part);
    const { body, items } = extractPendingSection(part);
    if (body) cleanedParts.push(body);
    for (const item of items) {
      const key = item.replace(/^[-*]\s*/, '').trim();
      if (!key || seenPending.has(key)) continue;
      seenPending.add(key);
      allPending.push(item.startsWith('-') || item.startsWith('*') ? item : `- ${item}`);
    }
  }

  let merged = cleanedParts.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
  if (allPending.length) {
    merged = `${merged}\n\n## 待确认\n\n${allPending.join('\n')}`;
  }
  return merged;
}

/** 按候选链调用文本模型（收集箱独立模型 → 控制台默认 → 旧配置），遇到非截断/非中断错误自动回退下一候选 */
async function completeWithCandidates(
  messages: ChatMessage[],
  candidates: EditorCandidate[],
  options: {
    maxTokens: number;
    temperature?: number;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
    onProgress?: (stage: string, detail?: string) => void;
    stage?: string;
    onTextDelta?: (text: string) => void;
    onReasoningDelta?: (text: string) => void;
    onReasoningEnd?: (ms: number) => void;
    onFallback?: (detail: string) => void;
  },
): Promise<{ text: string; model: string }> {
  const useStream = Boolean(options.onTextDelta || options.onReasoningDelta);
  const runOne = async (config: AgentConfig): Promise<{ text: string; model: string }> => {
    if (!useStream) {
      return completeText(messages, {
        maxTokens: options.maxTokens,
        temperature: options.temperature,
        signal: options.signal,
        fetchImpl: options.fetchImpl,
        config,
      });
    }
    let reasoningStartAt = 0;
    const closeReasoning = () => {
      if (!reasoningStartAt) return;
      const ms = Math.max(1, Date.now() - reasoningStartAt);
      reasoningStartAt = 0;
      options.onReasoningEnd?.(ms);
    };
    try {
      return await streamText(messages, {
        maxTokens: options.maxTokens,
        temperature: options.temperature,
        signal: options.signal,
        fetchImpl: options.fetchImpl,
        config,
        onReasoningDelta: (chunk) => {
          if (!reasoningStartAt) reasoningStartAt = Date.now();
          options.onReasoningDelta?.(chunk);
        },
        onDelta: (chunk) => {
          closeReasoning();
          options.onTextDelta?.(chunk);
        },
      });
    } finally {
      closeReasoning();
    }
  };

  if (!candidates.length) {
    return runOne({ apiKey: '' } as AgentConfig);
  }
  let lastError: unknown;
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    options.signal?.throwIfAborted();
    try {
      return await runOne(candidate.config);
    } catch (error) {
      options.signal?.throwIfAborted();
      if (error instanceof ModelOutputTruncatedError || error instanceof ModelUnavailableError) throw error;
      lastError = error;
      if (index + 1 < candidates.length) {
        const detail = `${candidate.label}（${candidate.config.model || '未命名模型'}）暂不可用，回退下一模型`;
        options.onProgress?.(
          options.stage || '语义转换',
          detail,
        );
        options.onFallback?.(detail);
      }
    }
  }
  throw lastError;
}

/**
 * 转换一段正文；输出被输出上限截断时把这段对半拆开重试（最多 MAX_SPLIT_DEPTH 层）。
 */
async function convertChunk(
  base: {
    name: string;
    ext: string;
    size: number;
    index: number;
    total: number;
    truncated: boolean;
    profile: DocumentProfile;
    previousContext?: string;
  },
  chunk: string,
  candidates: EditorCandidate[],
  options: InboxConvertOptions,
  depth = 0,
  part?: { index: number; total: number }
): Promise<{ text: string; model: string }> {
  options.signal?.throwIfAborted();
  const label = profileLabel(base.profile);
  const stream = options.onStreamEvent;
  stream?.({
    kind: 'segment-start',
    label,
    index: base.index,
    total: base.total,
    ...(part ? { part } : {}),
  });
  try {
    const result = await completeWithCandidates(
      buildMessages({ ...base, chunk, ...(part ? { part } : {}) }),
      candidates,
      {
        maxTokens: MAX_TOKENS,
        temperature: base.profile === 'article' ? 0.2 : 0.3,
        signal: options.signal,
        fetchImpl: options.fetchImpl,
        onProgress: options.onProgress,
        stage: '语义转换',
        ...(stream
          ? {
              onReasoningDelta: (text) => stream({ kind: 'reasoning-delta', text }),
              onReasoningEnd: (ms) => stream({ kind: 'reasoning-end', ms }),
              onTextDelta: (text) => stream({ kind: 'text-delta', text }),
              onFallback: (detail) => {
                stream({ kind: 'segment-end' });
                stream({ kind: 'note', text: detail });
                stream({
                  kind: 'segment-start',
                  label,
                  index: base.index,
                  total: base.total,
                  ...(part ? { part } : {}),
                });
              },
            }
          : {}),
      }
    );
    stream?.({ kind: 'segment-end' });
    return { text: result.text.trim(), model: result.model };
  } catch (error) {
    stream?.({ kind: 'segment-end' });
    if (!(error instanceof ModelOutputTruncatedError) || depth >= MAX_SPLIT_DEPTH) throw error;
    const halves = splitForRetry(chunk);
    if (halves.length < 2) throw error;
    const retryNote = `第 ${base.index}/${base.total} 段输出被截断，拆成 ${halves.length} 小段重试`;
    options.onProgress?.('语义转换', retryNote);
    stream?.({ kind: 'note', text: retryNote });
    const texts: string[] = [];
    let model = '';
    for (let index = 0; index < halves.length; index += 1) {
      const result = await convertChunk(base, halves[index], candidates, options, depth + 1, {
        index: index + 1,
        total: halves.length,
      });
      texts.push(result.text);
      model = result.model || model;
    }
    return { text: mergeConvertedChunks(texts), model };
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
  /** 可选：接收转换过程的实时流式事件（分段起止、思考增量、正文增量、回退说明） */
  onStreamEvent?: (event: InboxStreamEvent) => void;
  /** 仅供测试注入：模型请求与配置 */
  fetchImpl?: typeof fetch;
  config?: AgentConfig;
}

/** 收集箱语义转换 / 视频提炼对外发出的流式过程事件 */
export type InboxStreamEvent =
  | {
      kind: 'segment-start';
      label: string;
      index?: number;
      total?: number;
      part?: { index: number; total: number };
    }
  | { kind: 'reasoning-delta'; text: string }
  | { kind: 'reasoning-end'; ms: number }
  | { kind: 'text-delta'; text: string }
  | { kind: 'segment-end' }
  | { kind: 'note'; text: string };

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
  const candidates = options.config
    ? [{ config: options.config, label: '指定模型' }]
    : inboxEditorCandidates();
  try {
    const result = await completeWithCandidates(
      [
        { role: 'system', content: '你是资料归档员。只输出一个具体、准确的中文文件名短语，不含日期、扩展名、引号或说明。根据正文核心内容提炼，不照搬原文件名；保留关键对象与主题，不臆造事实，避免“转换结果”“文档”“资料”等空泛名称。' },
        { role: 'user', content: `原文件名：${name}\n\n转换后的 Markdown 正文：\n${markdown.slice(0, 16_000)}` },
      ],
      candidates,
      { maxTokens: 2048, signal: options.signal, fetchImpl: options.fetchImpl, onProgress: options.onProgress, stage: '提炼文件名' },
    );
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

  // 提前准备资产父项 id：如果 Word 含内嵌图或正文含外链图，共用同一 parentId
  const assetParentId = crypto.randomUUID();
  const embeddedAssets: string[] = [];

  options.onProgress?.('读取原件');
  const text = await extractInboxText(relPath, {
    assetParentId: ext === 'docx' ? assetParentId : undefined,
    onEmbeddedAsset: (assetRel) => {
      embeddedAssets.push(assetRel);
      notifySyncChange('file', assetRel);
    },
  });
  const profile = detectDocumentProfile(ext, text);
  const { chunks, truncated } = chunkText(text);
  const candidates = options.config
    ? (options.config.apiKey?.trim() ? [{ config: options.config, label: '指定模型' }] : [])
    : inboxEditorCandidates();

  const outputs: string[] = [];
  let model = '';
  try {
    for (let index = 0; index < chunks.length; index += 1) {
      options.signal?.throwIfAborted();
      if (chunks.length > 1) {
        options.onProgress?.('语义转换', `${profileLabel(profile)} · 第 ${index + 1}/${chunks.length} 段`);
      } else {
        options.onProgress?.('语义转换', profileLabel(profile));
      }
      const previousContext = index > 0 ? buildPreviousContext(outputs) : undefined;
      const result = await convertChunk(
        {
          name,
          ext,
          size: stat.size,
          index: index + 1,
          total: chunks.length,
          truncated,
          profile,
          previousContext,
        },
        chunks[index],
        candidates,
        options
      );
      model = result.model || model;
      outputs.push(result.text);
    }
  } catch (error) {
    options.signal?.throwIfAborted();
    if (error instanceof ModelOutputTruncatedError) {
      throw new InboxConvertError(
        `模型输出多次被截断，转换未完成：${error.message}。这份文件的内容过于密集，可改用「让 Agent 处理」入口，或先把原件拆分（例如按工作表/章节另存）再转换`
      );
    }
    throw error;
  }

  const body = mergeConvertedChunks(outputs);
  options.onProgress?.('整理配图', '把正文图片下载到本地');
  const localized = await localizeInboxMarkdown(body, {
    parentId: embeddedAssets.length ? assetParentId : undefined,
    signal: options.signal,
  });
  const finalParentId = localized.parentId || (embeddedAssets.length ? assetParentId : null);
  const title = await suggestCoreTitle(name, localized.markdown, options);
  options.signal?.throwIfAborted();
  const extraFrontmatter: Record<string, string> = {
    转换模式: profileLabel(profile),
  };
  if (finalParentId) extraFrontmatter.id = finalParentId;
  const written = writeInboxMarkdown(relPath, localized.markdown, undefined, {
    model,
    truncated,
    title,
    extraFrontmatter,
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
