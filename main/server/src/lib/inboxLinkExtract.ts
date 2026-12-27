/**
 * 收集箱链接自动识别与筛选提取。
 *
 * 现实场景里用户从抖音、B站、小红书、知乎、微信公众号、微博等平台点击「复制链接」时，
 * 剪贴板里往往夹带着标题、作者、话题标签、口令码或「复制打开某某 App 查看」之类的文案。
 * 本模块从整段粘贴文本里筛选出真正可抓取的 http/https 网页或视频链接（保留出现顺序并去重），
 * 同时给出平台类型和是否夹带多余文案的判定，供路由与前端共用同一套规则。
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

/** 常见平台分享文案里可能夹带的不可见零宽字符 */
const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF\u2060]/g;

/** 显式 http(s):// 的 ASCII URL 匹配（自动在空白、中文字符、全角标点、引号、尖括号处截断） */
const HTTP_URL_RE = /https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/gi;

/** 省略协议的 www. 域名链接（前面不能紧贴字母/数字/@/点/斜杠，避免误匹配邮箱或子串） */
const SCHEMELESS_WWW_RE =
  /(?:^|[^A-Za-z0-9@._/-])(www\.[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?:\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]*)?)/gi;

/** 省略协议的常见内容/视频平台域名（必须带路径斜杠，避免误判纯单词或版本号） */
const SCHEMELESS_KNOWN_RE =
  /(?:^|[^A-Za-z0-9@._/-])((?:[A-Za-z0-9-]+\.)?(?:b23\.tv|bili2233\.cn|bilibili\.com|douyin\.com|iesdouyin\.com|xhslink\.com|mp\.weixin\.qq\.com|zhihu\.com|csdn\.net|juejin\.cn|github\.com)\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+)/gi;

/** 文本中独立出现的 B 站 BV 号 */
const BVID_TOKEN_RE = /(?:^|[^A-Za-z0-9])(BV[0-9A-Za-z]{10})(?=$|[^A-Za-z0-9])/g;

/** 整段就是裸 av 号 */
const AVID_EXACT_RE = /^av(\d+)$/i;

/** 不会包含未编码中文路径的常见短链与分享域名：紧跟其后的中文一定是平台提示文案 */
const ASCII_ONLY_SHARE_HOST_RE =
  /(?:^|\.)(?:b23\.tv|bili2233\.cn|bilibili\.com|douyin\.com|iesdouyin\.com|xhslink\.com|mp\.weixin\.qq\.com|zhihu\.com|csdn\.net|juejin\.cn|t\.cn|weibo\.cn|weibo\.com)$/i;

/** 紧跟在链接末尾斜杠后的中文若以这些分享提示开头，判定为粘连文案而非中文路径 */
const SHARE_PROMPT_HEAD_RE = /^(?:打开|复制|点击|查看|分享|长按|来自|下载|扫码|看看|快来看|推荐)/;

/** 裸 URL 快速通道里绝不能出现的分隔/噪声字符 */
const BARE_URL_NOISE_RE = /[\s\u3000<>"'`\\，。；：、！？…—–（）【】《》「」『』“”‘’]/;

const BILI_VIDEO_PATH_RE = /^\/video\/(BV[0-9A-Za-z]{10}|av\d+)\/?$/i;

function stripZeroWidth(value: string): string {
  return value.replace(ZERO_WIDTH_RE, '');
}

/**
 * 去掉紧贴链接末尾的句末标点与不成对的右括号/右方括号。
 * 保留合法的成对括号（如 Wikipedia 的 `/wiki/Foo_(bar)` 与 IPv6 的 `http://[::1]/`）。
 */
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

/**
 * 整段输入本身就是一条裸 http(s) 链接（支持未编码的中文路径，如维基百科/百度百科），
 * 同时排除「链接后面直接粘着中文分享提示」的情况（如 `https://v.douyin.com/abc/打开抖音`）。
 */
function tryParseBareUnicodeUrl(text: string): ExtractedInboxLink | null {
  if (!/^https?:\/\//i.test(text) || text.length > MAX_URL_LENGTH) return null;
  if (BARE_URL_NOISE_RE.test(text)) return null;
  const nonAsciiIndex = text.search(/[^\x20-\x7E]/);
  if (nonAsciiIndex < 0) return null;
  // 非 ASCII 字符前紧挨普通字母/数字（而非 / ? & = #），几乎都是链接与中文文案直接粘连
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
  // 裸域名前加 https:// 或裸 BV/av 号本身没有夹带其它文字时，不算「含有额外分享文案」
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

/**
 * 从粘贴的任意文本里识别并筛选出全部有效的网页 / 视频链接。
 *
 * 提取优先级：
 *  1. 显式 `http://` / `https://` 链接（含裸未编码中文路径 URL）；
 *  2. 省略协议的 `www.xxx.xxx/...` 或常见平台短链/域名；
 *  3. 夹带或独立的 B 站 `BV` 号、裸 `av` 号。
 */
export function extractInboxLinks(rawInput: string): InboxLinkExtraction {
  const cleaned = stripZeroWidth(String(rawInput ?? '')).trim();
  if (!cleaned) {
    return { links: [], primary: null, hasExtraText: false };
  }
  const sample = cleaned.length > MAX_RAW_LENGTH ? cleaned.slice(0, MAX_RAW_LENGTH) : cleaned;

  // 先尝试「整段就是一条带中文路径的裸 URL」快速通道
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

  // 1. 显式 http(s):// 链接
  HTTP_URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = HTTP_URL_RE.exec(sample)) !== null) {
    push(toExtractedLink(match[0]));
  }

  // 2. 没有显式协议时，尝试无协议的 www. 或常见平台链接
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

  // 3. 仍无链接时，识别 B 站 BV 号或裸 av 号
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

/** 快捷方法：提取第一条有效链接，未识别到返回 null */
export function extractInboxLink(rawInput: string): ExtractedInboxLink | null {
  const result = extractInboxLinks(rawInput);
  return result.links[0] ?? null;
}
