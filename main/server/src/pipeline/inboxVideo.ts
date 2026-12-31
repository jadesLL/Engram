import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { DATA_DIR } from '../config.js';
import type { AgentConfig } from '../assistant/config.js';
import type { ResolvedAgentEndpoint } from '../assistant/nativeConfig.js';
import { safeJoin, notifySyncChange } from '../lib/vault.js';
import { emit } from '../lib/events.js';
import { noteAppWrite } from '../lib/appWrites.js';
import { isInboxPath, stemOf } from '../lib/brainPaths.js';
import {
  ModelOutputTruncatedError,
  completeText,
  streamText,
  type ChatContentPart,
  type ChatMessage,
} from '../lib/modelClient.js';
import { completeVideo } from '../lib/videoModelClient.js';
import {
  getVideoConfig,
  resolveEffectiveVideoModel,
  videoConfigHint,
  VIDEO_DOUYIN_BROWSER,
  VIDEO_QUALITY,
  type VideoConfig,
} from '../lib/videoConfig.js';
import {
  getInboxDistillConfig,
  inboxEditorCandidates,
  type BilibiliVideoStrategy,
} from '../lib/inboxConfig.js';
import { getSpeechAsrConfig, type SpeechAsrConfig } from '../lib/speechAsr.js';
import { transcribeWithAsr } from '../lib/speechAsrClient.js';
import type { ResolvedVideoModel } from '../lib/videoModel.js';
import {
  captureDouyinPost,
  fetchBilibiliSubtitle,
  parseVideoLinkMarkdown,
  prepareBilibiliMedia,
  resolveVideoLink,
  type BilibiliSubtitle,
  type PreparedImagePost,
  type PreparedVideo,
  type VideoLinkInfo,
} from '../lib/videoLink.js';
import { savePageAsset } from '../lib/pageAssets.js';
import { ensureFfmpeg, installedFfmpegPath } from '../lib/ffmpegRuntime.js';
import { formatFrameTimestamp, parseFramePlaceholders, parseFrameTimestamp, replaceFramePlaceholders } from '../lib/videoFrames.js';
import { alignAndReplaceFrames } from '../lib/videoImageAlign.js';
import { extractTimepoints, normalizeArticle } from '../lib/videoArticle.js';
import { type EditorCandidate } from '../lib/editorModel.js';
import { derivedPathsForVideoLink } from '../lib/inboxDerived.js';
import {
  isVideoLinkPlaceholder,
  suggestCoreTitle,
  writeInboxMarkdown,
  type InboxStreamEvent,
} from './inboxConvert.js';

/**
 * 收集箱「视频链接 → 提炼」的管线（jobs.ts 的视频分支入口）。
 *
 * 归一化两种来源：
 *  1) 视频链接占位稿（frontmatter 类型: video-link）：B站走 API + 合并 mp4 下载；
 *     抖音优先走服务端接口（无需浏览器），失败时按 config.douyinBrowser 降级本机浏览器；
 *  2) 用户直接拖进来的音视频原件：直接用 safeJoin 读原件，不复制、不改动。
 *
 * 媒体以 data URL（video_url 内容块）内联发给配置的 OpenAI 兼容视频模型。
 * 两段式：视频/图文先由视频模型产出「观看笔记」（只记录、不成文），再交给文本模型
 * 写成文章；B站 CC 字幕本身就是文本证据，直接进文本模型，不经过视频模型。
 * 正文产物与文本转换完全一致地写在 收集箱/转换结果/（入库流程复用 inboxConvert）。
 * 临时下载的媒体只属于本次任务，finally 里清理；原件永不改动。
 *
 * 进度阶段固定为：解析链接 → 获取视频 → 准备请求 → 视频理解 → 文章成文 → 提炼文件名 → 写入结果。
 */

/** 内联上限默认 90MB：视频要 base64 进请求体，太大既慢又容易被网关拒绝 */
const VIDEO_INLINE_DEFAULT_MB = 90;

/**
 * 单次模型请求的请求体预算默认 50MB（与 DashScope 单个 data-uri 上限同口径）。
 * 这是 base64 编码后的 JSON 请求体大小，不是原始视频大小：50MB 的 720P 视频
 * base64 后约 67MB，会被网关直接按 413 / data-uri 超限拒绝。
 */
const VIDEO_REQUEST_DEFAULT_MB = 50;

/** 请求体里除媒体外的 JSON 结构、提示词与元信息预留（字节） */
const VIDEO_REQUEST_RESERVE_BYTES = 512 * 1024;

/** 分段时给关键帧对齐留的余量：按内联预算的 80% 估算每段 */
const VIDEO_SEGMENT_BUDGET_RATIO = 0.8;

/** 长视频分段观看：每段 8 分钟（480 秒），超过 10 分钟或超内联预算且装有 ffmpeg 时自动分段 */
const LONG_VIDEO_SPLIT_THRESHOLD_SEC = 600;
const LONG_VIDEO_SEGMENT_SEC = 480;
/** 分段最短时长（秒）：再小就会把一次观看拆成过多请求 */
const LONG_VIDEO_SEGMENT_MIN_SEC = 30;

/** 文本模型成文的输出上限：与收集箱文档转换同口径（模型拒绝更大预算时 completeText 会自动退到 8192 重试） */
const ARTICLE_MAX_TOKENS = 32_768;

/**
 * 观看笔记的输出上限：视频模型的 reasoning 也占预算，原来的 4096 在 5 分钟视频上
 * 会写到一半就被截断（实测 finish_reason=length，内容约 4k tokens）。
 * 给足预算；网关拒绝时 completeText 会自动退到 8192 重试。
 */
const NOTES_MAX_TOKENS = 32_768;

/** 与 modelClient 的 ChatContentPart 对齐：视频输入是厂商扩展（video_url） */
export interface VideoConvertOptions {
  signal?: AbortSignal;
  onProgress?: (stage: string, detail?: string) => void;
  /** 可选：接收视频理解与文章成文的流式过程事件 */
  onStreamEvent?: (event: InboxStreamEvent) => void;
  /** 仅供测试注入模型请求 */
  fetchImpl?: typeof fetch;
  /** 测试/调用方显式指定开关；缺省读设置里的 video_config */
  config?: VideoConfig;
  /** 测试/调用方显式指定模型；缺省从 dsh 的模型配置里解析（lib/videoModel.ts） */
  model?: ResolvedVideoModel;
  /** 测试/调用方显式指定成文模型；缺省跟随内置 Agent 控制台默认模型 */
  editor?: AgentConfig;
  /** 测试/调用方显式指定成文候选链（按顺序尝试） */
  editors?: AgentConfig[];
  /** 测试注入：截图资产父项 id / ffmpeg 路径 / 是否允许下载运行时 */
  assetParentId?: string;
  ffmpegPath?: string;
  downloadFfmpeg?: boolean;
  /** 测试注入：图-文对齐选择（默认调视频模型） */
  frameChooser?: (parts: ChatContentPart[]) => Promise<string>;
  /** 可选覆盖：B站字幕/画面策略（缺省读 inbox_distill_config.bilibiliStrategy） */
  bilibiliStrategy?: BilibiliVideoStrategy;
  /** 可选注入（测试/覆盖）：专用 ASR 配置，null 表示禁用 ASR 走视频模型 */
  asrConfig?: SpeechAsrConfig | null;
}

export interface VideoConvertResult {
  derivedPath: string;
  chars: number;
  model: string;
  /** 这次提炼的证据来源：CC 字幕 / 视频画面 / 图文多图 / 本地原件 / 专用语音转写 */
  source: 'subtitle' | 'video' | 'images' | 'upload' | 'asr';
  media: { bytes: number; durationSec: number; platform: string; images?: number };
  /** 本次产物里的配图数量（封面 + 关键帧 + 图文原图） */
  images: number;
}

function formatBytes(value: number): string {
  const bytes = Number(value) || 0;
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
  return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}

function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  if (hours > 0) return hours + ' 小时 ' + minutes + ' 分 ' + rest + ' 秒';
  return minutes + ' 分 ' + rest + ' 秒';
}

function platformLabel(platform: string): string {
  if (platform === 'bilibili') return 'B站';
  if (platform === 'douyin') return '抖音';
  if (platform === 'upload') return '本地视频';
  return String(platform || '视频');
}

function qualityText(quality: number): string {
  if (quality === 64) return '720P';
  if (quality === 32) return '480P';
  return '360P';
}

/** 音视频扩展名 → data URL 的 MIME；未知扩展名按 video/mp4 兜底（capability 已拦住非音视频） */
const VIDEO_MIME_BY_EXT: Record<string, string> = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo',
  flv: 'video/x-flv',
  wmv: 'video/x-ms-wmv',
  '3gp': 'video/3gpp',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  amr: 'audio/amr',
};

/** 文件名/路径 → 媒体 MIME（单测钉住 data URL 的类型，避免网关因 MIME 不符拒收） */
export function videoMime(fileNameOrPath: string): string {
  const ext = (String(fileNameOrPath || '').split('.').pop() || '').toLowerCase();
  return VIDEO_MIME_BY_EXT[ext] || 'video/mp4';
}

/** 内联上限（字节）；默认 90MB，VIDEO_INLINE_MB 可覆盖（非法值回退默认） */
export function videoInlineLimitBytes(env: Record<string, string | undefined> = process.env): number {
  const raw = Number(env.VIDEO_INLINE_MB);
  const mb = Number.isFinite(raw) && raw > 0 ? raw : VIDEO_INLINE_DEFAULT_MB;
  return Math.floor(mb * 1024 * 1024);
}

/** 单次模型请求的请求体预算（字节，base64 后的 JSON）：默认 50MB，VIDEO_REQUEST_MB 可覆盖 */
export function videoRequestLimitBytes(env: Record<string, string | undefined> = process.env): number {
  const raw = Number(env.VIDEO_REQUEST_MB);
  const mb = Number.isFinite(raw) && raw > 0 ? raw : VIDEO_REQUEST_DEFAULT_MB;
  return Math.floor(mb * 1024 * 1024);
}

/** data URL（base64）在 JSON 请求体里的字节数：原始媒体 ×4/3 + data URL 前缀 */
export function base64DataUrlBytes(rawBytes: number, mime = 'video/mp4'): number {
  const bytes = Math.max(0, Math.ceil(Number(rawBytes) || 0));
  return Math.ceil(bytes / 3) * 4 + 'data:'.length + String(mime || 'video/mp4').length + ';base64,'.length;
}

/**
 * 内联媒体的原始字节预算：请求体预算扣掉 JSON/提示词预留后，按 base64 的 4/3 膨胀反推，
 * 再受 VIDEO_INLINE_MB 的原始大小硬上限约束。
 *
 * 以前只看原始大小（90MB），50MB 的 720P 视频 base64 后约 67MB，网关会直接 413；
 * 现在默认请求体 50MB → 原始预算约 35.5MB，B 站 720P（50MB）会自动降到 480P（约 19MB）。
 */
export function videoInlineBudgetBytes(env: Record<string, string | undefined> = process.env): number {
  const requestLimit = videoRequestLimitBytes(env);
  const hardLimit = videoInlineLimitBytes(env);
  // 再扣 1KB 给 data URL 前缀与 base64 按 4 字节向上取整的误差
  const byRequest = Math.floor(Math.max(0, requestLimit - VIDEO_REQUEST_RESERVE_BYTES - 1024) * 3 / 4);
  return Math.max(1, Math.min(hardLimit, byRequest));
}

