import net from 'node:net';
import { getNativeWebSearchConfig, type NativeWebSearchConfig } from './nativeConfig.js';

/**
 * 原生联网搜索与网页正文提取（零外部依赖）。
 *
 * 双轨策略：
 *  1. 优先使用用户在配置页填写的搜索 API（博查 Bocha / Tavily / Serper / Exa / 自建 SearXNG）；
 *  2. 未配置 API Key 或主搜索不可用（且开启兜底）时，自动回退免 Key 公共网页检索（DuckDuckGo HTML / 必应中文轻量解析），
 *     保障客户调研与公司工商全名核验开箱即用。
 *  3. `webFetch` 带 SSRF 防护与轻量 HTML → 纯文本清洗，支持截断与超时控制。
 */

export interface WebSearchHit {
  title: string;
  url: string;
  snippet: string;
  source?: string;
}

export interface WebSearchOutcome {
  provider: string;
  query: string;
  hits: WebSearchHit[];
  fallbackUsed?: boolean;
  warning?: string;
}

export interface WebFetchOutcome {
  url: string;
  title: string;
  content: string;
  truncated: boolean;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const FETCH_MAX_BYTES = 1_500_000;
const FETCH_MAX_CHARS = 18_000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => {
      const code = Number(n);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => {
      const code = parseInt(h, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    });
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

/** 从 HTML 提取标题与干净正文 */
export function extractReadableText(html: string, maxChars = FETCH_MAX_CHARS): { title: string; content: string; truncated: boolean } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? stripTags(titleMatch[1]).slice(0, 200) : '';

  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|iframe|nav|footer|header)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(br|hr)\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  const lines = decodeHtmlEntities(cleaned)
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line.length > 0);

  const joined = lines.join('\n');
  if (joined.length > maxChars) {
    return { title, content: `${joined.slice(0, maxChars)}\n\n[正文已截断，仅保留前 ${maxChars} 字]`, truncated: true };
  }
  return { title, content: joined, truncated: false };
}

/** 拦截私网 / 环回 / 云元数据地址，防止 SSRF */
export function isBlockedFetchHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return true;
  const ipType = net.isIP(host);
  if (ipType === 4) {
    const parts = host.split('.').map(Number);
    if (parts[0] === 127 || parts[0] === 10 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
  } else if (ipType === 6) {
    if (host === '::1' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) return true;
  }
  return false;
}

/* ------------------------------------------------------------------ *
 * 专业搜索 API 适配器
 * ------------------------------------------------------------------ */

async function searchBocha(query: string, apiKey: string, limit: number, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<WebSearchHit[]> {
  const res = await fetchImpl('https://api.bochaai.com/v1/web-search', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ query, summary: true, count: limit }),
    signal,
  });
  if (!res.ok) throw new Error(`Bocha 搜索返回 HTTP ${res.status}`);
  const json: any = await res.json();
  const list: any[] = json?.data?.webPages?.value || json?.webPages?.value || [];
  return list.slice(0, limit).map((item) => ({
    title: String(item?.name || item?.title || ''),
    url: String(item?.url || ''),
    snippet: String(item?.summary || item?.snippet || ''),
    source: String(item?.siteName || ''),
  })).filter((h) => h.url && (h.title || h.snippet));
}

async function searchTavily(query: string, apiKey: string, limit: number, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<WebSearchHit[]> {
  const res = await fetchImpl('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ api_key: apiKey, query, max_results: limit, search_depth: 'basic' }),
    signal,
  });
  if (!res.ok) throw new Error(`Tavily 搜索返回 HTTP ${res.status}`);
  const json: any = await res.json();
  const list: any[] = Array.isArray(json?.results) ? json.results : [];
  return list.slice(0, limit).map((item) => ({
    title: String(item?.title || ''),
    url: String(item?.url || ''),
    snippet: String(item?.content || ''),
  })).filter((h) => h.url);
}

async function searchSerper(query: string, apiKey: string, limit: number, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<WebSearchHit[]> {
  const res = await fetchImpl('https://google.serper.dev/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
    body: JSON.stringify({ q: query, num: limit, gl: 'cn', hl: 'zh-cn' }),
    signal,
  });
  if (!res.ok) throw new Error(`Serper 搜索返回 HTTP ${res.status}`);
  const json: any = await res.json();
  const list: any[] = Array.isArray(json?.organic) ? json.organic : [];
  return list.slice(0, limit).map((item) => ({
    title: String(item?.title || ''),
    url: String(item?.link || ''),
    snippet: String(item?.snippet || ''),
  })).filter((h) => h.url);
}

