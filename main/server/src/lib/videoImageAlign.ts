import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR } from '../config.js';
import type { ChatContentPart } from './modelClient.js';
import {
  extractFrames,
  formatFrameTimestamp,
  parseFramePlaceholders,
  type ExtractedFrame,
  type FramePlaceholder,
} from './videoFrames.js';

/**
 * 图-文对齐与配图落位。
 *
 * 为什么需要：文本模型写 `frame:MM:SS` 时，时间点来自视频模型的估算笔记；
 * 它可能把图放在“下一段”后面，或时间点差几秒，抽出来的帧就和段落对不上。
 * 这里在抽帧后把「同一小节的段落编号 + 图注 + 若干候选帧」交给视频模型，
 * 让它同时选“这一帧说明哪一段”和“哪一帧最匹配”；图片会移动到所选段落之后。
 * 这样同时兜住：
 *  - 时间点估偏：候选窗口覆盖本节到下一节；
 *  - 放错段：不是只校验占位前一段，而是让模型在同一小节的段落里重新定位。
 */

export interface AlignVideo {
  path: string;
  durationSec?: number;
  mime: string;
  link?: string;
}

export interface AlignFrameOptions {
  article: string;
  video: AlignVideo;
  ffmpegPath: string;
  /** 观看笔记里的时间点（秒）；用来把候选帧扩展到“本节到下个时间点”之间，而不是只扫前后 9 秒 */
  noteTimepoints?: number[];
  /** 把选中的帧落成资产并返回正文 URL；返回 null 表示这张存不进去 */
  saveFrame: (frame: ExtractedFrame, placeholder: FramePlaceholder, index: number) => string | null;
  /** 发一次多模态选择请求；返回模型原始文本 */
  choose: (parts: ChatContentPart[]) => Promise<string>;
  signal?: AbortSignal;
  onProgress?: (stage: string, detail?: string) => void;
  /** 测试注入 */
  extract?: typeof extractFrames;
  /** 候选窗口：默认前后 9 秒、每 3 秒一帧（含原时间点，共 7 帧） */
  candidateWindowSec?: number;
  candidateStepSec?: number;
  maxWidth?: number;
}

export interface AlignFrameResult {
  article: string;
  count: number;
  /** 被模型判定为“都不匹配”而删掉的占位数 */
  dropped: number;
}

/** 生成候选时间点：以原时间点为中心，向前后扩窗口，按视频时长夹紧并去重 */
export function buildCandidateTimes(
  baseSeconds: number,
  durationSec = 0,
  windowSec = 9,
  stepSec = 3
): number[] {
  const rawBase = Math.max(0, Math.round(Number(baseSeconds) || 0));
  const window = Math.max(0, Math.floor(Number(windowSec) || 0));
  const step = Math.max(1, Math.floor(Number(stepSec) || 1));
  const duration = Number(durationSec) > 0 ? Math.floor(Number(durationSec)) : 0;
  const max = duration > 0 ? Math.max(0, duration - 1) : rawBase + window;
  const base = Math.min(rawBase, max);
  const times = new Set<number>([base]);
  for (let offset = step; offset <= window; offset += step) {
    const left = base - offset;
    const right = base + offset;
    if (left >= 0) times.add(left);
    if (!duration || right <= max) times.add(Math.min(right, max));
  }
  return [...times].sort((a, b) => a - b);
}

/**
 * 取占位前面的那一段正文，作为“这张图要说明什么”的判断依据。
 * 跳过标题、分隔线、图片/引用等非正文块；去掉 Markdown 记号，限制长度。
 */