/** 媒体超过内联预算时抛可操作的中文错误（jobs 直接把它展示给用户） */
export function assertVideoInlineable(bytes: number, limitBytes: number = videoInlineBudgetBytes()): void {
  const size = Number(bytes) || 0;
  if (size <= limitBytes) return;
  const requestBytes = base64DataUrlBytes(size);
  throw new Error(
    '音视频文件 ' + formatBytes(size) + ' 超过内联上限 ' + formatBytes(limitBytes) +
      '（base64 编码后单次模型请求约 ' + formatBytes(requestBytes) + '，网关会按请求体大小拒绝）。' +
      '请缩短视频时长、把 B站清晰度调到 360P，或先截取片段再拖进来'
  );
}

/**
 * 模型网关是否因为「请求体太大」拒绝了这次内联请求：
 * 覆盖本项目的 413 错误、nginx 的 Request Entity Too Large、以及 DashScope 的
 * 「Exceeded limit on max bytes per data-uri item」。
 */
export function isMediaPayloadTooLargeError(error: unknown): boolean {
  const message = String((error as any)?.message || error || '');
  return /模型请求失败（413）|Request Entity Too Large|Payload Too Large|payload too large|max bytes per data-uri|data-uri item/i.test(message);
}

/**
 * 按内联预算估算每段时长（秒）：文件不超过预算时沿用默认 8 分钟；
 * 超过预算时按「总时长 × 目标段大小 / 总字节」反推，并留 20% 余量给关键帧对齐。
 */
export function videoSegmentSeconds(
  bytes: number,
  durationSec: number,
  budgetBytes: number,
  defaultSec: number = LONG_VIDEO_SEGMENT_SEC,
): number {
  const total = Math.max(0, Number(bytes) || 0);
  const duration = Math.max(0, Number(durationSec) || 0);
  const budget = Math.max(1, Number(budgetBytes) || 1);
  if (!duration || total <= budget) return defaultSec;
  const target = Math.max(1, Math.floor(budget * VIDEO_SEGMENT_BUDGET_RATIO));
  const seconds = Math.floor((duration * target) / total);
  return Math.max(LONG_VIDEO_SEGMENT_MIN_SEC, Math.min(defaultSec, seconds));
}

/**
 * 观看笔记的公共骨架：视频与图文两条通道都只「记录素材」，不成文。
 *
 * 成文交给文本模型（见 ARTICLE_SYSTEM_PROMPT）：视频模型擅长看画面、听口播，
 * 但一边看一边排版会把内容压成条目；先记全，再让文本模型按主题重组。
 */
function notesPrompt(intro: string, requirements: string[]): string {
  return [
    intro,
    '你的任务不是写文章，也不是写总结，而是把素材里真实出现的信息尽可能完整、高保真地记成「观看笔记」，供编辑后续成文。',
    '',
    '记录要求：',
    ...requirements.map((line) => '- ' + line),
    '- 按内容主题分块记录，每块用 [mm:ss] 标注起始时间；同一主题跨多个时间段就合并到一块，不要写成分镜脚本。',
    '- 每块写清：这一段的主张、机制、论证、操作步骤或例子；画面里出现的证据（演示的关键状态、图表、代码、板书、字幕、产品/型号、界面读数）；数字、单位、参数、结论逐字保留；值得原样保留的口播原句放引号里。',
    '- 演示步骤只记与机制/结论/实操相关的关键步骤与状态，不要逐帧复述鼠标晃动；看不清、听不清、没把握的地方标注「（不确定）」，不要用常识补齐。',
    '- 篇幅按素材真实信息密度充分记录（干货密集的长视频不要为了省字数而略写后半段或省略参数细节）；不要写推理过程、不要复述提示词、不要评价、不要写「本视频」「这张图展示了」这类套话。',
    '- 笔记最后单独列一节「## 时间点」：6–12 条 `- [mm:ss] 一句话主题`，均匀覆盖全片主要节点；这些时间点会用于视频导航和截图。',
  ].join('\n');
}

/** 视频画面通道：证据是模型看到/听到的整段视频 */
const VIDEO_NOTES_PROMPT = notesPrompt(
  '你是视频观察员，用户会给一段视频（视频随消息以 video_url 内容块附上）。',
  [
    '覆盖全片：后半段信息少也要记，不要只记前半段。',
    '优先记录能支撑论点的机制、数字、代码/公式、画面证据；单纯的口播寒暄、求关注、重复不要记。',
  ]
);

/** 图文/实况笔记通道：多张图片 + 笔记正文文案就是全部证据 */
const IMAGE_NOTES_PROMPT = notesPrompt(
  '你是图文笔记观察员，用户会发一条图文/实况笔记（多张图片按顺序以 image_url 内容块附上）与笔记文案。',
  [
    '按图片顺序逐张记录（用 [图1][图2] 标注）：图片里的标题、正文、标注文字逐字摘录；图表/表格记清行列含义与关键数字；界面读数、产品/型号、演示步骤一并记下。',
    '结合用户附上的笔记文案，把文案里的正文观点、补充说明、地点、话题标签一并记清；最后单列「## 图片清单」逐张写一句内容。',
  ]
);

/** 成文规范：把观看笔记/字幕/转写写成一篇高信息密度的中文解读文章 */
const ARTICLE_SYSTEM_PROMPT = [
  '你是一位中文内容编辑。用户会给你一份来自视频、音频转写或图文笔记的素材证据与来源信息，你要把它写成一篇给读者看的独立解读文章——读者没看过原视频。',
  '',
  '写作要求：',
  '1. 主题先行：按论点、机制或实操脉络组织，不做流水账式时间轴复述；删掉与主题无关的寒暄、口头禅、求关注和重复。',
  '2. 文章结构：',
  '   - 开头一段导语（80–160 字）：直接交代这条内容讲了什么、核心结论与关键价值。',
  '   - 按实际主题数量分二级标题小节（##）：小标题是具体论点、机制或步骤名，不用「第一部分」；干货密集的教程、技术拆解、访谈应完整保留因果链、步骤、对比条件、代码/公式与原话例证，不要为了精简把细节削平。',
  '   - 「## 关键数据」：把素材里出现的数字、参数、型号、价格、结论集中列出（表格或短条目）；没有就省略这一节。',
  '   - 「## 边界与存疑」：只写素材里明确标注不确定、听不清、看不清或被截断的点；如果素材完整且没有实质存疑，写「无」或从简。',
  '3. 读者没看过视频，因此要保证文章自洽可读；**但严禁借科普名义大段脑补素材里没有讲过的背景知识或结论**。若确有必要解释一个专业术语，最多用括号或半句话点明，且绝不能把补充说明混同为原素材观点。素材未覆盖的部分不要假装完整。',
  '4. 正文禁止出现 [mm:ss]、[00:00] 这类时间戳，也不要写「视频里」「作者说」「画面里」「演示中」「这条视频」——以技术、方案或事件本身为主语。来源信息由系统在文末统一附加，正文不用交代。',
  '5. 配图：',
  '   - 视频证据：在确实需要图示的段落后另起一行写 ![简短图注](frame:MM:SS)；占位必须紧跟它直接说明的那一段，不能集中放到小节末尾，同一节有多张图时按画面出现顺序紧跟对应段落；时间点必须来自观看笔记；最多 6 处；优先原理示意、结构/波形、图表/代码、关键读数；不要给人像/口播画面配图。没有合适的图就不写占位。',
  '   - 图文证据：可在对应段落后另起一行写 ![简短图注](image:N)（N 从 1 开始，对应第 N 张原图）实现图文穿插；未在正文引用的原图由系统附在文末。',
  '6. 语言具体、克制：不要「首先/其次/最后」串词，不要「综上所述」「总而言之」；保留因果链、对比、条件、数字与具体型号。',
  '7. 直接输出 Markdown 正文：一级标题用 #，不要输出 frontmatter、代码块包裹或「以下是文章」之类的前后缀。',
  '8. 篇幅严格跟随素材真实信息密度，不设死上限：短内容精炼呈现，高密度长内容充分展开，不为凑字数重复，也不为凑短而丢细节。',
].join('\n');

export interface VideoPromptMeta {
  title: string;
  author?: string;
  durationSec?: number;
  platform: string;
  link?: string;
  bytes?: number;
}

export interface VideoPromptMedia {
  mime: string;
  base64: string;
}

/**
 * 组装第一段（观看笔记）的消息（纯函数，单测钉住提示词结构与 data URL 格式）。
 *
 * 返回 [system, user]：system 是观看笔记规范，user 是「视频信息 + 视频随消息附上」
 * 文本块与 video_url 媒体块。completeVideo 只接受 user 内容块，因此调用方会把
 * system 文本作为第一个 text 块一起发出（见 videoRequestParts）。
 */

/** 视频/图文/字幕三条通道共用的元信息段 */
function metaBlock(meta: VideoPromptMeta): string[] {
  const lines: string[] = ['视频信息：'];
  lines.push('- 标题：' + (String(meta.title || '').trim() || '未命名视频'));
  if (meta.author) lines.push('- 作者：' + meta.author);
  if (Number(meta.durationSec) > 0) lines.push('- 时长：' + formatDuration(Number(meta.durationSec)));
  lines.push('- 平台：' + platformLabel(meta.platform));
  if (meta.link) lines.push('- 链接：' + meta.link);
  if (Number(meta.bytes) > 0) lines.push('- 媒体大小：' + formatBytes(Number(meta.bytes)));
  lines.push('');
  return lines;
}

export function buildVideoMessages(meta: VideoPromptMeta, media: VideoPromptMedia): ChatMessage[] {
  const lines = metaBlock(meta);
  lines.push('视频随消息附上：请按系统要求输出观看笔记。');
  const dataUrl = 'data:' + (String(media.mime || '').trim() || 'video/mp4') + ';base64,' + String(media.base64 || '');
  return [
    { role: 'system', content: VIDEO_NOTES_PROMPT },
    {
      role: 'user',
      content: [
        { type: 'text', text: lines.join('\n') },
        { type: 'video_url', video_url: { url: dataUrl } },
      ],
    },
  ];
}

/** 成文证据：视频/图文的观看笔记、B站 CC 字幕原文，或专用 ASR 语音转写稿 */
export interface ArticleEvidence {
  kind: 'video' | 'images' | 'subtitle' | 'asr';
  text: string;
  /** 图文笔记的图片数量（仅 kind=images） */
  images?: number;
  /** 观看笔记是否因输出上限被截断（须明确告知编辑在「边界与存疑」里声明） */
  truncated?: boolean;
}

