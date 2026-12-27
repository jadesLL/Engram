/**
 * 收集箱链接自动识别与筛选提取（Web 端，与 server/src/lib/inboxLinkExtract.ts 保持同一套规则）。
 *
 * 用户从抖音、B站、小红书、知乎、微信公众号、微博等平台复制链接时，剪贴板常附带标题、
 * 作者、话题标签或「复制打开某某 App 查看」等文字提示。本模块自动识别并筛选出真正可导入的
 * http/https 网页或视频链接，支持实时预览与多链接挑选。
 */

export type InboxLinkKind = 'web' | 'bilibili' | 'douyin';

export interface ExtractedInboxLink {
  /** 归一化后的可抓取链接（固定以 http:// 或 https:// 开头） */
  url: string;
  /** 平台分类：网页 / B站视频 / 抖音视频或图文 */
  kind: InboxLinkKind;
}

export interface InboxLinkExtraction {
  /** 按出现顺序去重后的全部有效链接 */
  links: ExtractedInboxLink[];
  /** 默认选中的第一条有效链接；未识别到时为 null */
  primary: string | null;
  /** 原始输入中是否包含除这条链接之外的标题、提示文案或多余符号 */
  hasExtraText: boolean;
}

const MAX_RAW_LENGTH = 16_384;
const MAX_URL_LENGTH = 4096;

const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF\u2060]/g;
const HTTP_URL_RE = /https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/gi;
const SCHEMELESS_WWW_RE =
  /(?:^|[^A-Za-z0-9@._/-])(www\.[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?:\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]*)?)/gi;
const SCHEMELESS_KNOWN_RE =
  /(?:^|[^A-Za-z0-9@._/-])((?:[A-Za-z0-9-]+\.)?(?:b23\.tv|bili2233\.cn|bilibili\.com|douyin\.com|iesdouyin\.com|xhslink\.com|mp\.weixin\.qq\.com|zhihu\.com|csdn\.net|juejin\.cn|github\.com)\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+)/gi;
const BVID_TOKEN_RE = /(?:^|[^A-Za-z0-9])(BV[0-9A-Za-z]{10})(?=$|[^A-Za-z0-9])/g;
const AVID_EXACT_RE = /^av(\d+)$/i;
const ASCII_ONLY_SHARE_HOST_RE =
  /(?:^|\.)(?:b23\.tv|bili2233\.cn|bilibili\.com|douyin\.com|iesdouyin\.com|xhslink\.com|mp\.weixin\.qq\.com|zhihu\.com|csdn\.net|juejin\.cn|t\.cn|weibo\.cn|weibo\.com)$/i;