export function paragraphBeforePlaceholder(markdown: string, start: number): string {
  const before = String(markdown || '').slice(0, Math.max(0, start));
  const blocks = before.split(/\n{2,}/).map((block) => block.trim()).filter(Boolean);
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index];
    if (/^#{1,6}\s/.test(block)) continue; // 标题不是段落
    if (/^(?:---+|\*\*\*+|___+)$/.test(block)) continue; // 分隔线
    if (/^!\[[^\]]*\]\([^)]*\)$/.test(block)) continue; // 纯图片
    if (/^>/.test(block)) continue; // 引用/来源行
    const text = block
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/^#{1,6}\s+/gm, '')
      .replace(/^\s*[-*+]\s+/gm, '')
      .replace(/^\s*\d+[.)]\s+/gm, '')
      .replace(/[`*_~]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (text) return text.slice(0, 1200);
  }
  return '';
}

export interface SectionParagraph {
  /** 在原文里的区间（不含尾随空白）；图片插到 end 之后 */
  start: number;
  end: number;
  text: string;
}

function cleanParagraphText(block: string): string {
  return block
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+[.)]\s+/gm, '')
    .replace(/[`*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 取占位所在小节的正文段落（编号从 1 开始），用于让模型判断“图应该放在哪段之后”。
 * 跳过标题、图片、表格、代码块、引用和分隔线；只保留有实际文字的段落。
 */
export function sectionParagraphs(markdown: string, placeholderStart: number): SectionParagraph[] {
  const article = String(markdown || '');
  const start = Math.max(0, Math.min(placeholderStart, article.length));
  const sectionStart = Math.max(0, article.lastIndexOf('\n## ', start) + 1);
  const nextHeading = article.indexOf('\n## ', start);
  const sectionEnd = nextHeading >= 0 ? nextHeading : article.length;
  const section = article.slice(sectionStart, sectionEnd);
  const paragraphs: SectionParagraph[] = [];
  const blockRe = /(?:^|\n{2,})([\s\S]*?)(?=\n{2,}|$)/g;
  for (const match of section.matchAll(blockRe)) {
    const raw = match[1] || '';
    const leading = raw.length - raw.trimStart().length;
    const block = raw.trim();
    if (!block) continue;
    if (/^#{1,6}\s/.test(block)) continue;
    if (/^(?:---+|\*\*\*+|___+)$/.test(block)) continue;
    if (/^!\[[^\]]*\]\([^)]*\)$/.test(block)) continue;
    if (/^>/.test(block)) continue;
    if (/^\|/.test(block)) continue;
    if (/^```/.test(block)) continue;
    const text = cleanParagraphText(block);
    if (text.length < 4) continue;
    const blockStart = sectionStart + (match.index ?? 0) + (match[0].startsWith('\n\n') ? 2 : 0) + leading;
    paragraphs.push({ start: blockStart, end: blockStart + block.length, text: text.slice(0, 1200) });
  }
  return paragraphs.slice(0, 8);
}

export function buildSectionCandidateTimes(
  baseSeconds: number,
  durationSec = 0,
  noteTimepoints: number[] = [],
  maxCandidates = 7
): number[] {
  const rawBase = Math.max(0, Math.round(Number(baseSeconds) || 0));
  const duration = Number(durationSec) > 0 ? Math.floor(Number(durationSec)) : 0;
  const max = duration > 0 ? Math.max(0, duration - 1) : Number.POSITIVE_INFINITY;
  const base = Math.min(rawBase, max);
  const points = [...new Set(
    (noteTimepoints || [])
      .map((value) => Math.round(Number(value) || 0))
      .filter((value) => value >= 0)
      .map((value) => Math.min(value, max))
  )].sort((a, b) => a - b);
  if (!points.length) return buildCandidateTimes(base, durationSec);

  let index = 0;
  let bestDistance = Number.POSITIVE_INFINITY;
  points.forEach((point, cursor) => {
    const distance = Math.abs(point - base);
    if (distance < bestDistance) {
      bestDistance = distance;
      index = cursor;
    }
  });
  const current = points[index];
  const next = points[index + 1];
  const start = Math.max(0, Math.min(current, base) - 2);
  let end = next && next > start
    ? Math.min(next + 2, max)
    : Math.min(start + 24, max);
  if (!Number.isFinite(end) || end <= start) end = start + 6;
  const count = Math.max(3, Math.min(maxCandidates, Math.floor((end - start) / 4) + 1));
  const step = (end - start) / (count - 1);
  const times = new Set<number>([base, current]);
  if (next && next <= max) times.add(next);
  for (let cursor = 0; cursor < count; cursor += 1) {
    times.add(Math.round(start + step * cursor));
  }
  return [...times].sort((a, b) => a - b);
}

/** 旧版单值解析：仍保留给旧调用/测试；新链路用 parsePlacementChoice */
export function parseAlignmentChoice(text: string, count: number): number | null {
  const normalized = String(text || '')
    .replace(/[０-９]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .trim();
  if (!normalized) return null;
  if (/(?:都|均)?不(?:匹配|合适|相关)|没有(?:匹配|合适)/.test(normalized)) return 0;
  const toChoice = (raw: string): number | null => {
    const value = Number(raw);
    if (!Number.isFinite(value)) return null;
    if (value === 0) return 0;
    return value >= 1 && value <= Math.max(1, count) ? value : null;
  };
  // 优先读明确的“候选 N / 第 N 张”，避免把时间点里的 43/46 当编号
  for (const pattern of [
    /候选\s*(\d{1,2})/,
    /第\s*(\d{1,2})\s*(?:张|号|个)/,
    /(?:选|用)\s*(\d{1,2})\s*(?:张|号|个)?/,
    /^\s*(\d{1,2})\s*[.。]?\s*$/,
  ]) {
    const match = pattern.exec(normalized);
    if (match) {
      const choice = toChoice(match[1]);
      if (choice !== null) return choice;
    }
  }
  // 兜底：整段只出现一个数字时按编号处理（不能从时间点里猜）
  const numbers = normalized.match(/\d{1,2}/g);
  if (numbers && numbers.length === 1) {
    const choice = toChoice(numbers[0]);
    if (choice !== null) return choice;
  }
  return null;
}

export interface AlignmentCandidate {
  seconds: number;
  base64: string;
}

/** 组装“段落 + 候选帧”的多模态请求；候选按时间顺序编号 1..N */
export function buildAlignmentParts(
  paragraph: string,
  alt: string,
  candidates: AlignmentCandidate[]
): ChatContentPart[] {
  const lines = [
    '你是视频编辑，要为一篇文章选一张最贴切的视频截图。',
    '段落：' + (paragraph.trim() || '（没有可用的段落上下文，按图注判断）'),
    '图注：' + (String(alt || '').trim() || '视频截图'),
    `下面按时间顺序给出 ${candidates.length} 张候选截图（候选 1..${candidates.length}）。`,
    '请判断哪一张最能说明这段文字：画面里的物体、图表、动作、读数或演示状态要与段落对应，不要只看画质。',
    '只输出一个数字：最匹配的候选编号；都不匹配输出 0。不要解释。',
  ];
  const parts: ChatContentPart[] = [{ type: 'text', text: lines.join('\n') }];
  candidates.forEach((candidate, index) => {
    parts.push({ type: 'text', text: `候选 ${index + 1}（${formatFrameTimestamp(candidate.seconds)}）：` });
    parts.push({
      type: 'image_url',
      image_url: { url: 'data:image/jpeg;base64,' + candidate.base64 },
    });
  });
  return parts;
}

export interface PlacementChoice {
  /** 1..段落数；0 = 没有合适的段落 */
  paragraph: number;
  /** 1..候选数；0 = 没有合适的截图 */
  candidate: number;
}

/** 解析模型输出的“段落号,候选号”；支持中文逗号、“段落 2 候选 3”等写法 */
export function parsePlacementChoice(
  text: string,
  paragraphCount: number,
  candidateCount: number
): PlacementChoice | null {
  const normalized = String(text || '')
    .replace(/[０-９]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .replace(/[，、；;]/g, ',')
    .replace(/第\s*(\d{1,2})\s*段/g, '段落 $1')
    .replace(/第\s*(\d{1,2})\s*(?:张|号|个)/g, '候选 $1')
    .trim();
  if (!normalized) return null;
  if (/都不匹配|没有匹配|0\s*,\s*0/.test(normalized)) return { paragraph: 0, candidate: 0 };
  const toChoice = (rawParagraph: string, rawCandidate: string): PlacementChoice | null => {
    const paragraph = Number(rawParagraph);
    const candidate = Number(rawCandidate);
    if (!Number.isFinite(paragraph) || !Number.isFinite(candidate)) return null;
    if (paragraph === 0 && candidate === 0) return { paragraph: 0, candidate: 0 };
    if (paragraph < 1 || paragraph > paragraphCount) return null;
    if (candidate < 1 || candidate > candidateCount) return null;
    return { paragraph, candidate };
  };
  let match = /(\d{1,2})\s*,\s*(\d{1,2})/.exec(normalized);
  if (match) return toChoice(match[1], match[2]);
  match = /段落\s*(\d{1,2})[\s\S]*?候选\s*(\d{1,2})/.exec(normalized);
  if (match) return toChoice(match[1], match[2]);
  match = /候选\s*(\d{1,2})[\s\S]*?段落\s*(\d{1,2})/.exec(normalized);
  if (match) return toChoice(match[2], match[1]);
  match = /^\s*(\d{1,2})\s+(\d{1,2})\s*$/.exec(normalized);
  if (match) return toChoice(match[1], match[2]);
  return null;
}

/** 组装“小节段落 + 候选帧”的请求：让模型同时选段落和截图 */
export function buildPlacementParts(
  paragraphs: SectionParagraph[],
  alt: string,
  candidates: AlignmentCandidate[]
): ChatContentPart[] {
  const lines = [
    '你是视频编辑，要为一篇文章选一张截图，并确定它放在哪一段之后。',
    '图注：' + (String(alt || '').trim() || '视频截图'),
    '',
    '下面是同一小节里的段落（编号）：',
    ...paragraphs.map((paragraph, index) => `段落 ${index + 1}：${paragraph.text}`),
    '',
    `候选截图按时间顺序编号 1..${candidates.length}。`,
    '请同时判断：',
    '1) 这张截图最能说明哪一段？图片应放在该段之后；',
    '2) 哪一张候选截图最匹配？画面里的物体、图表、动作、读数或演示状态要与段落对应，不要只看画质。',
    '只输出两个数字，用逗号分隔：段落号,候选号；都不匹配输出 0,0。不要解释。',
  ];
  const parts: ChatContentPart[] = [{ type: 'text', text: lines.join('\n') }];
  candidates.forEach((candidate, index) => {
    parts.push({ type: 'text', text: `候选 ${index + 1}（${formatFrameTimestamp(candidate.seconds)}）：` });
    parts.push({
      type: 'image_url',
      image_url: { url: 'data:image/jpeg;base64,' + candidate.base64 },
    });
  });
  return parts;
}

export interface FramePlacement {
  placeholder: FramePlaceholder;
  url: string | null;
  /** 插到这段之后；不传表示原位置替换 */
  target?: SectionParagraph;
}

/**
 * 把选中的图片移动到目标段落之后，并删掉原来的 `frame:` 占位。
 * 用一次扫描处理所有删除/插入，避免多张图互相影响位置。
 */
export function placeFrameImages(article: string, placements: FramePlacement[]): string {
  const source = String(article || '');
  type Event = { at: number; order: number; kind: 'remove' | 'insert'; end?: number; text?: string };
  const events: Event[] = [];
  for (const placement of placements) {
    const image = placement.url ? `![${placement.placeholder.alt}](${placement.url})` : '';
    if (image) {
      events.push({
        at: placement.target ? placement.target.end : placement.placeholder.end,
        order: 1,
        kind: 'insert',
        text: '\n\n' + image + '\n\n',
      });
    }
    events.push({
      at: placement.placeholder.start,
      order: 0,
      kind: 'remove',
      end: placement.placeholder.end,
    });
  }
  events.sort((a, b) => a.at - b.at || a.order - b.order);
  let cursor = 0;
  let result = '';
  for (const event of events) {
    if (event.at < cursor) continue; // 落在已删除的占位区间内
    result += source.slice(cursor, event.at);
    if (event.kind === 'remove') {
      cursor = event.end ?? event.at;
    } else {
      result += event.text || '';
      cursor = event.at;
    }
  }
  result += source.slice(cursor);
  return result.replace(/\n{3,}/g, '\n\n').trim();
}
export async function alignAndReplaceFrames(options: AlignFrameOptions): Promise<AlignFrameResult> {
  const article = String(options.article || '');
  const placeholders = parseFramePlaceholders(article);
  if (!placeholders.length) return { article, count: 0, dropped: 0 };
  const extract = options.extract || extractFrames;
  const windowSec = Math.max(0, Number(options.candidateWindowSec ?? 9));
  const stepSec = Math.max(1, Number(options.candidateStepSec ?? 3));
  const maxWidth = Math.max(320, Number(options.maxWidth ?? 960));
  const placements: FramePlacement[] = [];
  const tempDirs: string[] = [];
  let dropped = 0;

  try {
    for (let index = 0; index < placeholders.length; index += 1) {
      options.signal?.throwIfAborted();
      const placeholder = placeholders[index];
      /** 放弃这张图时也要登记一次删除，否则占位符会留在正文里 */
      const drop = () => {
        placements.push({ placeholder, url: null });
        dropped += 1;
      };
      const paragraphs = sectionParagraphs(article, placeholder.start);
      const times = options.noteTimepoints?.length
        ? buildSectionCandidateTimes(placeholder.seconds, options.video.durationSec || 0, options.noteTimepoints, 6)
        : buildCandidateTimes(placeholder.seconds, options.video.durationSec || 0, windowSec, stepSec);
      const dir = path.join(DATA_DIR, 'tmp', 'frame-align-' + crypto.randomUUID() + '-' + index);
      tempDirs.push(dir);
      options.onProgress?.('配图校验', `第 ${index + 1}/${placeholders.length} 张：抽取候选帧`);
      let frames: ExtractedFrame[] = [];
      try {
        frames = await extract(options.ffmpegPath, options.video.path, times, dir, {
          signal: options.signal,
          maxWidth,
          onFrameError: (at, error) =>
            options.onProgress?.('配图校验', `跳过 ${formatFrameTimestamp(at)}：${error.message}`),
        });
      } catch (error: any) {
        options.signal?.throwIfAborted();
        options.onProgress?.('配图校验', '候选帧抽取失败：' + (error?.message || String(error)));
        drop();
        continue;
      }
      if (!frames.length) {
        options.onProgress?.('配图校验', '没有抽到候选帧，移除这张配图');
        drop();
        continue;
      }

      const fallbackTarget =
        paragraphs.filter((paragraph) => paragraph.end <= placeholder.start).pop() || paragraphs[0];
      let chosen: ExtractedFrame | null = null;
      let target: SectionParagraph | undefined;
      if (frames.length === 1) {
        chosen = frames[0];
        target = fallbackTarget;
      } else if (!paragraphs.length) {
        options.onProgress?.('配图校验', '找不到可判断的段落，移除这张配图');
        drop();
        continue;
      } else {
        try {
          const candidates = frames.map((frame) => ({
            seconds: frame.seconds,
            base64: fs.readFileSync(frame.path).toString('base64'),
          }));
          const answer = await options.choose(buildPlacementParts(paragraphs, placeholder.alt, candidates));
          options.signal?.throwIfAborted();
          const choice = parsePlacementChoice(answer, paragraphs.length, frames.length);
          if (!choice || choice.candidate === 0 || choice.paragraph === 0) {
            options.onProgress?.('配图校验', '模型判断没有匹配的段落/截图，移除这张配图');
            drop();
            continue;
          }
          chosen = frames[choice.candidate - 1];
          target = paragraphs[choice.paragraph - 1];
          options.onProgress?.(
            '配图校验',
            `选中段落 ${choice.paragraph} / 候选 ${choice.candidate}（${formatFrameTimestamp(chosen.seconds)}）`
          );
        } catch (error: any) {
          options.signal?.throwIfAborted();
          options.onProgress?.('配图校验', '校验请求失败，移除未确认的配图：' + (error?.message || String(error)));
          drop();
          continue;
        }
      }

      if (!chosen) {
        drop();
        continue;
      }
      const url = options.saveFrame(chosen, placeholder, index);
      if (!url) {
        drop();
        continue;
      }
      placements.push({ placeholder, url, ...(target ? { target } : {}) });
    }
  } finally {
    for (const dir of tempDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* 临时候选帧清理失败不影响结果 */
      }
    }
  }

  return {
    article: placeFrameImages(article, placements),
    count: placements.filter((placement) => Boolean(placement.url)).length,
    dropped,
  };
}