/** 成文请求的消息：system 是文章规范，user 是来源信息 + 证据全文 */
export function buildArticleMessages(meta: VideoPromptMeta, evidence: ArticleEvidence): ChatMessage[] {
  const lines = metaBlock(meta);
  const label =
    evidence.kind === 'subtitle'
      ? 'B站 CC 字幕（只有口播文字，没有画面：不要描述画面、表情或演示步骤；注意自动字幕常有同音错别字与专有名词识别误差，请结合标题与上下文审慎校对，拿不准的标进「边界与存疑」）'
      : evidence.kind === 'asr'
        ? '音频语音转写稿（只有口播文字，没有画面：不要描述画面；注意口播转写可能存在同音词误差与断句不准，请结合主题校对并按议题结构化整理，拿不准的标进「边界与存疑」）'
        : evidence.kind === 'images'
          ? '图文/实况笔记（' + (evidence.images || 0) + ' 张图片 + 文案，以下是逐图观看笔记）'
          : '视频画面与口播（以下是观看笔记）';
  lines.push('证据类型：' + label);
  if (evidence.kind !== 'video') {
    lines.push('这份证据没有视频关键帧：不要写 frame:MM:SS 占位。');
  }
  if (evidence.kind === 'images' && (evidence.images || 0) > 0) {
    lines.push('可在对应段落后写 ![简短图注](image:1) 到 ![简短图注](image:' + evidence.images + ') 穿插原图（未引用的原图会自动附在文末）。');
  }
  if (evidence.truncated) {
    lines.push('重要提示：下方观看笔记在生成时达到输出上限被截断，可能缺少后半段内容；请只根据已有记录写作，并务必在「## 边界与存疑」里注明「原素材较长，观看笔记在后半段被截断，本文仅覆盖已记录部分」。');
  }
  lines.push('');
  lines.push(
    evidence.kind === 'subtitle'
      ? '--- 字幕全文 ---'
      : evidence.kind === 'asr'
        ? '--- 语音转写全文 ---'
        : '--- 观看笔记 ---'
  );
  lines.push(evidence.text.trim());
  lines.push('--- 结束 ---');
  lines.push('');
  lines.push('请按系统要求写成一篇中文解读文章。');
  return [
    { role: 'system', content: ARTICLE_SYSTEM_PROMPT },
    { role: 'user', content: lines.join('\n') },
  ];
}

/** 图文/实况通道的消息：多张图片按顺序以 image_url 内容块附上，并带上完整的笔记正文文案 */
export function buildImageMessages(
  meta: VideoPromptMeta,
  images: { mime: string; base64: string }[],
  description = ''
): ChatMessage[] {
  const lines = metaBlock(meta);
  const cleanDesc = String(description || '').trim();
  if (cleanDesc) {
    lines.push('--- 笔记正文文案 ---');
    lines.push(cleanDesc.slice(0, 8000));
    lines.push('--- 文案结束 ---');
    lines.push('');
  }
  lines.push('这是图文/实况笔记，共 ' + images.length + ' 张图片，按顺序随消息附上：请结合文案与所有图片按系统要求输出观看笔记。');
  const parts: ChatContentPart[] = [{ type: 'text', text: lines.join('\n') }];
  for (const image of images) {
    const mime = String(image.mime || '').trim() || 'image/jpeg';
    parts.push({ type: 'image_url', image_url: { url: 'data:' + mime + ';base64,' + String(image.base64 || '') } });
  }
  return [
    { role: 'system', content: IMAGE_NOTES_PROMPT },
    { role: 'user', content: parts },
  ];
}

/** 把 [system, user] 摊平成 completeVideo 需要的 user 内容块（system 作为首个 text 块；纯文本通道也包成 text 块） */
function videoRequestParts(messages: ChatMessage[]): ChatContentPart[] {
  const parts: ChatContentPart[] = [];
  const system = messages[0]?.content;
  if (typeof system === 'string' && system.trim()) parts.push({ type: 'text', text: system });
  const user = messages[1]?.content;
  if (typeof user === 'string') {
    if (user.trim()) parts.push({ type: 'text', text: user });
  } else if (Array.isArray(user)) {
    parts.push(...user);
  }
  return parts;
}

/**
 * 第二段：把观看笔记写成文章。
 *
 * 候选链按顺序尝试：调用方显式指定的模型 → 控制台默认模型 → 旧版 agent_config；
 * 全部失败时回退到已经配置好的视频模型跑纯文本请求——视频链路本身要求视频模型可用，
 * 所以这个回退能保证「两段式」不会因为少配一个 Key 而整条失败。
 */
async function completeArticle(
  messages: ChatMessage[],
  options: {
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
    candidates?: EditorCandidate[];
    videoModel: ResolvedVideoModel;
    onProgress?: (stage: string, detail?: string) => void;
    onStreamEvent?: (event: InboxStreamEvent) => void;
  }
): Promise<{ text: string; model: string }> {
  const request = {
    maxTokens: ARTICLE_MAX_TOKENS,
    temperature: 0.5,
    signal: options.signal,
    fetchImpl: options.fetchImpl,
  };
  const stream = options.onStreamEvent;
  const runStreamed = async <T>(
    fn: (callbacks: { onDelta?: (text: string) => void; onReasoningDelta?: (text: string) => void }) => Promise<T>
  ): Promise<T> => {
    if (!stream) return fn({});
    let reasoningStartAt = 0;
    const closeReasoning = () => {
      if (!reasoningStartAt) return;
      const ms = Math.max(1, Date.now() - reasoningStartAt);
      reasoningStartAt = 0;
      stream({ kind: 'reasoning-end', ms });
    };
    try {
      return await fn({
        onReasoningDelta: (text) => {
          if (!reasoningStartAt) reasoningStartAt = Date.now();
          stream({ kind: 'reasoning-delta', text });
        },
        onDelta: (text) => {
          closeReasoning();
          stream({ kind: 'text-delta', text });
        },
      });
    } finally {
      closeReasoning();
    }
  };
  let lastError: unknown;
  for (const candidate of options.candidates || []) {
    options.signal?.throwIfAborted();
    try {
      return await runStreamed(({ onDelta, onReasoningDelta }) => (
        stream
          ? streamText(messages, { ...request, config: candidate.config, onDelta, onReasoningDelta })
          : completeText(messages, { ...request, config: candidate.config })
      ));
    } catch (error) {
      options.signal?.throwIfAborted();
      lastError = error;
      const detail = `${candidate.label}（${candidate.config.model || '未命名模型'}）不可用，换下一个模型`;
      options.onProgress?.('文章成文', detail);
      if (stream) {
        stream({ kind: 'segment-end' });
        stream({ kind: 'note', text: detail });
        stream({ kind: 'segment-start', label: '文章成文' });
      }
    }
  }
  // 回退走视频模型时沿用它的输出预算：不同网关对 max_tokens 上限口径不一，不硬抬到 8192
  try {
    return await runStreamed(({ onDelta, onReasoningDelta }) => completeVideo(videoRequestParts(messages), {
      signal: options.signal,
      fetchImpl: options.fetchImpl,
      model: options.videoModel,
      onDelta,
      onReasoningDelta,
    }));
  } catch (error) {
    options.signal?.throwIfAborted();
    throw lastError || error;
  }
}

/** 产物 frontmatter：把「这条纪要依据什么、媒体从哪来」写清楚（入库后仍保留） */
function videoFrontmatter(input: {
  source: VideoConvertResult['source'];
  platform: string;
  info: VideoLinkInfo | null;
  prepared: PreparedVideo | null;
  imagePost: PreparedImagePost | null;
  subtitle: BilibiliSubtitle | null;
}): Record<string, string> {
  const sourceLabel =
    input.source === 'subtitle'
      ? 'B站CC字幕'
      : input.source === 'images'
        ? '图文多图'
        : input.source === 'asr'
          ? '专用语音转写'
          : input.source === 'upload'
            ? '本地音视频'
            : '视频画面';
  const author = input.imagePost?.author || input.prepared?.author || input.info?.author || '';
  const fields: Record<string, string> = {
    视频平台: input.platform,
    提炼依据: sourceLabel,
  };
  if (author) fields.视频作者 = author;
  if (input.info?.durationSec) fields.视频时长 = formatDuration(input.info.durationSec);
  if (input.info?.link) fields.视频链接 = input.info.link;
  const coverUrl = input.imagePost?.coverUrl || input.prepared?.coverUrl || input.info?.coverUrl;
  if (coverUrl) fields.封面链接 = coverUrl;
  if (input.prepared?.qualityLabel) fields.媒体清晰度 = input.prepared.qualityLabel;
  if (input.prepared?.fetchVia) fields.抓取方式 = input.prepared.fetchVia;
  if (input.subtitle?.lang) fields.字幕语言 = input.subtitle.lang;
  if (input.imagePost?.images.length) fields.图片数量 = String(input.imagePost.images.length);
  return fields;
}

/** 下载封面/配图时用的浏览器 UA（抖音、B站都按 UA 限流） */
const IMAGE_BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const IMAGE_FETCH_MAX_BYTES = 12 * 1024 * 1024;

function imageExtFrom(url: string, contentType: string): string {
  const fromType: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/avif': 'avif',
  };
  const byType = fromType[String(contentType || '').split(';')[0].trim().toLowerCase()];
  if (byType) return byType;
  try {
    const ext = (new URL(url).pathname.split('.').pop() || '').toLowerCase();
    if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif'].includes(ext)) return ext === 'jpeg' ? 'jpg' : ext;
  } catch {
    /* 非法 URL 交给调用方兜底 */
  }
  return 'jpg';
}

function refererForPlatform(platform: string): string {
  if (platform === 'douyin') return 'https://www.douyin.com/';
  if (platform === 'bilibili') return 'https://www.bilibili.com/';
  return '';
}

