import { uniformTypeDescriptor } from '@kit.ArkData';

/** 从分享文案中识别出的一条有效链接。 */
export interface ExtractedShareLink {
  url: string;
  label: string;
  videoPlatform: string;
}

/** 分享文案的整体分析结果。 */
export interface ShareTextAnalysis {
  links: ExtractedShareLink[];
  primary: ExtractedShareLink | null;
  hasExtraUserText: boolean;
  autoFetchUrl: string;
  suggestedTitle: string;
}

/** 从本地占位稿 frontmatter 还原出的视频元信息。 */
export interface ParsedVideoMeta {
  platform: string;
  link: string;
  title: string;
}

const MAX_TEXT_LENGTH = 16384;
const MAX_URL_LENGTH = 4096;
const TRAILING_PUNCT_RE = /[.,;:!?，。；：！？、…·•~`'"“”‘’》〉」』】＞>]+$/;
const BILI_VIDEO_PATH_RE = /^\/video\/(?:BV[0-9A-Za-z]{10}|av\d+)\/?$/i;
const BILI_BV_RE = /\b(BV[0-9A-Za-z]{10})\b/g;
const HTTP_URL_RE = /https?:\/\/[^\s<>"'`\u3000]+/gi;
const BARE_DOMAIN_RE = /(?:^|[\s(（\[【《「『,:：;；，。])((?:v\.douyin\.com|www\.douyin\.com|iesdouyin\.com|www\.iesdouyin\.com|b23\.tv|bili2233\.cn|www\.bilibili\.com|m\.bilibili\.com|xhslink\.com|www\.xiaohongshu\.com|mp\.weixin\.qq\.com|zhuanlan\.zhihu\.com|www\.zhihu\.com|youtu\.be|www\.youtube\.com|github\.com)\/[^\s<>"'`\u3000]+)/gi;

const SHARE_NOISE_PATTERNS: RegExp[] = [
  /复制此链接/g,
  /复制打开抖音/g,
  /打开抖音搜索/g,
  /直接观看视频/g,
  /长按复制此条消息/g,
  /打开小红书(?:App)?查看/g,
  /复制本段文字/g,
  /打开哔哩哔哩/g,
  /点击链接直接打开/g,
  /分享自\s*[^\s，。,！!]+/g,
  /看看【[^】]{0,40}】的作品/g,
  /【[^】]{0,20}】/g,
  /\d{2}\/\d{2}\s+[A-Za-z@]{2,6}:\/\s*[A-Za-z0-9]{1,8}/g,
  /[A-Za-z0-9]{1,4}\s*@\s*[A-Za-z0-9]{1,4}/g
];

const UTD_EXT_FALLBACK: Map<string, string> = new Map<string, string>([
  ['general.image', '.jpg'],
  ['general.jpeg', '.jpg'],
  ['general.png', '.png'],
  ['general.gif', '.gif'],
  ['general.webp', '.webp'],
  ['general.bmp', '.bmp'],
  ['general.heic', '.heic'],
  ['general.heif', '.heic'],
  ['general.svg', '.svg'],
  ['general.tiff', '.tiff'],
  ['com.adobe.pdf', '.pdf'],
  ['general.pdf', '.pdf'],
  ['org.openxmlformats.wordprocessingml.document', '.docx'],
  ['com.microsoft.word.doc', '.doc'],
  ['org.openxmlformats.spreadsheetml.sheet', '.xlsx'],
  ['com.microsoft.excel.xls', '.xls'],
  ['org.openxmlformats.presentationml.presentation', '.pptx'],
  ['com.microsoft.powerpoint.ppt', '.ppt'],
  ['general.plain-text', '.txt'],
  ['general.text', '.txt'],
  ['net.daringfireball.markdown', '.md'],
  ['general.markdown', '.md'],
  ['general.html', '.html'],
  ['general.json', '.json'],
  ['general.comma-separated-values-text', '.csv'],
  ['general.xml', '.xml'],
  ['general.audio', '.m4a'],
  ['general.mp3', '.mp3'],
  ['general.mpeg-4-audio', '.m4a'],
  ['com.microsoft.waveform-audio', '.wav'],
  ['general.flac', '.flac'],
  ['general.aac', '.aac'],
  ['general.ogg', '.ogg'],
  ['general.video', '.mp4'],
  ['general.mpeg-4', '.mp4'],
  ['com.apple.quicktime-movie', '.mov'],
  ['general.zip-archive', '.zip'],
  ['org.idpf.epub-container', '.epub']
]);

const MIME_EXT_FALLBACK: Map<string, string> = new Map<string, string>([
  ['image/jpeg', '.jpg'],
  ['image/jpg', '.jpg'],
  ['image/png', '.png'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
  ['image/heic', '.heic'],
  ['image/heif', '.heic'],
  ['image/bmp', '.bmp'],
  ['image/svg+xml', '.svg'],
  ['application/pdf', '.pdf'],
  ['application/msword', '.doc'],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.docx'],
  ['application/vnd.ms-excel', '.xls'],
  ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.xlsx'],
  ['application/vnd.ms-powerpoint', '.ppt'],
  ['application/vnd.openxmlformats-officedocument.presentationml.presentation', '.pptx'],
  ['text/plain', '.txt'],
  ['text/markdown', '.md'],
  ['text/html', '.html'],
  ['application/json', '.json'],
  ['text/csv', '.csv'],
  ['audio/mpeg', '.mp3'],
  ['audio/mp4', '.m4a'],
  ['audio/x-m4a', '.m4a'],
  ['audio/wav', '.wav'],
  ['audio/x-wav', '.wav'],
  ['audio/flac', '.flac'],
  ['audio/aac', '.aac'],
  ['audio/ogg', '.ogg'],
  ['video/mp4', '.mp4'],
  ['video/quicktime', '.mov'],
  ['application/zip', '.zip'],
  ['application/epub+zip', '.epub']
]);

function countChar(text: string, ch: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charAt(i) === ch) n += 1;
  }
  return n;
}

/** 剥离中英文尾随标点与未配对右括号，避免分享文案末尾标点粘连到 URL 里。 */
function trimUrlCandidate(raw: string): string {
  let out = raw.trim();
  while (out.length > 0) {
    const prev = out;
    out = out.replace(TRAILING_PUNCT_RE, '');
    // 中文标点/全角字符若紧贴在路径后（如「https://v.douyin.com/abc/ 复制」以外无空格场景）截断之
    const cjkIdx = out.search(/[\u3000-\u303F\uFF00-\uFFEF]/);
    if (cjkIdx > 0) out = out.substring(0, cjkIdx);
    if (out.endsWith(')') && countChar(out, ')') > countChar(out, '(')) {
      out = out.substring(0, out.length - 1);
    }
    if (out.endsWith(']') && countChar(out, ']') > countChar(out, '[')) {
      out = out.substring(0, out.length - 1);
    }
    if (out.endsWith('）')) {
      out = out.substring(0, out.length - 1);
    }
    if (out === prev) break;
  }
  return out;
}

function parseHostAndPath(rawUrl: string): string[] {
  const m = /^https?:\/\/([^\/?#]+)([^?#]*)/i.exec(rawUrl);
  if (m === null) return ['', ''];
  let host = m[1].toLowerCase();
  const atIdx = host.lastIndexOf('@');
  if (atIdx >= 0) host = host.substring(atIdx + 1);
  const portIdx = host.indexOf(':');
  if (portIdx >= 0) host = host.substring(0, portIdx);
  const path = m[2] === undefined ? '' : m[2];
  return [host, path];
}

function isValidHttpUrl(rawUrl: string): boolean {
  if (rawUrl === '' || rawUrl.length > MAX_URL_LENGTH) return false;
  if (/^(?:javascript|data|vbscript|file):/i.test(rawUrl)) return false;
  if (!/^https?:\/\//i.test(rawUrl)) return false;
  const parts = parseHostAndPath(rawUrl);
  const host = parts[0];
  if (host === '' || host.indexOf('.') < 0) return false;
  if (host.startsWith('.') || host.endsWith('.')) return false;
  return true;
}

/** 识别 B 站 / 抖音视频链接，返回 'bilibili' | 'douyin' | ''。 */
export function detectVideoPlatform(rawUrl: string): string {
  const value = rawUrl.trim();
  if (!isValidHttpUrl(value)) return '';
  const parts = parseHostAndPath(value);
  const host = parts[0];
  const path = parts[1];
  if (host === 'b23.tv' || host.endsWith('.b23.tv') ||
    host === 'bili2233.cn' || host.endsWith('.bili2233.cn')) {
    return 'bilibili';
  }
  if (host === 'bilibili.com' || host.endsWith('.bilibili.com')) {
    return BILI_VIDEO_PATH_RE.test(path) ? 'bilibili' : '';
  }
  if (host === 'douyin.com' || host.endsWith('.douyin.com') ||
    host === 'iesdouyin.com' || host.endsWith('.iesdouyin.com')) {
    return 'douyin';
  }
  return '';
}

/** 平台来源徽标文案（与 Web 端 inboxLink.ts 同口径）。 */
export function linkSourceLabel(rawUrl: string): string {
  const parts = parseHostAndPath(rawUrl);
  const host = parts[0];
  if (host === 'b23.tv' || host.endsWith('.b23.tv') || host === 'bili2233.cn' ||
    host === 'bilibili.com' || host.endsWith('.bilibili.com')) {
    return 'B站';
  }
  if (host === 'douyin.com' || host.endsWith('.douyin.com') ||
    host === 'iesdouyin.com' || host.endsWith('.iesdouyin.com')) {
    return '抖音';
  }
  if (host === 'xhslink.com' || host === 'xiaohongshu.com' || host.endsWith('.xiaohongshu.com')) {
    return '小红书';
  }
  if (host === 'zhihu.com' || host.endsWith('.zhihu.com')) {
    return '知乎';
  }
  if (host === 'mp.weixin.qq.com') {
    return '微信公众号';
  }
  if (host === 'youtu.be' || host === 'youtube.com' || host.endsWith('.youtube.com')) {
    return 'YouTube';
  }
  if (host === 'github.com' || host.endsWith('.github.com')) {
    return 'GitHub';
  }
  return '网页';
}

/** 从任意分享文案中提取、归一化并去重有效链接。 */
export function extractShareLinks(rawText: string): ExtractedShareLink[] {
  const text = rawText.length > MAX_TEXT_LENGTH ? rawText.substring(0, MAX_TEXT_LENGTH) : rawText;
  if (text.trim() === '') return [];
  const seen = new Set<string>();
  const out: ExtractedShareLink[] = [];

  const pushUrl = (candidate: string): void => {
    const clean = trimUrlCandidate(candidate);
    if (!isValidHttpUrl(clean)) return;
    if (seen.has(clean)) return;
    seen.add(clean);
    out.push({
      url: clean,
      label: linkSourceLabel(clean),
      videoPlatform: detectVideoPlatform(clean)
    });
  };

  HTTP_URL_RE.lastIndex = 0;
  let m = HTTP_URL_RE.exec(text);
  while (m !== null) {
    pushUrl(m[0]);
    m = HTTP_URL_RE.exec(text);
  }

  // 无协议头的知名平台短链/链接（如「b23.tv/xxx」「v.douyin.com/xxx」）
  BARE_DOMAIN_RE.lastIndex = 0;
  let bare = BARE_DOMAIN_RE.exec(text);
  while (bare !== null) {
    const candidate = bare[1] === undefined ? '' : bare[1];
    if (candidate !== '' && !text.substring(Math.max(0, bare.index - 8), bare.index + 8).includes('://')) {
      pushUrl('https://' + candidate);
    }
    bare = BARE_DOMAIN_RE.exec(text);
  }

  // 裸 BV 号（仅在尚未识别出 B 站视频链接时补入）
  let hasBili = false;
  for (const item of out) {
    if (item.videoPlatform === 'bilibili') {
      hasBili = true;
      break;
    }
  }
  if (!hasBili) {
    BILI_BV_RE.lastIndex = 0;
    let bv = BILI_BV_RE.exec(text);
    while (bv !== null) {
      pushUrl('https://www.bilibili.com/video/' + bv[1]);
      bv = BILI_BV_RE.exec(text);
    }
  }

  return out;
}

/** 清理文件名非法字符并限长。 */
export function sanitizeFileStem(raw: string, fallback: string = '分享内容'): string {
  const cleaned = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\/:*?"<>|\\]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  const sliced = cleaned.length > 60 ? cleaned.substring(0, 60).trim() : cleaned;
  return sliced === '' ? fallback : sliced;
}

/** 从 URL 提取简短可读名（用作离线兜底文件名）。 */
export function stemFromUrl(rawUrl: string): string {
  const parts = parseHostAndPath(rawUrl);
  const host = parts[0].replace(/^www\./, '');
  if (host === '') return '分享链接';
  return sanitizeFileStem(host, '分享链接');
}

/** 去掉链接和常见平台口令噪声后，剩下的用户文字是否足以视为「用户自写长笔记」。 */
function residualUserText(rawText: string, links: ExtractedShareLink[]): string {
  let rest = rawText;
  for (const item of links) {
    rest = rest.split(item.url).join(' ');
    const noScheme = item.url.replace(/^https?:\/\//i, '');
    rest = rest.split(noScheme).join(' ');
  }
  for (const pattern of SHARE_NOISE_PATTERNS) {
    rest = rest.replace(pattern, ' ');
  }
  return rest.replace(/[【】\[\]（）()《》「」『』,，。；;：:！!？?、…·•~`'"“”‘’#\-—–_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 推导出更合理的分享标题（优先系统 title，其次链接前的短标题，最后平台默认名）。 */
function inferTitle(rawText: string, rawTitle: string, primary: ExtractedShareLink | null): string {
  const titleClean = sanitizeFileStem(rawTitle, '');
  if (titleClean !== '' && !/^https?:\/\//i.test(titleClean)) {
    return titleClean;
  }
  if (primary !== null) {
    const idx = rawText.indexOf(primary.url);
    if (idx > 0) {
      let before = rawText.substring(0, idx).trim();
      for (const pattern of SHARE_NOISE_PATTERNS) {
        before = before.replace(pattern, ' ');
      }
      const firstLine = before.split(/\r?\n/)[0].trim();
      const stem = sanitizeFileStem(firstLine, '');
      if (stem.length >= 2) return stem;
    }
    if (primary.videoPlatform === 'bilibili') return 'B 站视频';
    if (primary.videoPlatform === 'douyin') return '抖音视频';
    return stemFromUrl(primary.url);
  }
  const firstLine = rawText.trim().split(/\r?\n/)[0];
  return sanitizeFileStem(firstLine, '分享内容');
}

/**
 * 综合分析分享文本：判断应直接抓链接、提示多链接选择，还是作为用户笔记保存。
 */
export function analyzeSharedText(rawText: string, rawTitle: string = ''): ShareTextAnalysis {
  const trimmed = rawText.trim();
  const links = extractShareLinks(trimmed);
  const primary = links.length > 0 ? links[0] : null;
  const residual = residualUserText(trimmed, links);
  const multiLineParagraphs = trimmed.split(/\r?\n/).filter((l: string): boolean => l.trim() !== '').length;
  // 判定是否是「用户大段自写笔记夹带链接」：视频分享/知名平台分享口令通常含标题和话题标签，
  // 允许最多 ~180 字的非链接文案仍视为分享口令；超过则保留整段原文不丢内容。
  const isKnownPlatform = primary !== null && (
    primary.videoPlatform !== '' ||
    primary.label === '小红书' ||
    primary.label === '知乎' ||
    primary.label === '微信公众号' ||
    primary.label === 'YouTube' ||
    primary.label === 'GitHub'
  );
  const hasExtraUserText = primary === null
    ? true
    : (isKnownPlatform
      ? residual.length > 220
      : (residual.length > 140 || (multiLineParagraphs >= 4 && residual.length > 60)));

  const autoFetchUrl = (links.length === 1 && primary !== null && !hasExtraUserText)
    ? primary.url
    : (links.length === 1 && primary !== null && primary.videoPlatform !== '' && residual.length <= 260
      ? primary.url
      : '');

  return {
    links: links,
    primary: primary,
    hasExtraUserText: hasExtraUserText,
    autoFetchUrl: autoFetchUrl,
    suggestedTitle: inferTitle(trimmed, rawTitle, primary)
  };
}

/**
 * 生成与服务端 videoLink.ts / 安卓 ShareLinks.kt 完全一致的视频链接占位稿。
 * 离线落袋后同步到中枢即可直接走「提炼视频」管线。
 */
export function buildVideoMarkdown(link: string, platform: string, rawTitle: string): string {
  const safePlatform = platform === 'bilibili' ? 'bilibili' : 'douyin';
  const fallback = safePlatform === 'bilibili' ? 'B 站视频' : '抖音视频';
  const title = sanitizeFileStem(rawTitle, fallback);
  const yamlTitle = title.replace(/"/g, '\\"');
  return [
    '---',
    '类型: video-link',
    '平台: ' + safePlatform,
    '链接: ' + link.trim(),
    '标题: "' + yamlTitle + '"',
    '---',
    '',
    '# ' + title,
    '',
    '来源：' + link.trim(),
    ''
  ].join('\n');
}

/** 解析 .md 头部前 4KB 中的视频占位稿 frontmatter。 */
export function parseVideoPlaceholder(head: string): ParsedVideoMeta | null {
  const trimmed = head.trimStart();
  if (!trimmed.startsWith('---')) return null;
  const endIdx = trimmed.indexOf('\n---', 3);
  if (endIdx < 0) return null;
  const fm = trimmed.substring(3, endIdx);
  if (!/(?:^|\n)类型:\s*video-link\s*(?:\r?\n|$)/.test(fm)) return null;
  const platM = /(?:^|\n)平台:\s*(bilibili|douyin)\s*(?:\r?\n|$)/.exec(fm);
  const linkM = /(?:^|\n)链接:\s*(\S[^\r\n]*?)\s*(?:\r?\n|$)/.exec(fm);
  if (platM === null || linkM === null) return null;
  const titleM = /(?:^|\n)标题:\s*(.*?)\s*(?:\r?\n|$)/.exec(fm);
  let title = titleM === null ? '' : titleM[1].trim();
  if ((title.startsWith('"') && title.endsWith('"')) || (title.startsWith("'") && title.endsWith("'"))) {
    title = title.substring(1, title.length - 1).replace(/\\"/g, '"');
  }
  const platform = platM[1];
  return {
    platform: platform,
    link: linkM[1].trim(),
    title: title === '' ? (platform === 'bilibili' ? 'B 站视频' : '抖音视频') : title
  };
}

/** 组装干净的收集箱 Markdown 文本，避免重复拼接已出现在正文中的链接。 */
export function buildCleanNoteMarkdown(title: string, text: string, extraUrl: string = ''): string {
  const body = text.trim();
  const cleanUrl = extraUrl.trim();
  const lines: string[] = [];
  if (title.trim() !== '' && !body.startsWith('# ')) {
    lines.push('# ' + title.trim());
    lines.push('');
  }
  if (body !== '') {
    lines.push(body);
  }
  if (cleanUrl !== '' && body.indexOf(cleanUrl) < 0) {
    if (lines.length > 0) lines.push('');
    lines.push('来源：' + cleanUrl);
  }
  lines.push('');
  return lines.join('\n');
}

/** 通过 UTD 或 MIME 推断文件扩展名（含前导点号），推不出返回空串。 */
export function inferExtension(utd: string, mime: string = ''): string {
  const cleanUtd = utd.trim().toLowerCase();
  if (cleanUtd !== '') {
    const mapped = UTD_EXT_FALLBACK.get(cleanUtd);
    if (mapped !== undefined) return mapped;
    try {
      const desc = uniformTypeDescriptor.getTypeDescriptor(utd);
      if (desc !== undefined && desc !== null && desc.filenameExtensions !== undefined &&
        desc.filenameExtensions.length > 0) {
        const ext = desc.filenameExtensions[0].trim().toLowerCase();
        if (ext !== '') return ext.startsWith('.') ? ext : '.' + ext;
      }
    } catch (e) {
      // 某些自定义 UTD 不在系统表里，继续走 MIME 兜底
    }
  }
  const cleanMime = mime.trim().toLowerCase().split(';')[0].trim();
  if (cleanMime !== '') {
    const byMime = MIME_EXT_FALLBACK.get(cleanMime);
    if (byMime !== undefined) return byMime;
    if (cleanMime.startsWith('image/')) return '.jpg';
    if (cleanMime.startsWith('audio/')) return '.m4a';
    if (cleanMime.startsWith('video/')) return '.mp4';
    if (cleanMime.startsWith('text/')) return '.txt';
  }
  return '';
}

/** 保留已有扩展名；无扩展名时按 UTD / MIME 自动补全（对齐 Android InboxFiles.withExtension）。 */
export function ensureFileExtension(name: string, utd: string, mime: string = ''): string {
  const clean = sanitizeFileStem(name, '分享文件');
  const dot = clean.lastIndexOf('.');
  if (dot > 0 && dot < clean.length - 1) {
    const existingExt = clean.substring(dot + 1);
    if (/^[A-Za-z0-9]{1,10}$/.test(existingExt)) {
      return clean;
    }
  }
  const ext = inferExtension(utd, mime);
  return ext === '' ? clean : clean + ext;
}

/** 按文件名扩展名返回中文类型徽标，用于分享结果页展示。 */
export function fileBadgeOfName(filename: string): string {
  const dot = filename.lastIndexOf('.');
  const ext = dot > 0 ? filename.substring(dot + 1).toLowerCase() : '';
  if (ext === 'png' || ext === 'jpg' || ext === 'jpeg' || ext === 'gif' ||
    ext === 'webp' || ext === 'bmp' || ext === 'heic' || ext === 'svg') {
    return '图片';
  }
  if (ext === 'pdf') return 'PDF 文档';
  if (ext === 'doc' || ext === 'docx' || ext === 'xls' || ext === 'xlsx' ||
    ext === 'ppt' || ext === 'pptx' || ext === 'epub') {
    return '文档';
  }
  if (ext === 'mp3' || ext === 'm4a' || ext === 'wav' || ext === 'flac' || ext === 'aac' || ext === 'ogg') {
    return '音频';
  }
  if (ext === 'mp4' || ext === 'mov' || ext === 'mkv' || ext === 'webm') {
    return '视频';
  }
  if (ext === 'md' || ext === 'txt' || ext === 'html' || ext === 'json' || ext === 'csv') {
    return '文本';
  }
  return '文件';
}