async function searchExa(query: string, apiKey: string, limit: number, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<WebSearchHit[]> {
  const res = await fetchImpl('https://api.exa.ai/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
    body: JSON.stringify({ query, numResults: limit, contents: { highlights: { numSentences: 3 } } }),
    signal,
  });
  if (!res.ok) throw new Error(`Exa 搜索返回 HTTP ${res.status}`);
  const json: any = await res.json();
  const list: any[] = Array.isArray(json?.results) ? json.results : [];
  return list.slice(0, limit).map((item) => ({
    title: String(item?.title || ''),
    url: String(item?.url || ''),
    snippet: Array.isArray(item?.highlights) ? item.highlights.join(' ') : String(item?.text || '').slice(0, 400),
  })).filter((h) => h.url);
}

async function searchSearxng(query: string, baseUrl: string, limit: number, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<WebSearchHit[]> {
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/search?format=json&q=${encodeURIComponent(query)}`;
  const res = await fetchImpl(endpoint, { headers: { 'user-agent': UA }, signal });
  if (!res.ok) throw new Error(`SearXNG 返回 HTTP ${res.status}`);
  const json: any = await res.json();
  const list: any[] = Array.isArray(json?.results) ? json.results : [];
  return list.slice(0, limit).map((item) => ({
    title: String(item?.title || ''),
    url: String(item?.url || ''),
    snippet: String(item?.content || ''),
  })).filter((h) => h.url);
}

/* ------------------------------------------------------------------ *
 * 免 Key 公共网页检索兜底（DuckDuckGo HTML + 必应中文轻量解析）
 * ------------------------------------------------------------------ */

function unwrapDdgUrl(rawHref: string): string {
  const href = decodeHtmlEntities(rawHref).trim();
  if (href.startsWith('//')) {
    try {
      const parsed = new URL(`https:${href}`);
      const uddg = parsed.searchParams.get('uddg');
      if (uddg) return uddg;
      return parsed.toString();
    } catch {
      return `https:${href}`;
    }
  }
  try {
    const parsed = new URL(href);
    const uddg = parsed.searchParams.get('uddg');
    return uddg || parsed.toString();
  } catch {
    return href;
  }
}

export function parseDuckDuckGoHtml(html: string, limit: number): WebSearchHit[] {
  const hits: WebSearchHit[] = [];
  const blocks = html.split(/class="result__body"/i).slice(1);
  for (const block of blocks) {
    const linkMatch = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!linkMatch) continue;
    const url = unwrapDdgUrl(linkMatch[1]);
    const title = stripTags(linkMatch[2]);
    const snippetMatch = /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i.exec(block);
    const snippet = snippetMatch ? stripTags(snippetMatch[1]) : '';
    if (url && /^https?:\/\//i.test(url) && title) {
      hits.push({ title, url, snippet });
    }
    if (hits.length >= limit) break;
  }
  return hits;
}

export function parseBingHtml(html: string, limit: number): WebSearchHit[] {
  const hits: WebSearchHit[] = [];
  const itemRe = /<li[^>]*class="[^"]*b_algo[^"]*"[^>]*>([\s\S]*?)<\/li>/gi;
  let match: RegExpExecArray | null;
  while ((match = itemRe.exec(html)) !== null) {
    const block = match[1];
    const linkMatch = /<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!linkMatch) continue;
    const url = decodeHtmlEntities(linkMatch[1]).trim();
    const title = stripTags(linkMatch[2]);
    const snippetMatch = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block);
    const snippet = snippetMatch ? stripTags(snippetMatch[1]) : '';
    if (url && /^https?:\/\//i.test(url) && title) {
      hits.push({ title, url, snippet });
    }
    if (hits.length >= limit) break;
  }
  return hits;
}

async function searchPublicFallback(query: string, limit: number, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<{ provider: string; hits: WebSearchHit[] }> {
  // 1. 先尝试 DuckDuckGo HTML
  try {
    const res = await fetchImpl(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
      headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' },
      signal,
    });
    if (res.ok) {
      const html = await res.text();
      const hits = parseDuckDuckGoHtml(html, limit);
      if (hits.length > 0) return { provider: 'duckduckgo', hits };
    }
  } catch {
    /* 继续试必应兜底 */
  }

  // 2. 国内网络直连 DuckDuckGo 受限时，尝试必应中文轻量解析
  const res = await fetchImpl(`https://cn.bing.com/search?q=${encodeURIComponent(query)}&count=${limit}`, {
    headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9' },
    signal,
  });
  if (!res.ok) throw new Error(`公共网页检索返回 HTTP ${res.status}`);
  const html = await res.text();
  return { provider: 'bing-web', hits: parseBingHtml(html, limit) };
}

function combineSignal(external?: AbortSignal, timeoutMs = DEFAULT_TIMEOUT_MS): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!external) return timeout;
  return AbortSignal.any([external, timeout]);
}