/** 外部图片 CDN 偶尔不响应：给单张封面/原图下载一个上限，别让整个任务卡住 */
function imageFetchSignal(signal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(20_000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** 下载一张封面/原图；失败返回 null（配图是增强项，不阻塞文章） */
async function fetchImageBuffer(
  rawUrl: string,
  fetchImpl: typeof fetch,
  referer: string,
  signal?: AbortSignal
): Promise<{ buffer: Buffer; ext: string } | null> {
  let url = String(rawUrl || '').trim();
  if (!url) return null;
  if (url.startsWith('//')) url = 'https:' + url;
  const data = /^data:image\/([a-z0-9.+-]+);base64,(.+)$/i.exec(url);
  if (data) {
    try {
      const buffer = Buffer.from(data[2], 'base64');
      if (!buffer.length || buffer.length > IMAGE_FETCH_MAX_BYTES) return null;
      const ext = data[1].toLowerCase() === 'jpeg' ? 'jpg' : data[1].toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg';
      return { buffer, ext };
    } catch {
      return null;
    }
  }
  try {
    const response = await fetchImpl(url, {
      redirect: 'follow',
      signal: imageFetchSignal(signal),
      headers: {
        'user-agent': IMAGE_BROWSER_UA,
        ...(referer ? { referer } : {}),
      },
    });
    if (!response.ok) return null;
    const total = Number(response.headers.get('content-length')) || 0;
    if (total > IMAGE_FETCH_MAX_BYTES) return null;
    const buffer = Buffer.from(await response.arrayBuffer());
    if (!buffer.length || buffer.length > IMAGE_FETCH_MAX_BYTES) return null;
    return { buffer, ext: imageExtFrom(url, response.headers.get('content-type') || '') };
  } catch (error: any) {
    if (signal?.aborted) throw error;
    return null;
  }
}

/** 把封面存成父项资产；返回正文里该写的 /media URL */
async function saveCoverImage(options: {
  parentId: string;
  coverUrl?: string;
  platform: string;
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
  onProgress?: (stage: string, detail?: string) => void;
}): Promise<{ url: string; bytes: number } | null> {
  const url = String(options.coverUrl || '').trim();
  if (!url) return null;
  options.onProgress?.('配图', '下载封面');
  const image = await fetchImageBuffer(url, options.fetchImpl, refererForPlatform(options.platform), options.signal);
  if (!image) {
    options.onProgress?.('配图', '封面下载失败，跳过');
    return null;
  }
  try {
    const asset = savePageAsset(options.parentId, 'cover.' + image.ext, image.buffer, { sourceUrl: url });
    options.onProgress?.('配图', '封面已插入');
    return { url: asset.url, bytes: image.buffer.length };
  } catch (error: any) {
    options.onProgress?.('配图', '封面写入失败：' + (error?.message || String(error)));
    return null;
  }
}

/** 图文笔记原图：已经从抖音下载到临时目录，按顺序存成资产 */
function saveImagePostAssets(
  post: PreparedImagePost,
  parentId: string,
  onProgress?: (stage: string, detail?: string) => void
): string[] {
  const urls: string[] = [];
  for (let index = 0; index < post.images.length; index += 1) {
    const image = post.images[index];
    try {
      const buffer = fs.readFileSync(image.path);
      const ext = (image.mime.split('/').pop() || 'jpg').replace('jpeg', 'jpg').replace(/[^a-z0-9]/gi, '') || 'jpg';
      const asset = savePageAsset(
        parentId,
        `image-${String(index + 1).padStart(2, '0')}.${ext}`,
        buffer,
        post.link ? { sourceUrl: post.link } : {}
      );
      urls.push(asset.url);
    } catch {
      /* 单张存不进去不影响其它图 */
    }
  }
  if (urls.length) onProgress?.('配图', `已归档 ${urls.length}/${post.images.length} 张原图`);
  return urls;
}

/**
 * 把成文里的 `frame:MM:SS` 占位换成真实截图。
 * 抽帧后先让视频模型对照“占位前那段文字”选最匹配的候选帧；没装 ffmpeg / 抽帧失败 /
 * 证据不是视频 / 模型判断都不匹配时，占位直接删掉，不把错图或破图留给用户。
 */
async function replaceVideoFramePlaceholders(
  article: string,
  options: {
    video: PreparedVideo | null;
    parentId: string;
    ffmpegPath?: string;
    downloadFfmpeg?: boolean;
    link?: string;
    model?: ResolvedVideoModel;
    noteTimepoints?: number[];
    frameChooser?: (parts: ChatContentPart[]) => Promise<string>;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
    onProgress?: (stage: string, detail?: string) => void;
  }
): Promise<{ article: string; count: number }> {
  const placeholders = parseFramePlaceholders(article);
  if (!placeholders.length) return { article, count: 0 };
  const drop = () => replaceFramePlaceholders(article, () => null).markdown;
  if (!options.video || !/^video\//i.test(options.video.mime)) {
    options.onProgress?.('配图', '这份证据没有视频画面，跳过关键帧');
    return { article: drop(), count: 0 };
  }
  const ffmpeg = options.ffmpegPath || installedFfmpegPath() || await ensureFfmpeg({
    signal: options.signal,
    onProgress: options.onProgress,
    download: options.downloadFfmpeg,
  });
  if (!ffmpeg) {
    options.onProgress?.('配图', '截图工具不可用，本次只放封面');
    return { article: drop(), count: 0 };
  }
  const choose = options.frameChooser || (async (parts: ChatContentPart[]) => {
    const result = await completeVideo(parts, {
      signal: options.signal,
      fetchImpl: options.fetchImpl,
      model: options.model,
      maxTokens: 2048,
      timeoutMs: 90_000,
    });
    return result.text;
  });
  try {
    const aligned = await alignAndReplaceFrames({
      article,
      video: {
        path: options.video.path,
        durationSec: options.video.durationSec,
        mime: options.video.mime,
        ...(options.link ? { link: options.link } : {}),
      },
      ffmpegPath: ffmpeg,
      noteTimepoints: options.noteTimepoints,
      saveFrame: (frame) => {
        try {
          const name = 'frame-' + formatFrameTimestamp(frame.seconds).replace(/:/g, '-') + '.jpg';
          const asset = savePageAsset(options.parentId, name, fs.readFileSync(frame.path), {
            ...(options.link ? { sourceUrl: `${options.link}#t=${Math.round(frame.seconds)}` } : {}),
          });
          return asset.url;
        } catch {
          return null;
        }
      },
      choose,
      signal: options.signal,
      onProgress: options.onProgress,
    });
    if (aligned.count) options.onProgress?.('配图', `已插入 ${aligned.count} 张关键帧`);
    else options.onProgress?.('配图', '没有可用的关键帧，只保留封面');
    if (aligned.dropped) options.onProgress?.('配图', `有 ${aligned.dropped} 张候选被判定与段落不匹配，已移除`);
    return { article: aligned.article, count: aligned.count };
  } catch (error: any) {
    options.signal?.throwIfAborted();
    options.onProgress?.('配图', '配图对齐失败，移除未确认的截图：' + (error?.message || String(error)));
    return { article: drop(), count: 0 };
  }
}

/** 专用 ASR 切片时长（秒）：2.5 分钟一段，满足常见转写接口的单次大小与超时限制 */
const ASR_SEGMENT_SEC = 150;
const ASR_DIRECT_WAV_LIMIT = 15 * 1024 * 1024;

/** 把单段观看笔记里的 `[mm:ss]` / `[hh:mm:ss]` 时间戳整体平移 offsetSec 秒（纯函数，单测直打） */
export function shiftNoteTimestamps(notes: string, offsetSec: number): string {
  const offset = Math.max(0, Math.round(Number(offsetSec) || 0));
  if (!offset) return String(notes || '');
  return String(notes || '').replace(
    /\[(\d{1,3}:\d{2}(?::\d{2})?)(?:\s*[-–—]\s*(\d{1,3}:\d{2}(?::\d{2})?))?\]/g,
    (full, startRaw: string, endRaw?: string) => {
      const start = parseFrameTimestamp(startRaw);
      if (start === null) return full;
      const shiftedStart = formatFrameTimestamp(start + offset);
      if (!endRaw) return `[${shiftedStart}]`;
      const end = parseFrameTimestamp(endRaw);
      if (end === null) return `[${shiftedStart}]`;
      return `[${shiftedStart}]-[${formatFrameTimestamp(end + offset)}]`;
    },
  );
}

function runFfmpegArgs(ffmpegPath: string, args: string[], signal?: AbortSignal, timeoutMs = 120_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error('ffmpeg 处理超时'));
    }, timeoutMs);
    const onAbort = () => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error('任务已取消'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 2048) stderr += String(chunk);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `ffmpeg 退出码 ${code}`));
    });
  });
}

/** 用 ffmpeg `-c copy` 按固定时长切分长视频，返回按时间顺序排列的分段文件与起始秒偏移 */
async function splitVideoIntoSegments(
  ffmpegPath: string,
  videoPath: string,
  destDir: string,
  segmentSec: number,
  signal?: AbortSignal,
): Promise<Array<{ path: string; bytes: number; offsetSec: number }>> {
  fs.mkdirSync(destDir, { recursive: true });
  const pattern = path.join(destDir, 'seg-%03d.mp4');
  await runFfmpegArgs(
    ffmpegPath,
    [
      '-hide_banner',
      '-loglevel', 'error',
      '-i', videoPath,
      '-c', 'copy',
      '-f', 'segment',
      '-segment_time', String(segmentSec),
      '-reset_timestamps', '1',
      pattern,
    ],
    signal,
    180_000,
  );
  const files = fs
    .readdirSync(destDir)
    .filter((name) => /^seg-\d+\.mp4$/.test(name))
    .sort();
  const out: Array<{ path: string; bytes: number; offsetSec: number }> = [];
  for (let i = 0; i < files.length; i += 1) {
    const full = path.join(destDir, files[i]);
    const size = fs.statSync(full).size;
    if (size > 0) out.push({ path: full, bytes: size, offsetSec: i * segmentSec });
  }
  return out;
}

/** 用 ffmpeg 读取媒体时长（本地视频没有时长元数据时用于估算分段长度）；读不到返回 0 */
function probeMediaDurationSec(ffmpegPath: string, filePath: string, signal?: AbortSignal): Promise<number> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (value: number) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = () => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      finish(0);
    };
    const child = spawn(ffmpegPath, ['-hide_banner', '-i', filePath], {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      finish(0);
    }, 30_000);
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 32_000) stderr += String(chunk);
    });
    child.on('error', () => finish(0));
    child.on('close', () => {
      const matched = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
      finish(
        matched
          ? Number(matched[1]) * 3600 + Number(matched[2]) * 60 + Number(matched[3])
          : 0
      );
    });
  });
}

/**
 * 按内联预算把视频切成多段：先按时长估算每段长度，切完逐段校验体积；
 * 关键帧对齐导致某段仍超预算时，缩短段长重切（最多 3 次）。
 */
async function splitVideoForBudget(
  ffmpegPath: string,
  videoPath: string,
  destDir: string,
  options: { bytes: number; durationSec: number; budgetBytes: number; signal?: AbortSignal }
): Promise<{ segments: Array<{ path: string; bytes: number; offsetSec: number }>; durationSec: number }> {
  const duration = options.durationSec > 0
    ? options.durationSec
    : await probeMediaDurationSec(ffmpegPath, videoPath, options.signal);
  let segmentSec = videoSegmentSeconds(options.bytes, duration, options.budgetBytes);
  let segments: Array<{ path: string; bytes: number; offsetSec: number }> = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    options.signal?.throwIfAborted();
    if (attempt > 0) {
      for (const name of fs.readdirSync(destDir).filter((entry) => /^seg-\d+\.mp4$/.test(entry))) {
        fs.rmSync(path.join(destDir, name), { force: true });
      }
    }
    segments = await splitVideoIntoSegments(ffmpegPath, videoPath, destDir, segmentSec, options.signal);
    if (segments.length >= 2 && segments.every((segment) => segment.bytes <= options.budgetBytes)) {
      break;
    }
    if (segmentSec <= LONG_VIDEO_SEGMENT_MIN_SEC) break;
    segmentSec = Math.max(LONG_VIDEO_SEGMENT_MIN_SEC, Math.floor(segmentSec * 0.6));
  }
  return { segments, durationSec: duration };
}

interface CollectVideoNotesOptions {
  ffmpegPath: string | null;
  filePath: string;
  mime: string;
  bytes: number;
  durationSec: number;
  meta: VideoPromptMeta;
  modelLabel: string;
  budgetBytes: number;
  tempDirs: string[];
  signal?: AbortSignal;
  isPureAudio: boolean;
  onProgress?: (stage: string, detail?: string) => void;
  watch: (messages: ChatMessage[], detail: string) => Promise<{ text: string; model: string }>;
}

interface CollectedVideoNotes {
  text: string;
  model: string;
  mediaBytes: number;
}

/**
 * 把一份本地/已下载媒体交给视频模型看，返回观看笔记。
 *
 * 预算按 base64 后的请求体算（见 videoInlineBudgetBytes）：
 *  - 能一次装下：直接内联发送；
 *  - 装不下或超过 10 分钟：用 ffmpeg 按时长自适应分段，逐段发送并平移时间戳；
 *  - 网关仍按 413 / data-uri 超限拒绝：自动把预算降到 60% 重切重试（最多 3 轮）。
 */