const SHARE_PROMPT_HEAD_RE = /^(?:打开|复制|点击|查看|分享|长按|来自|下载|扫码|看看|快来看|推荐)/;
const BARE_URL_NOISE_RE = /[\s\u3000<>"'`\\，。；：、！？…—–（）【】《》「」『』“”‘’]/;
const BILI_VIDEO_PATH_RE = /^\/video\/(BV[0-9A-Za-z]{10}|av\d+)\/?$/i;

function stripZeroWidth(value: string): string {
  return value.replace(ZERO_WIDTH_RE, '');
}

function trimTrailingUrlNoise(raw: string): string {
  let s = raw;
  while (s.length > 0) {
    const last = s[s.length - 1];
    if (
      last === '.' ||
      last === ',' ||
      last === ';' ||
      last === ':' ||
      last === '!' ||
      last === '?' ||
      last === "'" ||
      last === '"'
    ) {
      s = s.slice(0, -1);
      continue;
    }
    if (last === ')') {
      const opens = (s.match(/\(/g) || []).length;
      const closes = (s.match(/\)/g) || []).length;
      if (closes > opens) {
        s = s.slice(0, -1);
        continue;
      }
    }
    if (last === ']') {
      const opens = (s.match(/\[/g) || []).length;
      const closes = (s.match(/\]/g) || []).length;
      if (closes > opens) {
        s = s.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return s;
}

function classifyUrl(parsed: URL): InboxLinkKind {
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'b23.tv' ||
    host.endsWith('.b23.tv') ||
    host === 'bili2233.cn' ||
    host.endsWith('.bili2233.cn')
  ) {
    return 'bilibili';
  }
  if (
    (host === 'bilibili.com' || host.endsWith('.bilibili.com')) &&
    BILI_VIDEO_PATH_RE.test(parsed.pathname)
  ) {
    return 'bilibili';
  }
  if (
    host === 'douyin.com' ||
    host.endsWith('.douyin.com') ||
    host === 'iesdouyin.com' ||
    host.endsWith('.iesdouyin.com')
  ) {
    return 'douyin';
  }
  return 'web';
}

function toExtractedLink(candidate: string): ExtractedInboxLink | null {
  const cleaned = trimTrailingUrlNoise(candidate.trim());
  if (!cleaned || cleaned.length > MAX_URL_LENGTH || cleaned.includes('\\')) return null;
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (!parsed.hostname) return null;
  const url = parsed.toString();
  if (url.length > MAX_URL_LENGTH) return null;
  return { url, kind: classifyUrl(parsed) };
}

function tryParseBareUnicodeUrl(text: string): ExtractedInboxLink | null {
  if (!/^https?:\/\//i.test(text) || text.length > MAX_URL_LENGTH) return null;
  if (BARE_URL_NOISE_RE.test(text)) return null;
  const nonAsciiIndex = text.search(/[^\x20-\x7E]/);
  if (nonAsciiIndex < 0) return null;
  const prev = text[nonAsciiIndex - 1] || '';
  if (prev !== '/' && prev !== '=' && prev !== '?' && prev !== '&' && prev !== '#') return null;
  if (SHARE_PROMPT_HEAD_RE.test(text.slice(nonAsciiIndex))) return null;
  const parsed = toExtractedLink(text);
  if (!parsed) return null;
  try {
    const host = new URL(parsed.url).hostname.toLowerCase();
    if (ASCII_ONLY_SHARE_HOST_RE.test(host)) return null;
  } catch {
    return null;
  }
  return parsed;
}

function isBareInputMatch(trimmedInput: string, link: ExtractedInboxLink): boolean {
  if (trimmedInput === link.url || `${trimmedInput}/` === link.url) return true;
  if (/^https?:\/\//i.test(trimmedInput)) {
    try {
      const parsed = new URL(trimmedInput);
      if (parsed.toString() === link.url) return true;
    } catch {
      /* 非纯 URL，存在多余内容 */
    }
  }
  if (!/\s/.test(trimmedInput)) {
    if (/^(?:www\.|(?:[A-Za-z0-9-]+\.)?(?:b23\.tv|bili2233\.cn|bilibili\.com|douyin\.com|iesdouyin\.com|xhslink\.com|mp\.weixin\.qq\.com|zhihu\.com|csdn\.net|juejin\.cn|github\.com)\/)/i.test(trimmedInput)) {
      try {
        if (new URL(`https://${trimmedInput}`).toString() === link.url) return true;
      } catch {
        /* ignore */
      }
    }
    if (/^BV[0-9A-Za-z]{10}$/.test(trimmedInput) || AVID_EXACT_RE.test(trimmedInput)) {
      return true;
    }
  }
  return false;
}

export function extractInboxLinks(rawInput: string): InboxLinkExtraction {
  const cleaned = stripZeroWidth(String(rawInput ?? '')).trim();
  if (!cleaned) {
    return { links: [], primary: null, hasExtraText: false };
  }
  const sample = cleaned.length > MAX_RAW_LENGTH ? cleaned.slice(0, MAX_RAW_LENGTH) : cleaned;

  const bareUnicode = tryParseBareUnicodeUrl(sample);
  if (bareUnicode) {
    return { links: [bareUnicode], primary: bareUnicode.url, hasExtraText: false };
  }

  const seen = new Set<string>();
  const links: ExtractedInboxLink[] = [];
  const push = (item: ExtractedInboxLink | null) => {
    if (!item || seen.has(item.url)) return;
    seen.add(item.url);
    links.push(item);
  };

  HTTP_URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = HTTP_URL_RE.exec(sample)) !== null) {
    push(toExtractedLink(match[0]));
  }

  if (!links.length) {
    const candidates: { index: number; value: string }[] = [];
    for (const re of [SCHEMELESS_WWW_RE, SCHEMELESS_KNOWN_RE]) {
      re.lastIndex = 0;
      while ((match = re.exec(sample)) !== null) {
        const value = match[1];
        const valueIndex = match.index + match[0].indexOf(value);
        candidates.push({ index: valueIndex, value });
      }
    }
    candidates.sort((a, b) => a.index - b.index);
    for (const item of candidates) {
      push(toExtractedLink(`https://${item.value}`));
    }
  }

  if (!links.length) {
    BVID_TOKEN_RE.lastIndex = 0;
    while ((match = BVID_TOKEN_RE.exec(sample)) !== null) {
      push({ url: `https://www.bilibili.com/video/${match[1]}`, kind: 'bilibili' });
    }
    if (!links.length) {
      const av = AVID_EXACT_RE.exec(sample);
      if (av) {
        push({ url: `https://www.bilibili.com/video/av${av[1]}`, kind: 'bilibili' });
      }
    }
  }

  if (!links.length) {
    return { links: [], primary: null, hasExtraText: false };
  }

  const hasExtraText = links.length > 1 || !isBareInputMatch(cleaned, links[0]);
  return {
    links,
    primary: links[0].url,
    hasExtraText,
  };
}

export function extractInboxLink(rawInput: string): ExtractedInboxLink | null {
  const result = extractInboxLinks(rawInput);
  return result.links[0] ?? null;
}

/** 界面展示用的平台徽标文案 */
export function inboxLinkKindLabel(kind: InboxLinkKind): string {
  if (kind === 'bilibili') return 'B站';
  if (kind === 'douyin') return '抖音';
  return '网页';
}

/**
 * 单行输入框粘贴多行文案时，浏览器默认会直接删除换行符而不补空格，
 * 导致下一行的 ASCII 口令码（如抖音的 `07/15`）直接粘到上一行 URL 路径末尾。
 * 这里把换行规范成单个空格，保证链接边界不被破坏。
 */
export function normalizePastedLinkText(pasted: string): string {
  return String(pasted ?? '').replace(/[\r\n]+/g, ' ');
}

export function splicePastedLinkText(
  currentValue: string,
  pasted: string,
  selectionStart: number | null,
  selectionEnd: number | null,
): string {
  const normalized = normalizePastedLinkText(pasted);
  const start = selectionStart ?? currentValue.length;
  const end = selectionEnd ?? currentValue.length;
  return currentValue.slice(0, start) + normalized + currentValue.slice(end);
}