/** 统一联网搜索入口 */
export async function executeWebSearch(
  query: string,
  options: {
    limit?: number;
    config?: NativeWebSearchConfig;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  } = {},
): Promise<WebSearchOutcome> {
  const q = query.trim();
  if (!q) throw new Error('搜索关键词不能为空');
  const config = options.config ?? getNativeWebSearchConfig();
  if (!config.enabled) {
    throw new Error('联网搜索功能已在内置 Agent 设置中关闭');
  }
  const limit = Math.min(Math.max(Math.round(options.limit ?? config.maxResults), 1), 15);
  const fetchImpl = options.fetchImpl ?? fetch;
  const signal = combineSignal(options.signal);

  const tryConfigured = async (): Promise<WebSearchOutcome | null> => {
    const p = config.provider;
    if (p === 'duckduckgo') return null;
    if (p === 'searxng') {
      if (!config.baseUrl) return null;
      const hits = await searchSearxng(q, config.baseUrl, limit, fetchImpl, signal);
      return { provider: 'searxng', query: q, hits };
    }
    if (!config.apiKey) return null;
    if (p === 'bocha' || p === 'auto') {
      const hits = await searchBocha(q, config.apiKey, limit, fetchImpl, signal);
      return { provider: 'bocha', query: q, hits };
    }
    if (p === 'tavily') {
      const hits = await searchTavily(q, config.apiKey, limit, fetchImpl, signal);
      return { provider: 'tavily', query: q, hits };
    }
    if (p === 'serper') {
      const hits = await searchSerper(q, config.apiKey, limit, fetchImpl, signal);
      return { provider: 'serper', query: q, hits };
    }
    if (p === 'exa') {
      const hits = await searchExa(q, config.apiKey, limit, fetchImpl, signal);
      return { provider: 'exa', query: q, hits };
    }
    return null;
  };

  let primaryError = '';
  try {
    const primary = await tryConfigured();
    if (primary) return primary;
  } catch (error: any) {
    primaryError = error?.message ? String(error.message) : String(error);
  }

  if (!config.fallbackDuckDuckGo && config.provider !== 'duckduckgo') {
    throw new Error(
      primaryError
        ? `联网搜索失败：${primaryError}`
        : '尚未配置联网搜索 API Key（可到 设置 → 内置 Agent 控制台 → 搜索与工具 配置博查/Tavily/Serper/SearXNG，或开启免 Key 公共检索兜底）',
    );
  }

  const fallback = await searchPublicFallback(q, limit, fetchImpl, signal);
  return {
    provider: fallback.provider,
    query: q,
    hits: fallback.hits,
    fallbackUsed: true,
    ...(primaryError ? { warning: `主搜索失败（${primaryError}），已回退公共网页检索` } : {}),
  };
}

/** 抓取网页并抽取干净正文 */
export async function executeWebFetch(
  rawUrl: string,
  options: { maxChars?: number; fetchImpl?: typeof fetch; signal?: AbortSignal } = {},
): Promise<WebFetchOutcome> {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`无效的网址：${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('仅支持抓取 http / https 网页');
  }
  if (isBlockedFetchHost(parsed.hostname)) {
    throw new Error(`出于安全策略，禁止抓取内网或本机地址：${parsed.hostname}`);
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const res = await fetchImpl(parsed.toString(), {
    headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5' },
    redirect: 'follow',
    signal: combineSignal(options.signal, 25_000),
  });
  if (!res.ok) throw new Error(`网页抓取返回 HTTP ${res.status}`);

  const finalUrl = res.url || parsed.toString();
  try {
    if (isBlockedFetchHost(new URL(finalUrl).hostname)) {
      throw new Error('重定向目标为内网地址，已拦截');
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes('内网')) throw error;
  }

  const maxChars = Math.min(Math.max(options.maxChars ?? FETCH_MAX_CHARS, 1000), 40_000);
  const buffer = await res.arrayBuffer();
  const sliced = buffer.byteLength > FETCH_MAX_BYTES ? buffer.slice(0, FETCH_MAX_BYTES) : buffer;
  const rawText = new TextDecoder('utf-8', { fatal: false }).decode(sliced);
  const contentType = (res.headers.get('content-type') || '').toLowerCase();

  if (contentType.includes('text/plain') || contentType.includes('application/json') || contentType.includes('text/markdown')) {
    const truncated = rawText.length > maxChars;
    return {
      url: finalUrl,
      title: '',
      content: truncated ? `${rawText.slice(0, maxChars)}\n\n[正文已截断]` : rawText,
      truncated,
    };
  }

  const extracted = extractReadableText(rawText, maxChars);
  return {
    url: finalUrl,
    title: extracted.title,
    content: extracted.content,
    truncated: extracted.truncated,
  };
}