async function collectVideoNotes(options: CollectVideoNotesOptions): Promise<CollectedVideoNotes> {
  const {
    ffmpegPath,
    filePath,
    mime,
    bytes,
    meta,
    modelLabel,
    tempDirs,
    signal,
    isPureAudio,
    onProgress,
    watch,
  } = options;
  let budget = Math.max(1, Number(options.budgetBytes) || 1);
  let duration = Math.max(0, Number(options.durationSec) || 0);
  let payloadError: unknown = null;
  const canSegment = !isPureAudio && Boolean(ffmpegPath);
  const shouldSegment = canSegment && (bytes > budget || duration > LONG_VIDEO_SPLIT_THRESHOLD_SEC);

  const sendSingle = async (): Promise<CollectedVideoNotes> => {
    assertVideoInlineable(bytes, budget);
    onProgress?.(
      '准备请求',
      '编码媒体（' + formatBytes(bytes) + ' · base64 后约 ' + formatBytes(base64DataUrlBytes(bytes, mime)) + '）'
    );
    const buffer = fs.readFileSync(filePath);
    assertVideoInlineable(buffer.length, budget);
    const notes = await watch(
      buildVideoMessages(meta, { mime, base64: buffer.toString('base64') }),
      '提交给 ' + modelLabel + '（' + formatBytes(buffer.length) + ' 视频内联）'
    );
    return { text: notes.text, model: notes.model, mediaBytes: buffer.length };
  };

  if (!shouldSegment) {
    try {
      return await sendSingle();
    } catch (error) {
      if (!canSegment || !isMediaPayloadTooLargeError(error)) throw error;
      payloadError = error;
      onProgress?.('准备请求', '模型网关拒绝了过大的请求体，自动改用更小的分段重试');
      // 这次单段请求已被拒绝：下一轮按「本次实际媒体体积」而不是原预算再降 40%，确保真的变小
      budget = Math.max(1, Math.floor(Math.min(budget, bytes) * 0.6));
    }
  }

  if (canSegment && ffmpegPath) {
    if (!duration) duration = await probeMediaDurationSec(ffmpegPath, filePath, signal);
    let segmentBudget = Math.max(1, budget);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      signal?.throwIfAborted();
      const segDir = path.join(DATA_DIR, 'tmp', 'vseg-' + crypto.randomUUID());
      tempDirs.push(segDir);
      let segments: Array<{ path: string; bytes: number; offsetSec: number }> = [];
      try {
        onProgress?.(
          '准备请求',
          '视频超过单次请求体预算，自动分段理解（每段目标 ≤ ' + formatBytes(segmentBudget) + ' 原始字节）'
        );
        ({ segments } = await splitVideoForBudget(ffmpegPath, filePath, segDir, {
          bytes,
          durationSec: duration,
          budgetBytes: segmentBudget,
          signal,
        }));
      } catch (error) {
        if (signal?.aborted) throw error;
        segments = [];
      }
      if (segments.length >= 2 && segments.every((segment) => segment.bytes <= segmentBudget)) {
        try {
          const allNotes: string[] = [];
          let totalSegBytes = 0;
          let usedModel = '';
          for (let i = 0; i < segments.length; i += 1) {
            signal?.throwIfAborted();
            const segment = segments[i];
            const segmentBuffer = fs.readFileSync(segment.path);
            totalSegBytes += segmentBuffer.length;
            const segmentMeta: VideoPromptMeta = {
              ...meta,
              title:
                meta.title +
                '（第 ' + (i + 1) + '/' + segments.length + ' 段，起始 ' + formatFrameTimestamp(segment.offsetSec) + '）',
              bytes: segmentBuffer.length,
            };
            const rawNote = await watch(
              buildVideoMessages(segmentMeta, { mime: 'video/mp4', base64: segmentBuffer.toString('base64') }),
              '提交给 ' + modelLabel + '（第 ' + (i + 1) + '/' + segments.length + ' 段 · ' + formatBytes(segmentBuffer.length) + '）'
            );
            usedModel = rawNote.model || usedModel;
            allNotes.push(shiftNoteTimestamps(rawNote.text, segment.offsetSec));
          }
          return { text: allNotes.join('\n\n'), model: usedModel, mediaBytes: totalSegBytes };
        } catch (error) {
          if (signal?.aborted) throw error;
          if (!isMediaPayloadTooLargeError(error)) throw error;
          payloadError = error;
        }
      }
      if (attempt === 2) break;
      onProgress?.('准备请求', '当前分段仍超过网关限制，继续缩短分段后重试');
      segmentBudget = Math.max(1, Math.floor(segmentBudget * 0.6));
    }
  }

  // 分段不可用或失败：预算内按单次发送（超预算由 assert 给出可操作报错）
  if (payloadError) throw payloadError;
  if (bytes <= budget) return sendSingle();
  assertVideoInlineable(bytes, budget);
  throw new Error('视频无法分段内联：请缩短视频时长、把 B站清晰度调到 360P，或先截取片段再拖进来');
}

/** 纯音频文件优先走专用 ASR 分段转写：返回带 `[mm:ss]` 时间标注的完整逐字稿，失败/不适用返回 null */
async function tryTranscribeAudioWithAsr(options: {
  audioPath: string;
  mime: string;
  bytes: number;
  asrConfig: SpeechAsrConfig;
  ffmpegPath: string | null;
  tempDir: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  onProgress?: (stage: string, detail?: string) => void;
}): Promise<{ text: string; model: string } | null> {
  const isWav = options.mime === 'audio/wav';
  if (isWav && options.bytes <= ASR_DIRECT_WAV_LIMIT) {
    options.onProgress?.('语音转写', `提交给专用语音识别（${options.asrConfig.model}）`);
    const result = await transcribeWithAsr(fs.readFileSync(options.audioPath), options.asrConfig, {
      signal: options.signal,
      fetchImpl: options.fetchImpl,
      timeoutMs: 120_000,
    });
    return { text: `[00:00] ${result.text}`, model: result.model };
  }
  if (!options.ffmpegPath) return null;

  fs.mkdirSync(options.tempDir, { recursive: true });
  const pattern = path.join(options.tempDir, 'asr-%03d.wav');
  options.onProgress?.('语音转写', '切分音频为 16kHz 单声道 WAV 片段');
  await runFfmpegArgs(
    options.ffmpegPath,
    [
      '-hide_banner',
      '-loglevel', 'error',
      '-i', options.audioPath,
      '-vn',
      '-ac', '1',
      '-ar', '16000',
      '-f', 'segment',
      '-segment_time', String(ASR_SEGMENT_SEC),
      '-c:a', 'pcm_s16le',
      pattern,
    ],
    options.signal,
    180_000,
  );
  const files = fs
    .readdirSync(options.tempDir)
    .filter((name) => /^asr-\d+\.wav$/.test(name))
    .sort();
  if (!files.length) return null;

  const pieces: string[] = [];
  let asrModel = options.asrConfig.model;
  for (let i = 0; i < files.length; i += 1) {
    options.signal?.throwIfAborted();
    options.onProgress?.('语音转写', `转写第 ${i + 1}/${files.length} 段（${options.asrConfig.model}）`);
    const wavBuf = fs.readFileSync(path.join(options.tempDir, files[i]));
    if (wavBuf.length <= 44) continue;
    const res = await transcribeWithAsr(wavBuf, options.asrConfig, {
      signal: options.signal,
      fetchImpl: options.fetchImpl,
      timeoutMs: 120_000,
    });
    asrModel = res.model || asrModel;
    const stamp = formatFrameTimestamp(i * ASR_SEGMENT_SEC);
    if (res.text.trim()) pieces.push(`[${stamp}] ${res.text.trim()}`);
  }
  if (!pieces.length) return null;
  return { text: pieces.join('\n'), model: asrModel };
}

/** 删掉同一视频链接的上一代产物（保留刚写的这一份），并通知同步/前端刷新 */
function removeOldDerivedProducts(link: string, keepPath: string): void {
  if (!link.trim()) return;
  for (const oldRel of derivedPathsForVideoLink(link)) {
    if (oldRel === keepPath) continue;
    const abs = safeJoin(oldRel);
    fs.rmSync(abs, { force: true });
    noteAppWrite(abs);
    notifySyncChange('delete', oldRel);
    emit('file-changed', { path: oldRel });
  }
}

/**
 * 提炼一份收集箱视频/图文：视频链接占位稿 → 解析/取内容；音视频原件 → 直接读盘。
 *
 * 三条证据通道（按代价从低到高选）：
 *   1) B站有 CC 字幕：字幕文本直接送模型，不下载整段视频（省流量、更快、网关更少拒）；
 *   2) 抖音图文/实况笔记：下载多图，按 image_url 送给多模态模型；
 *   3) 其余：下载/读取视频，按 video_url 内联（原有路径）。
 * 成功返回产物路径（仍在收集箱，之后按现有「入库」流程处理）。
 */
export async function convertVideoInboxItem(
  relPath: string,
  options: VideoConvertOptions = {}
): Promise<VideoConvertResult> {
  const config = options.config ?? getVideoConfig();
  let model = options.model;
  if (model) {
    const hint = videoConfigHint(config, model);
    if (hint) throw new Error(hint);
  } else {
    const effective = resolveEffectiveVideoModel({ config });
    if (!effective.configured) {
      const hint = videoConfigHint(config);
      throw new Error(hint || '视频理解模型尚未配置');
    }
    model = effective.provider;
  }
  if (!isInboxPath(relPath)) throw new Error('只能提炼收集箱内的音视频文件');
  options.signal?.throwIfAborted();

  const name = path.posix.basename(relPath);
  const inlineLimit = videoInlineBudgetBytes();
  const tempFiles: string[] = [];
  const tempDirs: string[] = [];
  /** 产物图片资产的父项 id：先写进 frontmatter，入库时 syncPageFile 会沿用，图片引用不失效 */
  const assetParentId = options.assetParentId || crypto.randomUUID();
  const distillConfig = getInboxDistillConfig();
  const bilibiliStrategy = options.bilibiliStrategy ?? distillConfig.bilibiliStrategy;
  const editors: EditorCandidate[] = options.editors?.length
    ? options.editors.map((config, index) => ({
        config,
        label: index === 0 ? '指定模型' : `备选模型 ${index + 1}`,
      }))
    : inboxEditorCandidates({ explicit: options.editor });

  try {
    let prepared: PreparedVideo | null = null;
    let imagePost: PreparedImagePost | null = null;
    let subtitle: BilibiliSubtitle | null = null;
    let info: VideoLinkInfo | null = null;

    if (isVideoLinkPlaceholder(relPath)) {
      options.onProgress?.('解析链接', '读取视频链接占位稿');
      const markdown = fs.readFileSync(safeJoin(relPath), 'utf8');
      const parsed = parseVideoLinkMarkdown(markdown);
      if (!parsed) throw new Error('这条视频链接占位稿已损坏：请在收集箱删除后重新粘贴视频链接');
      options.onProgress?.('解析链接', '解析' + platformLabel(parsed.platform) + '视频信息');
      info = await resolveVideoLink(parsed.link, { fetchImpl: options.fetchImpl, signal: options.signal });
      const title = info.title || parsed.title || name;
      options.onProgress?.(
        '解析链接',
        title + (Number(info.durationSec) > 0 ? '（' + formatDuration(info.durationSec) + '）' : '')
      );
      const tempDir = path.join(DATA_DIR, 'tmp');
      fs.mkdirSync(tempDir, { recursive: true });
      const tempPath = path.join(tempDir, 'video-' + crypto.randomUUID() + '.mp4');
      tempFiles.push(tempPath);

      if (info.platform === 'bilibili') {
        if (bilibiliStrategy === 'subtitle-first') {
          options.onProgress?.('获取字幕', '先试 B站 CC 字幕：有字幕就不下载整段视频');
          try {
            subtitle = await fetchBilibiliSubtitle(info, { fetchImpl: options.fetchImpl, signal: options.signal });
          } catch {
            options.signal?.throwIfAborted();
            subtitle = null;
          }
          if (subtitle && subtitle.text.trim().length >= 80) {
            options.onProgress?.('获取字幕', '拿到 CC 字幕（' + subtitle.text.length + ' 字），按字幕提炼');
          } else {
            subtitle = null;
            options.onProgress?.('获取字幕', '没有可用字幕，回退下载视频');
          }
        } else {
          options.onProgress?.('获取视频', '已设为「画面优先」，下载 B站视频（' + qualityText(VIDEO_QUALITY) + '）');
        }
        if (!subtitle) {
          options.onProgress?.('获取视频', '下载 B站视频（' + qualityText(VIDEO_QUALITY) + '）');
          prepared = await prepareBilibiliMedia(info, {
            quality: VIDEO_QUALITY,
            destPath: tempPath,
            signal: options.signal,
            fetchImpl: options.fetchImpl,
            maxBytes: inlineLimit,
            fallbackToLowest: true,
            onPlan: (plan) =>
              options.onProgress?.(
                '预检',
                qualityText(plan.quality) + (plan.size > 0 ? ' · 约 ' + formatBytes(plan.size) : '')
              ),
            onProgress: (received, total) => {
              options.onProgress?.(
                '获取视频',
                '已下载 ' + formatBytes(received) + (total ? ' / ' + formatBytes(total) : '')
              );
            },
          });
        }
      } else {
        const awemeId = info.awemeId || '';
        if (!awemeId) throw new Error('没能从抖音链接解析出视频 id：请重新粘贴视频链接，或改用上传本地视频');
        const imagesDir = path.join(tempDir, 'douyin-images-' + crypto.randomUUID());
        tempDirs.push(imagesDir);
        const post = await captureDouyinPost(awemeId, {
          destPath: tempPath,
          signal: options.signal,
          timeoutMs: 60_000,
          quality: VIDEO_QUALITY,
          maxBytes: inlineLimit,
          imagesDir,
          allowBrowserFallback: VIDEO_DOUYIN_BROWSER,
          fetchImpl: options.fetchImpl,
          onProgress: (stage, detail) => options.onProgress?.(stage, detail || '抓取抖音内容'),
        });
        if (post.kind === 'images') {
          imagePost = post;
        } else {
          prepared = post;
          if (info.title && info.title !== '抖音视频' && prepared.title.indexOf(info.title) < 0) {
            prepared = { ...prepared, title: info.title };
          }
        }
      }
    } else {
      const abs = safeJoin(relPath);
      const stat = fs.existsSync(abs) ? fs.statSync(abs) : null;
      if (!stat || !stat.isFile()) throw new Error('文件不存在：请重新拖入或上传这份音视频');
      prepared = {
        path: abs,
        bytes: stat.size,
        mime: videoMime(relPath),
        title: stemOf(relPath),
        author: '',
        durationSec: 0,
        platform: 'upload',
        link: '',
      };
      options.onProgress?.('获取视频', '读取本地音视频（' + formatBytes(stat.size) + '）');
    }

    const summaryTarget = (title: string, extra: Partial<VideoPromptMeta> = {}): VideoPromptMeta => ({
      title,
      platform: info?.platform || 'upload',
      link: info?.link,
      durationSec: info?.durationSec,
      author: info?.author,
      ...extra,
    });

    let source: VideoConvertResult['source'] = 'video';
    let mediaBytes = 0;
    let mediaDuration = info?.durationSec || 0;
    let mediaPlatform = info?.platform || 'upload';
    let imageCount = 0;
    let notesModel = '';
    let notesTruncated = false;
    let evidenceText = '';
    let finalMeta: VideoPromptMeta = summaryTarget(name);
    let completion: { text: string; model: string };

    /** 第一段：视频模型看素材，只记观看笔记（发生截断时显式标记，绝不静默隐瞒） */
    const watch = async (messages: ChatMessage[], detail: string): Promise<{ text: string; model: string }> => {
      options.onProgress?.('视频理解', detail);
      const stream = options.onStreamEvent;
      stream?.({ kind: 'segment-start', label: `视频理解 · ${detail}` });
      let notes: { text: string; model: string };
      let reasoningStartAt = 0;
      const closeReasoning = () => {
        if (!reasoningStartAt) return;
        const ms = Math.max(1, Date.now() - reasoningStartAt);
        reasoningStartAt = 0;
        stream?.({ kind: 'reasoning-end', ms });
      };
      try {
        notes = await completeVideo(videoRequestParts(messages), {
          signal: options.signal,
          fetchImpl: options.fetchImpl,
          model,
          maxTokens: NOTES_MAX_TOKENS,
          ...(stream
            ? {
                onReasoningDelta: (text) => {
                  if (!reasoningStartAt) reasoningStartAt = Date.now();
                  stream({ kind: 'reasoning-delta', text });
                },
                onDelta: (text) => {
                  closeReasoning();
                  stream({ kind: 'text-delta', text });
                },
              }
            : {}),
        });
      } catch (error) {
        closeReasoning();
        if (!(error instanceof ModelOutputTruncatedError) || error.partial.trim().length < 200) throw error;
        notesTruncated = true;
        options.onProgress?.(
          '视频理解',
          '观看笔记达到输出上限被截断，使用已记录部分并标注范围（' + error.partial.trim().length + ' 字）'
        );
        notes = { text: error.partial, model: model.model };
      } finally {
        closeReasoning();
        stream?.({ kind: 'segment-end' });
      }
      const text = String(notes.text || '').trim();
      if (!text) throw new Error('模型没有返回观看笔记：请重试，或换更短的视频');
      options.onProgress?.('视频理解', '观看笔记 ' + text.length + ' 字');
      notesModel = notes.model;
      return { text, model: notes.model };
    };

    /** 第二段：文本模型把观看笔记（或字幕/转写）写成文章 */
    const writeArticle = async (meta: VideoPromptMeta, evidence: ArticleEvidence) => {
      options.signal?.throwIfAborted();
      options.onProgress?.('准备请求', '整理成文素材（' + evidence.text.length + ' 字）');
      options.onProgress?.('文章成文', '提交给文本模型');
      evidenceText = evidence.text;
      const stream = options.onStreamEvent;
      stream?.({ kind: 'segment-start', label: '文章成文' });
      let article: { text: string; model: string };
      try {
        article = await completeArticle(buildArticleMessages(meta, evidence), {
          signal: options.signal,
          fetchImpl: options.fetchImpl,
          candidates: editors,
          videoModel: model,
          onProgress: options.onProgress,
          onStreamEvent: stream,
        });
      } finally {
        stream?.({ kind: 'segment-end' });
      }
      const text = String(article.text || '').trim();
      if (!text) throw new Error('模型没有返回文章正文：请重试');
      options.onProgress?.('文章成文', '文章 ' + text.length + ' 字');
      return { text, model: article.model };
    };

    if (subtitle) {
      source = 'subtitle';
      mediaPlatform = 'bilibili';
      mediaBytes = Buffer.byteLength(subtitle.text, 'utf8');
      options.onProgress?.('准备请求', '整理字幕文本（' + subtitle.text.length + ' 字）');
      const meta = summaryTarget(info?.title || name);
      finalMeta = meta;
      completion = await writeArticle(meta, {
        kind: 'subtitle',
        text: subtitle.text,
      });
    } else if (imagePost) {
      source = 'images';
      mediaPlatform = 'douyin';
      imageCount = imagePost.images.length;
      let total = 0;
      const encoded: { mime: string; base64: string }[] = [];
      for (const image of imagePost.images) {
        const buffer = fs.readFileSync(image.path);
        total += buffer.length;
        assertVideoInlineable(total, inlineLimit);
        encoded.push({ mime: image.mime, base64: buffer.toString('base64') });
      }
      mediaBytes = total;
      mediaDuration = 0;
      options.onProgress?.('准备请求', '编码图片（' + imageCount + ' 张 · ' + formatBytes(total) + '）');
      const meta = summaryTarget(imagePost.title || name, { author: imagePost.author });
      finalMeta = meta;
      const notes = await watch(
        buildImageMessages(meta, encoded, imagePost.description),
        '提交给 ' + model.model + '（图文 ' + imageCount + ' 张）'
      );
      completion = await writeArticle(meta, {
        kind: 'images',
        text: notes.text,
        images: imageCount,
        truncated: notesTruncated,
      });
    } else {
      if (!prepared) throw new Error('没有拿到可用的视频文件：请重试，或改用上传本地视频');
      options.signal?.throwIfAborted();
      const isPureAudio = /^audio\//i.test(prepared.mime);
      const asrConfig = options.asrConfig !== undefined ? options.asrConfig : getSpeechAsrConfig();
      const availableFfmpeg = options.ffmpegPath || installedFfmpegPath();

      // 1) 纯音频优先尝试专用 ASR 转写（绕过视频内联预算，长录音/播客更准）
      let asrResult: { text: string; model: string } | null = null;
      if (isPureAudio && asrConfig) {
        const asrDir = path.join(DATA_DIR, 'tmp', 'asr-' + crypto.randomUUID());
        tempDirs.push(asrDir);
        try {
          asrResult = await tryTranscribeAudioWithAsr({
            audioPath: prepared.path,
            mime: prepared.mime,
            bytes: prepared.bytes,
            asrConfig,
            ffmpegPath: availableFfmpeg,
            tempDir: asrDir,
            fetchImpl: options.fetchImpl,
            signal: options.signal,
            onProgress: options.onProgress,
          });
        } catch (error: any) {
          options.signal?.throwIfAborted();
          options.onProgress?.('语音转写', '专用语音转写未成功，回退多模态模型：' + (error?.message || String(error)));
          asrResult = null;
        }
      }

      if (asrResult) {
        source = 'asr';
        mediaPlatform = prepared.platform;
        mediaDuration = prepared.durationSec || 0;
        mediaBytes = prepared.bytes;
        notesModel = asrResult.model;
        const meta = summaryTarget(prepared.title || name, {
          author: prepared.author,
          durationSec: prepared.durationSec,
          bytes: prepared.bytes,
        });
        finalMeta = meta;
        completion = await writeArticle(meta, { kind: 'asr', text: asrResult.text });
      } else {
        source = prepared.platform === 'upload' ? 'upload' : 'video';
        mediaPlatform = prepared.platform;
        mediaDuration = prepared.durationSec || 0;
        const meta = summaryTarget(prepared.title || name, {
          author: prepared.author,
          durationSec: prepared.durationSec,
        });
        finalMeta = meta;

        // 2) 按 base64 后的请求体预算内联：装不下或超过 10 分钟就自动分段，网关 413 时再缩小分段重试
        const watched = await collectVideoNotes({
          ffmpegPath: availableFfmpeg,
          filePath: prepared.path,
          mime: prepared.mime,
          bytes: prepared.bytes,
          durationSec: prepared.durationSec || 0,
          meta,
          modelLabel: model.model,
          budgetBytes: inlineLimit,
          tempDirs,
          signal: options.signal,
          isPureAudio,
          onProgress: options.onProgress,
          watch,
        });
        mediaBytes = watched.mediaBytes;
        notesModel = watched.model || notesModel;
        completion = await writeArticle(meta, {
          kind: 'video',
          text: watched.text,
          truncated: notesTruncated,
        });
      }
    }

    const rawBody = String(completion.text || '').trim();
    if (!rawBody) throw new Error('模型没有返回文章正文：请重试，或换更短的视频');
    options.signal?.throwIfAborted();

    const title = await suggestCoreTitle(name, rawBody, {
      signal: options.signal,
      onProgress: options.onProgress,
      fetchImpl: options.fetchImpl,
    });
    options.signal?.throwIfAborted();

    // 配图：视频「封面 + 关键帧」；图文「原图（第一张当封面，正文可 image:N 穿插，其余附图）」；字幕/音频只放封面。
    options.onProgress?.('配图', '整理配图');
    const cover = imagePost
      ? null
      : await saveCoverImage({
          parentId: assetParentId,
          coverUrl: prepared?.coverUrl || info?.coverUrl,
          platform: mediaPlatform,
          fetchImpl: options.fetchImpl ?? fetch,
          signal: options.signal,
          onProgress: options.onProgress,
        });
    const framed = await replaceVideoFramePlaceholders(rawBody, {
      video: prepared,
      parentId: assetParentId,
      ffmpegPath: options.ffmpegPath,
      downloadFfmpeg: options.downloadFfmpeg,
      link: finalMeta.link || info?.link || prepared?.link,
      model,
      noteTimepoints: extractTimepoints(evidenceText)
        .map((point) => parseFrameTimestamp(point.timestamp))
        .filter((value): value is number => value !== null),
      frameChooser: options.frameChooser,
      fetchImpl: options.fetchImpl,
      signal: options.signal,
      onProgress: options.onProgress,
    });
    const imageUrls = imagePost ? saveImagePostAssets(imagePost, assetParentId, options.onProgress) : [];
    const coverUrl = imagePost ? imageUrls[0] : cover?.url;
    const body = normalizeArticle(framed.article, {
      notes: evidenceText,
      coverUrl,
      coverAlt: imagePost ? '图文封面' : '视频封面',
      imageUrls: imagePost ? imageUrls : undefined,
      galleryStart: imagePost && coverUrl ? 1 : 0,
      source: {
        title: finalMeta.title || title,
        author: finalMeta.author,
        platformLabel: platformLabel(mediaPlatform),
        link: finalMeta.link || info?.link || imagePost?.link || prepared?.link,
      },
      timepoints: !imagePost,
    });
    const imageTotal = imagePost
      ? imageUrls.length
      : (coverUrl ? 1 : 0) + framed.count;

    const written = writeInboxMarkdown(relPath, body, undefined, {
      model: completion.model,
      title,
      extraFrontmatter: {
        id: assetParentId,
        ...videoFrontmatter({ source, platform: mediaPlatform, info, prepared, imagePost, subtitle }),
        ...(notesModel && notesModel !== completion.model ? { 观看模型: notesModel } : {}),
        ...(notesTruncated ? { 提炼范围: '部分（观看笔记达到输出上限）' } : {}),
        ...(imageTotal > 0 ? { 配图数量: String(imageTotal) } : {}),
      },
    });
    // 同一条视频可能换过占位稿文件名：按「视频链接」把上一代产物一起清掉，避免旧纪要继续留在收集箱
    try {
      removeOldDerivedProducts(finalMeta.link || info?.link || imagePost?.link || '', written.derivedPath);
    } catch {
      /* 旧产物清理失败不影响本次结果 */
    }
    options.onProgress?.('写入结果', written.derivedPath);
    return {
      derivedPath: written.derivedPath,
      chars: written.chars,
      model: completion.model,
      source,
      media: {
        bytes: mediaBytes,
        durationSec: mediaDuration,
        platform: mediaPlatform,
        ...(imageCount ? { images: imageCount } : {}),
      },
      images: imageTotal,
    };
  } finally {
    for (const file of tempFiles) {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        /* 临时媒体清理失败不影响结果 */
      }
    }
    for (const dir of tempDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* 图片临时目录清理失败不影响结果 */
      }
    }
  }
}

/* ========================================================================== *
 * 内置 Agent 视频提炼辅助通道：
 *   1) extractVideoInboxEvidence：为 Agent 获取链接/字幕/ASR/观看笔记，
 *      优先复用具备视频能力的 Agent 模型，不支持视频时才回退保留的视频理解模型；
 *   2) finalizeVideoInboxWrite：Agent 成文后调 inbox_write 时自动补齐封面、
 *      frame:MM:SS 关键帧截图、图文附图、来源区块与视频 frontmatter，并清理临时文件。
 * ========================================================================== */

interface PreparedVideoWriteContext {
  relPath: string;
  assetParentId: string;
  source: VideoConvertResult['source'];
  mediaPlatform: string;
  info: VideoLinkInfo | null;
  prepared: PreparedVideo | null;
  imagePost: PreparedImagePost | null;
  subtitle: BilibiliSubtitle | null;
  finalMeta: VideoPromptMeta;
  evidenceText: string;
  notesModel: string;
  notesTruncated: boolean;
  watchModel: ResolvedVideoModel | null;
  coverUrl?: string;
  imageUrls: string[];
  tempFiles: string[];
  tempDirs: string[];
  createdAt: number;
}

const PREPARED_VIDEO_TTL_MS = 30 * 60_000;
const preparedVideoContexts = new Map<string, PreparedVideoWriteContext>();

function cleanupPreparedContext(ctx: PreparedVideoWriteContext): void {
  for (const file of ctx.tempFiles) {
    try {
      fs.rmSync(file, { force: true });
    } catch { /* ignore */ }
  }
  for (const dir of ctx.tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* ignore */ }
  }
}

function pruneExpiredVideoContexts(): void {
  const nowMs = Date.now();
  for (const [key, ctx] of preparedVideoContexts.entries()) {
    if (nowMs - ctx.createdAt > PREPARED_VIDEO_TTL_MS) {
      preparedVideoContexts.delete(key);
      cleanupPreparedContext(ctx);
    }
  }
}

export function hasPreparedVideoContext(relPath: string): boolean {
  pruneExpiredVideoContexts();
  return preparedVideoContexts.has(relPath);
}

export interface ExtractVideoEvidenceOptions {
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  agentEndpoint?: ResolvedAgentEndpoint | null;
  config?: VideoConfig;
  model?: ResolvedVideoModel;
  asrConfig?: SpeechAsrConfig | null;
  bilibiliStrategy?: BilibiliVideoStrategy;
  ffmpegPath?: string;
  assetParentId?: string;
}

export interface ExtractedVideoEvidence {
  source: VideoConvertResult['source'];
  watchModelSource: 'agent' | 'fallback' | 'none';
  watchModelName: string;
  platform: string;
  title: string;
  link: string;
  durationSec: number;
  coverUrl?: string;
  imageCount: number;
  evidenceMarkdown: string;
}

/**
 * 为内置 Agent 提取音视频或视频链接的素材证据（字幕 / ASR / 视频观看笔记）：
 *  - B站有 CC 字幕（字幕优先模式）或纯音频可用 ASR 时，无需调用视频视觉模型；
 *  - 需要视觉理解画面/图文时，优先使用当前具备视频能力的 Agent 模型，
 *    若 Agent 模型不支持视频，再回退到保留的视频理解模型。
 */
export async function extractVideoInboxEvidence(
  relPath: string,
  options: ExtractVideoEvidenceOptions = {},
): Promise<ExtractedVideoEvidence> {
  pruneExpiredVideoContexts();
  if (!isInboxPath(relPath)) throw new Error('只能提取收集箱内的音视频或视频链接');
  options.signal?.throwIfAborted();

  const config = options.config ?? getVideoConfig();
  const effective = options.model
    ? {
        provider: options.model,
        missing: [],
        providerFound: true,
        configured: true,
        keySource: 'local' as const,
        source: 'fallback' as const,
        agentSupportsVideo: false,
        agentModelLabel: '',
      }
    : resolveEffectiveVideoModel({ agentEndpoint: options.agentEndpoint, config });

  const requireWatchModel = (): ResolvedVideoModel => {
    if (effective.configured) return effective.provider;
    const hint = videoConfigHint(config, undefined, options.agentEndpoint);
    throw new Error(
      hint ||
        '当前内置 Agent 模型未启用视频能力，且兜底视频理解模型未配置：请在 内置 Agent 控制台 → 模型 为当前模型勾选「视频」能力，或配置 DashScope 兜底视频理解模型',
    );
  };

  const name = path.posix.basename(relPath);
  const inlineLimit = videoInlineBudgetBytes();
  const tempFiles: string[] = [];
  const tempDirs: string[] = [];
  const assetParentId = options.assetParentId || crypto.randomUUID();
  const distillConfig = getInboxDistillConfig();
  const bilibiliStrategy = options.bilibiliStrategy ?? distillConfig.bilibiliStrategy;

  let keepTempForWrite = false;

  try {
    let prepared: PreparedVideo | null = null;
    let imagePost: PreparedImagePost | null = null;
    let subtitle: BilibiliSubtitle | null = null;
    let info: VideoLinkInfo | null = null;

    if (isVideoLinkPlaceholder(relPath)) {
      const markdown = fs.readFileSync(safeJoin(relPath), 'utf8');
      const parsed = parseVideoLinkMarkdown(markdown);
      if (!parsed) throw new Error('这条视频链接占位稿已损坏：请在收集箱删除后重新粘贴视频链接');
      info = await resolveVideoLink(parsed.link, { fetchImpl: options.fetchImpl, signal: options.signal });
      const tempDir = path.join(DATA_DIR, 'tmp');
      fs.mkdirSync(tempDir, { recursive: true });
      const tempPath = path.join(tempDir, 'video-' + crypto.randomUUID() + '.mp4');
      tempFiles.push(tempPath);

      if (info.platform === 'bilibili') {
        if (bilibiliStrategy === 'subtitle-first') {
          try {
            subtitle = await fetchBilibiliSubtitle(info, { fetchImpl: options.fetchImpl, signal: options.signal });
          } catch {
            options.signal?.throwIfAborted();
            subtitle = null;
          }
          if (!subtitle || subtitle.text.trim().length < 80) subtitle = null;
        }
        if (!subtitle) {
          requireWatchModel();
          prepared = await prepareBilibiliMedia(info, {
            quality: VIDEO_QUALITY,
            destPath: tempPath,
            signal: options.signal,
            fetchImpl: options.fetchImpl,
            maxBytes: inlineLimit,
            fallbackToLowest: true,
          });
        }
      } else {
        requireWatchModel();
        const awemeId = info.awemeId || '';
        if (!awemeId) throw new Error('没能从抖音链接解析出视频 id：请重新粘贴视频链接，或改用上传本地视频');
        const imagesDir = path.join(tempDir, 'douyin-images-' + crypto.randomUUID());
        tempDirs.push(imagesDir);
        const post = await captureDouyinPost(awemeId, {
          destPath: tempPath,
          signal: options.signal,
          timeoutMs: 60_000,
          quality: VIDEO_QUALITY,
          maxBytes: inlineLimit,
          imagesDir,
          allowBrowserFallback: VIDEO_DOUYIN_BROWSER,
          fetchImpl: options.fetchImpl,
        });
        if (post.kind === 'images') {
          imagePost = post;
        } else {
          prepared = post;
          if (info.title && info.title !== '抖音视频' && prepared.title.indexOf(info.title) < 0) {
            prepared = { ...prepared, title: info.title };
          }
        }
      }
    } else {
      const abs = safeJoin(relPath);
      const stat = fs.existsSync(abs) ? fs.statSync(abs) : null;
      if (!stat || !stat.isFile()) throw new Error('文件不存在：请重新拖入或上传这份音视频');
      prepared = {
        path: abs,
        bytes: stat.size,
        mime: videoMime(relPath),
        title: stemOf(relPath),
        author: '',
        durationSec: 0,
        platform: 'upload',
        link: '',
      };
    }

    const summaryTarget = (title: string, extra: Partial<VideoPromptMeta> = {}): VideoPromptMeta => ({
      title,
      platform: info?.platform || 'upload',
      link: info?.link,
      durationSec: info?.durationSec,
      author: info?.author,
      ...extra,
    });

    let source: VideoConvertResult['source'] = 'video';
    let mediaPlatform = info?.platform || 'upload';
    let mediaDuration = info?.durationSec || 0;
    let imageCount = 0;
    let notesModel = '';
    let notesTruncated = false;
    let evidenceText = '';
    let finalMeta: VideoPromptMeta = summaryTarget(name);
    let usedWatchModel: ResolvedVideoModel | null = null;

    const watch = async (messages: ChatMessage[], _detail?: string): Promise<{ text: string; model: string }> => {
      const model = requireWatchModel();
      usedWatchModel = model;
      let notes: { text: string; model: string };
      try {
        notes = await completeVideo(videoRequestParts(messages), {
          signal: options.signal,
          fetchImpl: options.fetchImpl,
          model,
          maxTokens: NOTES_MAX_TOKENS,
        });
      } catch (error) {
        if (!(error instanceof ModelOutputTruncatedError) || error.partial.trim().length < 200) throw error;
        notesTruncated = true;
        notes = { text: error.partial, model: model.model };
      }
      const text = String(notes.text || '').trim();
      if (!text) throw new Error('视频模型没有返回观看笔记：请重试，或换更短的视频');
      notesModel = notes.model;
      return { text, model: notes.model };
    };

    if (subtitle) {
      source = 'subtitle';
      mediaPlatform = 'bilibili';
      finalMeta = summaryTarget(info?.title || name);
      evidenceText = subtitle.text;
    } else if (imagePost) {
      source = 'images';
      mediaPlatform = 'douyin';
      imageCount = imagePost.images.length;
      let total = 0;
      const encoded: { mime: string; base64: string }[] = [];
      for (const image of imagePost.images) {
        const buffer = fs.readFileSync(image.path);
        total += buffer.length;
        assertVideoInlineable(total, inlineLimit);
        encoded.push({ mime: image.mime, base64: buffer.toString('base64') });
      }
      finalMeta = summaryTarget(imagePost.title || name, { author: imagePost.author });
      evidenceText = (await watch(buildImageMessages(finalMeta, encoded, imagePost.description))).text;
    } else {
      if (!prepared) throw new Error('没有拿到可用的视频文件：请重试，或改用上传本地视频');
      options.signal?.throwIfAborted();
      const isPureAudio = /^audio\//i.test(prepared.mime);
      const asrConfig = options.asrConfig !== undefined ? options.asrConfig : getSpeechAsrConfig();
      const availableFfmpeg = options.ffmpegPath || installedFfmpegPath();

      let asrResult: { text: string; model: string } | null = null;
      if (isPureAudio && asrConfig) {
        const asrDir = path.join(DATA_DIR, 'tmp', 'asr-' + crypto.randomUUID());
        tempDirs.push(asrDir);
        try {
          asrResult = await tryTranscribeAudioWithAsr({
            audioPath: prepared.path,
            mime: prepared.mime,
            bytes: prepared.bytes,
            asrConfig,
            ffmpegPath: availableFfmpeg,
            tempDir: asrDir,
            fetchImpl: options.fetchImpl,
            signal: options.signal,
          });
        } catch {
          options.signal?.throwIfAborted();
          asrResult = null;
        }
      }

      if (asrResult) {
        source = 'asr';
        mediaPlatform = prepared.platform;
        mediaDuration = prepared.durationSec || 0;
        notesModel = asrResult.model;
        finalMeta = summaryTarget(prepared.title || name, {
          author: prepared.author,
          durationSec: prepared.durationSec,
          bytes: prepared.bytes,
        });
        evidenceText = asrResult.text;
      } else {
        requireWatchModel();
        source = prepared.platform === 'upload' ? 'upload' : 'video';
        mediaPlatform = prepared.platform;
        mediaDuration = prepared.durationSec || 0;
        finalMeta = summaryTarget(prepared.title || name, {
          author: prepared.author,
          durationSec: prepared.durationSec,
        });
        const watched = await collectVideoNotes({
          ffmpegPath: availableFfmpeg,
          filePath: prepared.path,
          mime: prepared.mime,
          bytes: prepared.bytes,
          durationSec: prepared.durationSec || 0,
          meta: finalMeta,
          modelLabel: requireWatchModel().model,
          budgetBytes: inlineLimit,
          tempDirs,
          signal: options.signal,
          isPureAudio,
          watch,
        });
        evidenceText = watched.text;
        notesModel = watched.model || notesModel;
      }
    }

    const cover = imagePost
      ? null
      : await saveCoverImage({
          parentId: assetParentId,
          coverUrl: prepared?.coverUrl || info?.coverUrl,
          platform: mediaPlatform,
          fetchImpl: options.fetchImpl ?? fetch,
          signal: options.signal,
        });
    const imageUrls = imagePost ? saveImagePostAssets(imagePost, assetParentId) : [];
    const coverUrl = imagePost ? imageUrls[0] : cover?.url;

    // 清理同一原件之前的残留准备态，存入新的准备态供 inbox_write 自动收口关键帧与封面
    const existing = preparedVideoContexts.get(relPath);
    if (existing) cleanupPreparedContext(existing);
    preparedVideoContexts.set(relPath, {
      relPath,
      assetParentId,
      source,
      mediaPlatform,
      info,
      prepared,
      imagePost,
      subtitle,
      finalMeta,
      evidenceText,
      notesModel,
      notesTruncated,
      watchModel: usedWatchModel,
      coverUrl,
      imageUrls,
      tempFiles: [...tempFiles],
      tempDirs: [...tempDirs],
      createdAt: Date.now(),
    });
    keepTempForWrite = true;

    const watchModelSource: ExtractedVideoEvidence['watchModelSource'] = usedWatchModel
      ? effective.source === 'agent'
        ? 'agent'
        : 'fallback'
      : 'none';
    const sourceLabel =
      source === 'subtitle'
        ? 'B站 CC 字幕'
        : source === 'asr'
          ? `语音转写（${notesModel}）`
          : source === 'images'
            ? `抖音图文（${imageCount} 张图 · ${watchModelSource === 'agent' ? 'Agent 模型直看' : '兜底视频模型'} ${notesModel}）`
            : `视频观看笔记（${watchModelSource === 'agent' ? 'Agent 模型直看' : '兜底视频模型'} ${notesModel}）`;

    const metaLines = [
      `# 视频素材证据：${finalMeta.title || name}`,
      `- 原件路径：${relPath}`,
      `- 平台：${platformLabel(mediaPlatform)}`,
      ...(finalMeta.author ? [`- 作者 / UP 主：${finalMeta.author}`] : []),
      ...(mediaDuration > 0 ? [`- 时长：${formatDuration(mediaDuration)}`] : []),
      ...(finalMeta.link || info?.link ? [`- 原链接：${finalMeta.link || info?.link}`] : []),
      `- 证据来源：${sourceLabel}`,
      ...(notesTruncated ? ['- 注意：观看笔记达到输出上限，仅涵盖前半部分，成文时需如实说明。'] : []),
    ];
    const writeTips = [
      '## 成文与配图提示',
      '- 请按主题重组为清晰、高保真、可读性强的 Markdown 文章（正文不要夹杂 `[mm:ss]` 时间戳）。',
      ...(source === 'video' || source === 'upload'
        ? [
            '- 如需在关键画面/演示步骤/图表处配图，可直接在对应段落后插入 `![画面说明](frame:MM:SS)`（选 2–4 个最有信息量的时间点），调用 `inbox_write` 时系统会自动抽帧并替换为本地图片。',
          ]
        : []),
      ...(source === 'images' && imageUrls.length
        ? [
            `- 图文原图已保存到本地（共 ${imageUrls.length} 张，第 1 张会自动作为封面，其余会自动附在文末；如需在正文穿插可用 \`![说明](image:2)\` 等序号占位）。`,
          ]
        : []),
      '- 调用 `inbox_write` 时，系统会自动补齐封面图、来源区块、视频时间点与 frontmatter 元信息。',
    ];

    const evidenceMarkdown = [
      metaLines.join('\n'),
      '',
      writeTips.join('\n'),
      '',
      '## 原始证据正文',
      '',
      evidenceText,
    ].join('\n');

    return {
      source,
      watchModelSource,
      watchModelName: notesModel,
      platform: mediaPlatform,
      title: finalMeta.title || name,
      link: finalMeta.link || info?.link || imagePost?.link || prepared?.link || '',
      durationSec: mediaDuration,
      coverUrl,
      imageCount: imagePost ? imageUrls.length : coverUrl ? 1 : 0,
      evidenceMarkdown,
    };
  } finally {
    if (!keepTempForWrite) {
      for (const file of tempFiles) {
        try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
      }
      for (const dir of tempDirs) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
  }
}

/**
 * 当 Agent 针对已调用 `inbox_video_extract` 的视频条目执行 `inbox_write` 时，
 * 自动完成关键帧截图（frame:MM:SS）、封面/附图/时间点收口、视频 frontmatter 写入与临时文件清理。
 * 若该路径没有准备态上下文，返回 null（调用方走普通写入）。
 */
export async function finalizeVideoInboxWrite(
  relPath: string,
  markdown: string,
  options: {
    title?: string;
    note?: string;
    model?: string;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
    ffmpegPath?: string;
  } = {},
): Promise<{ derivedPath: string; chars: number; images: number } | null> {
  pruneExpiredVideoContexts();
  const ctx = preparedVideoContexts.get(relPath);
  if (!ctx) return null;
  preparedVideoContexts.delete(relPath);

  try {
    const framed = await replaceVideoFramePlaceholders(markdown, {
      video: ctx.prepared,
      parentId: ctx.assetParentId,
      ffmpegPath: options.ffmpegPath,
      link: ctx.finalMeta.link || ctx.info?.link || ctx.prepared?.link,
      model: ctx.watchModel ?? undefined,
      noteTimepoints: extractTimepoints(ctx.evidenceText)
        .map((point) => parseFrameTimestamp(point.timestamp))
        .filter((value): value is number => value !== null),
      fetchImpl: options.fetchImpl,
      signal: options.signal,
    });

    const body = normalizeArticle(framed.article, {
      notes: ctx.evidenceText,
      coverUrl: ctx.coverUrl,
      coverAlt: ctx.imagePost ? '图文封面' : '视频封面',
      imageUrls: ctx.imagePost ? ctx.imageUrls : undefined,
      galleryStart: ctx.imagePost && ctx.coverUrl ? 1 : 0,
      source: {
        title: ctx.finalMeta.title || options.title || path.posix.basename(relPath),
        author: ctx.finalMeta.author,
        platformLabel: platformLabel(ctx.mediaPlatform),
        link: ctx.finalMeta.link || ctx.info?.link || ctx.imagePost?.link || ctx.prepared?.link,
      },
      timepoints: !ctx.imagePost,
    });

    const imageTotal = ctx.imagePost
      ? ctx.imageUrls.length
      : (ctx.coverUrl ? 1 : 0) + framed.count;

    const written = writeInboxMarkdown(relPath, body, options.note, {
      model: options.model,
      title: options.title,
      extraFrontmatter: {
        id: ctx.assetParentId,
        ...videoFrontmatter({
          source: ctx.source,
          platform: ctx.mediaPlatform,
          info: ctx.info,
          prepared: ctx.prepared,
          imagePost: ctx.imagePost,
          subtitle: ctx.subtitle,
        }),
        ...(ctx.notesModel && ctx.notesModel !== options.model ? { 观看模型: ctx.notesModel } : {}),
        ...(ctx.notesTruncated ? { 提炼范围: '部分（观看笔记达到输出上限）' } : {}),
        ...(imageTotal > 0 ? { 配图数量: String(imageTotal) } : {}),
      },
    });

    try {
      removeOldDerivedProducts(
        ctx.finalMeta.link || ctx.info?.link || ctx.imagePost?.link || '',
        written.derivedPath,
      );
    } catch { /* ignore */ }

    return { derivedPath: written.derivedPath, chars: written.chars, images: imageTotal };
  } finally {
    cleanupPreparedContext(ctx);
  }
}
