import dns from 'node:dns';
import net from 'node:net';
import { Agent as UndiciAgent } from 'undici';
import { redactSecrets } from '../lib/redact.js';
import {
  getNativeWebSearchConfig,
  resolveDeepSeekOfficialApiKey,
  type NativeWebSearchConfig,
} from './nativeConfig.js';

/**
 * 原生联网搜索与网页正文提取（零外部依赖）。
 *
 * 双轨策略：
 *  1. 优先使用用户在配置页选择的搜索服务商（DeepSeek Search/Fetch API、DeepSeek Messages 网页搜索、
 *     博查 Bocha / Tavily / Serper / Exa / 自建 SearXNG），其中 DeepSeek 支持留空自动复用官方模型 Key；
 *  2. 未配置 API Key 或主搜索不可用（且开启兜底）时，自动回退免 Key 公共网页检索（DuckDuckGo HTML / 必应中文轻量解析），
 *     保障客户调研与公司工商全名核验开箱即用。
 *  3. `webFetch` 带 SSRF 防护与轻量 HTML → 纯文本清洗，选用 DeepSeek 搜索 API 时优先走 `/v1/tools/fetch` 拿干净 Markdown，
 *     不可用时自动回退本地直连抓取。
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

/** DeepSeek 官方新版 Search / Fetch API 默认基础地址（追加 `/search` 与 `/fetch`） */
export const DEEPSEEK_WEB_API_BASE_URL = 'https://api.deepseek.com/v1/tools';
/** DeepSeek 官方 Messages 网页搜索默认基础地址（追加 `/messages`） */
export const DEEPSEEK_MESSAGES_SEARCH_BASE_URL = 'https://api.deepseek.com/anthropic/v1';
const DEEPSEEK_MESSAGES_DEFAULT_MODEL = 'deepseek-v4-flash';
const DEEPSEEK_MESSAGES_FALLBACK_MODEL = 'deepseek-chat';

/** 规范化 DeepSeek Search / Fetch API 端点地址 */
export function resolveDeepSeekToolsEndpoint(baseUrl: string, op: 'search' | 'fetch'): string {
  const trimmed = (baseUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) return `${DEEPSEEK_WEB_API_BASE_URL}/${op}`;
  if (trimmed.endsWith(`/${op}`)) return trimmed;
  const other = op === 'search' ? 'fetch' : 'search';
  if (trimmed.endsWith(`/${other}`)) return `${trimmed.slice(0, -(other.length + 1))}/${op}`;
  if (/\/v\d+\/tools$/i.test(trimmed) || trimmed.endsWith('/tools')) return `${trimmed}/${op}`;
  if (/\/v\d+$/i.test(trimmed)) return `${trimmed}/tools/${op}`;
  return `${trimmed}/v1/tools/${op}`;
}

/** 规范化 DeepSeek Anthropic 兼容 Messages 搜索端点地址 */
export function resolveDeepSeekMessagesEndpoint(baseUrl: string): string {
  const trimmed = (baseUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) return `${DEEPSEEK_MESSAGES_SEARCH_BASE_URL}/messages`;
  if (trimmed.endsWith('/messages')) return trimmed;
  if (/\/v\d+$/i.test(trimmed)) return `${trimmed}/messages`;
  if (trimmed.endsWith('/anthropic')) return `${trimmed}/v1/messages`;
  return `${trimmed}/anthropic/v1/messages`;
}

async function extractApiErrorDetail(res: Response): Promise<string> {
  try {
    const json: any = await res.json();
    const detail = typeof json?.error === 'string'
      ? json.error
      : typeof json?.error?.message === 'string'
        ? json.error.message
        : typeof json?.message === 'string'
          ? json.message
          : '';
    return detail ? `: ${detail}` : '';
  } catch {
    return '';
  }
}

function safeResolveOfficialDeepSeekKey(): string {
  try {
    return resolveDeepSeekOfficialApiKey();
  } catch {
    return (process.env.DEEPSEEK_API_KEY || '').trim();
  }
}

function safeGetWebSearchConfig(): NativeWebSearchConfig | null {
  try {
    return getNativeWebSearchConfig();
  } catch {
    return null;
  }
}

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

function isBlockedIpv4Octets(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function parseIpv6Groups(raw: string): number[] | null {
  let text = raw.toLowerCase();
  const zoneIdx = text.indexOf('%');
  if (zoneIdx >= 0) text = text.slice(0, zoneIdx);

  // 处理尾部的嵌入 IPv4（如 ::ffff:127.0.0.1）
  const lastColon = text.lastIndexOf(':');
  if (lastColon >= 0 && text.slice(lastColon + 1).includes('.')) {
    const v4Part = text.slice(lastColon + 1);
    if (net.isIP(v4Part) !== 4) return null;
    const octets = v4Part.split('.').map(Number);
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = text.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const parts = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (parts.length !== 8) return null;

  const groups: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    groups.push(Number.parseInt(part, 16));
  }
  return groups;
}

function isBlockedIpv6(host: string): boolean {
  const g = parseIpv6Groups(host);
  if (!g) return true;
  // :: 未指定地址、::1 环回
  const allZeroExceptLast = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0;
  if (allZeroExceptLast && (g[7] === 0 || g[7] === 1)) return true;
  // ::ffff:0:0/96（IPv4-mapped IPv6）与 64:ff9b::/96（NAT64）与 ::/96（IPv4-compatible）
  const isV4Mapped = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && (g[5] === 0xffff || g[5] === 0);
  const isNat64 = g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
  if (isV4Mapped || isNat64) {
    const a = (g[6] >> 8) & 0xff;
    const b = g[6] & 0xff;
    const c = (g[7] >> 8) & 0xff;
    const d = g[7] & 0xff;
    if (isBlockedIpv4Octets(a, b, c, d)) return true;
  }
  // fc00::/7 (ULA), fe80::/10 (link-local), fec0::/10 (deprecated site-local), ff00::/8 (multicast), 2001:db8::/32 (doc)
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  if ((g[0] & 0xffc0) === 0xfe80) return true;
  if ((g[0] & 0xffc0) === 0xfec0) return true;
  if ((g[0] & 0xff00) === 0xff00) return true;
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
  return false;
}

/** 拦截私网 / 环回 / IPv4-mapped IPv6 / 云元数据地址，防止 SSRF */
export function isBlockedFetchHost(hostname: string): boolean {
  const host = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (!host) return true;
  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
  ) {
    return true;
  }
  const withoutZone = host.includes('%') ? host.slice(0, host.indexOf('%')) : host;
  const ipType = net.isIP(withoutZone);
  if (ipType === 4) {
    const parts = withoutZone.split('.').map(Number);
    return isBlockedIpv4Octets(parts[0], parts[1], parts[2], parts[3]);
  }
  if (ipType === 6) {
    return isBlockedIpv6(host);
  }
  return false;
}

export type FetchLookupImpl = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

const MAX_FETCH_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** 建连级 SSRF 防护 Dispatcher：在 TCP 建连前校验 DNS 解析出的全部 IP，防止 DNS Rebinding */
let safeFetchDispatcher: UndiciAgent | null = null;
function getSafeFetchDispatcher(): UndiciAgent {
  if (!safeFetchDispatcher) {
    safeFetchDispatcher = new UndiciAgent({
      connect: {
        lookup: (hostname, options, callback) => {
          dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
            if (err) {
              callback(err, []);
              return;
            }
            const list = Array.isArray(addresses) ? addresses : [];
            if (!list.length) {
              callback(new Error(`无法解析目标主机：${hostname}`), []);
              return;
            }
            for (const entry of list) {
              if (isBlockedFetchHost(entry.address)) {
                callback(new Error(`出于安全策略，目标域名解析到内网或本机地址（${entry.address}），已拦截`), []);
                return;
              }
            }
            if ((options as any)?.all) {
              callback(null, list);
            } else {
              callback(null, list[0].address, list[0].family);
            }
          });
        },
      },
    });
  }
  return safeFetchDispatcher;
}

async function assertSafeUrlTarget(target: URL, lookupImpl?: FetchLookupImpl): Promise<void> {
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new Error('仅支持抓取 http / https 网页');
  }
  if (isBlockedFetchHost(target.hostname)) {
    throw new Error(`出于安全策略，禁止抓取内网或本机地址：${target.hostname}`);
  }
  if (lookupImpl && net.isIP(target.hostname.replace(/^\[|\]$/g, '')) === 0) {
    const records = await lookupImpl(target.hostname);
    for (const rec of records) {
      if (isBlockedFetchHost(rec.address)) {
        throw new Error(`出于安全策略，目标域名解析到内网或本机地址（${rec.address}），已拦截`);
      }
    }
  }
}

/** 流式读取响应体并在达到字节上限时立刻断流，避免大响应 / 压缩炸弹打爆内存 */
async function readResponseBytesLimited(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (!res.body) {
    const buf = await res.arrayBuffer();
    return new Uint8Array(buf.byteLength > maxBytes ? buf.slice(0, maxBytes) : buf);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const remaining = maxBytes - total;
      if (value.byteLength >= remaining) {
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * 专业搜索 API 适配器
 * ------------------------------------------------------------------ */

/** 解析 DeepSeek Messages (`web_search_20250305`) 响应中的搜索结果与引用摘要 */
export function parseDeepSeekMessagesSearchResponse(payload: unknown, limit: number): WebSearchHit[] {
  const blocks = Array.isArray((payload as any)?.content) ? (payload as any).content : [];
  const resultBlocks = blocks.filter((b: any) => b && b.type === 'web_search_tool_result');
  if (resultBlocks.length === 0) {
    throw new Error('DeepSeek Messages 未返回 web_search_tool_result 结果块（当前端点或模型可能未启用原生联网搜索）');
  }

  const citationMap = new Map<string, string>();
  for (const block of blocks) {
    if (block?.type !== 'text' || !Array.isArray(block.citations)) continue;
    for (const cite of block.citations) {
      const url = typeof cite?.url === 'string' ? cite.url.trim() : '';
      const text = typeof cite?.cited_text === 'string' ? cite.cited_text.trim() : '';
      if (url && text && !citationMap.has(url)) citationMap.set(url, text);
    }
  }

  const seen = new Set<string>();
  const hits: WebSearchHit[] = [];
  for (const block of resultBlocks) {
    const items = Array.isArray(block.content) ? block.content : [];
    for (const item of items) {
      if (item?.type !== 'web_search_result') continue;
      const url = typeof item.url === 'string' ? item.url.trim() : '';
      if (!url || seen.has(url)) continue;
      seen.add(url);
      const title = typeof item.title === 'string' ? item.title.trim() : '';
      const rawSnippet = typeof item.snippet === 'string' ? item.snippet.trim() : '';
      const snippet = rawSnippet || citationMap.get(url) || '';
      const source = typeof item.page_age === 'string' && item.page_age.trim() ? item.page_age.trim() : undefined;
      hits.push({ title, url, snippet, ...(source ? { source } : {}) });
      if (hits.length >= limit) return hits;
    }
  }
  return hits;
}

async function searchDeepSeekApi(
  query: string,
  apiKey: string,
  baseUrl: string,
  limit: number,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<WebSearchHit[]> {
  const endpoint = resolveDeepSeekToolsEndpoint(baseUrl, 'search');
  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: `Bearer ${apiKey}`,
      'user-agent': UA,
    },
    body: JSON.stringify({ query, count: limit, need_content: false }),
    signal,
  });
  if (!res.ok) {
    const detail = await extractApiErrorDetail(res);
    throw new Error(`DeepSeek 搜索 API 返回 HTTP ${res.status}${detail}`);
  }
  const json: any = await res.json();
  if (!json || !Array.isArray(json.results)) {
    throw new Error('DeepSeek 搜索 API 返回了无效的响应格式');
  }
  return json.results
    .slice(0, limit)
    .map((item: any) => ({
      title: typeof item?.title === 'string' ? item.title.trim() : '',
      url: typeof item?.url === 'string' ? item.url.trim() : '',
      snippet: typeof item?.summary === 'string' && item.summary.trim()
        ? item.summary.trim()
        : typeof item?.snippet === 'string'
          ? item.snippet.trim()
          : '',
      ...(typeof item?.date === 'string' && item.date.trim() ? { source: item.date.trim() } : {}),
    }))
    .filter((h: WebSearchHit) => Boolean(h.url));
}

async function searchDeepSeekMessages(
  query: string,
  apiKey: string,
  baseUrl: string,
  limit: number,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<WebSearchHit[]> {
  const endpoint = resolveDeepSeekMessagesEndpoint(baseUrl);
  const maxUses = Math.min(Math.max(Math.ceil(limit / 2), 2), 5);
  const send = (model: string) =>
    fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'x-api-key': apiKey,
        authorization: `Bearer ${apiKey}`,
        'anthropic-version': '2023-06-01',
        'user-agent': UA,
      },
      body: JSON.stringify({
        model,
        max_tokens: 4096,
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: `Perform a web search for the query: ${query}` }],
          },
        ],
        tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: maxUses }],
        thinking: { type: 'disabled' },
      }),
      signal,
    });

  let res = await send(DEEPSEEK_MESSAGES_DEFAULT_MODEL);
  if (!res.ok && (res.status === 400 || res.status === 404)) {
    const detail = await extractApiErrorDetail(res);
    if (/model|not.?found|does not exist/i.test(detail)) {
      res = await send(DEEPSEEK_MESSAGES_FALLBACK_MODEL);
    } else {
      throw new Error(`DeepSeek 网页搜索（Messages）返回 HTTP ${res.status}${detail}`);
    }
  }
  if (!res.ok) {
    const detail = await extractApiErrorDetail(res);
    throw new Error(`DeepSeek 网页搜索（Messages）返回 HTTP ${res.status}${detail}`);
  }
  const json = await res.json();
  return parseDeepSeekMessagesSearchResponse(json, limit);
}

async function fetchViaDeepSeekApi(
  url: string,
  apiKey: string,
  baseUrl: string,
  maxChars: number,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<WebFetchOutcome> {
  const endpoint = resolveDeepSeekToolsEndpoint(baseUrl, 'fetch');
  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: `Bearer ${apiKey}`,
      'user-agent': UA,
    },
    body: JSON.stringify({ url }),
    signal,
  });
  if (!res.ok) {
    const detail = await extractApiErrorDetail(res);
    throw new Error(`DeepSeek Fetch API 返回 HTTP ${res.status}${detail}`);
  }
  const json: any = await res.json();
  if (!json || typeof json.content !== 'string' || !json.content.trim()) {
    throw new Error('DeepSeek Fetch API 未返回有效网页正文');
  }
  const text = json.content.trim();
  const headingMatch = /^#\s+(.+)$/m.exec(text);
  const title = headingMatch ? headingMatch[1].trim().slice(0, 200) : '';
  const truncated = text.length > maxChars;
  return {
    url,
    title,
    content: truncated ? `${text.slice(0, maxChars)}\n\n[正文已截断，仅保留前 ${maxChars} 字]` : text,
    truncated,
  };
}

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
    /** 可选覆盖 DeepSeek 官方模型 Key（用于单测或调用方显式注入；缺省按本机模型配置自动复用） */
    officialApiKey?: string;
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

  const resolveDeepSeekKey = (): string => {
    if (config.apiKey) return config.apiKey;
    if (options.officialApiKey !== undefined) return options.officialApiKey.trim();
    // 显式传 config 且处于 auto 模式时，避免外部宿主环境变量干扰纯离线单测；其余真实运行场景自动复用官方模型 Key
    if (options.config && config.provider === 'auto') return '';
    return safeResolveOfficialDeepSeekKey();
  };

  const tryConfigured = async (): Promise<WebSearchOutcome | null> => {
    const p = config.provider;
    if (p === 'duckduckgo') return null;
    if (p === 'deepseek') {
      const key = resolveDeepSeekKey();
      if (!key) return null;
      const hits = await searchDeepSeekApi(q, key, config.baseUrl, limit, fetchImpl, signal);
      return { provider: 'deepseek', query: q, hits };
    }
    if (p === 'deepseek-messages') {
      const key = resolveDeepSeekKey();
      if (!key) return null;
      const hits = await searchDeepSeekMessages(q, key, config.baseUrl, limit, fetchImpl, signal);
      return { provider: 'deepseek-messages', query: q, hits };
    }
    if (p === 'searxng') {
      if (!config.baseUrl) return null;
      const hits = await searchSearxng(q, config.baseUrl, limit, fetchImpl, signal);
      return { provider: 'searxng', query: q, hits };
    }
    if (p === 'auto') {
      if (config.apiKey) {
        const hits = await searchBocha(q, config.apiKey, limit, fetchImpl, signal);
        return { provider: 'bocha', query: q, hits };
      }
      const deepseekKey = resolveDeepSeekKey();
      if (deepseekKey) {
        try {
          const hits = await searchDeepSeekApi(q, deepseekKey, config.baseUrl, limit, fetchImpl, signal);
          return { provider: 'deepseek', query: q, hits };
        } catch {
          const hits = await searchDeepSeekMessages(q, deepseekKey, config.baseUrl, limit, fetchImpl, signal);
          return { provider: 'deepseek-messages', query: q, hits };
        }
      }
      return null;
    }
    if (!config.apiKey) return null;
    if (p === 'bocha') {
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
        : '尚未配置联网搜索 API Key（可到 设置 → 内置 Agent 控制台 → 搜索与工具 配置 DeepSeek/博查/Tavily/Serper/SearXNG，或开启免 Key 公共检索兜底）',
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
  options: {
    maxChars?: number;
    config?: NativeWebSearchConfig;
    officialApiKey?: string;
    fetchImpl?: typeof fetch;
    lookupImpl?: FetchLookupImpl;
    signal?: AbortSignal;
  } = {},
): Promise<WebFetchOutcome> {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`无效的网址：${redactSecrets(rawUrl)}`);
  }
  await assertSafeUrlTarget(parsed, options.lookupImpl);

  const fetchImpl = options.fetchImpl ?? fetch;
  const useSafeDispatcher = !options.fetchImpl;
  const maxChars = Math.min(Math.max(options.maxChars ?? FETCH_MAX_CHARS, 1000), 40_000);
  const fetchSignal = combineSignal(options.signal, 25_000);

  // 当用户选用 DeepSeek 搜索 API（/v1/tools）时，优先走 DeepSeek Fetch API 获取干净 Markdown；失败自动回退本地直连抓取
  const activeConfig = options.config ?? safeGetWebSearchConfig();
  if (activeConfig?.enabled && activeConfig.provider === 'deepseek') {
    const deepseekKey = activeConfig.apiKey
      || (options.officialApiKey !== undefined ? options.officialApiKey.trim() : safeResolveOfficialDeepSeekKey());
    if (deepseekKey) {
      try {
        return await fetchViaDeepSeekApi(
          parsed.toString(),
          deepseekKey,
          activeConfig.baseUrl,
          maxChars,
          fetchImpl,
          fetchSignal,
        );
      } catch {
        /* DeepSeek Fetch API 不可用时平滑回退本地直连 HTTP 抓取 */
      }
    }
  }

  let currentUrl = parsed;
  let res: Response | null = null;
  for (let hop = 0; hop <= MAX_FETCH_REDIRECTS; hop += 1) {
    const init: Record<string, unknown> = {
      headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5' },
      redirect: 'manual',
      signal: fetchSignal,
      ...(useSafeDispatcher ? { dispatcher: getSafeFetchDispatcher() } : {}),
    };
    const nextRes = await fetchImpl(currentUrl.toString(), init as RequestInit);
    if (REDIRECT_STATUSES.has(nextRes.status)) {
      const location = nextRes.headers.get('location');
      await nextRes.body?.cancel().catch(() => {});
      if (!location) {
        throw new Error(`网页抓取返回 HTTP ${nextRes.status}`);
      }
      if (hop >= MAX_FETCH_REDIRECTS) {
        throw new Error('网页重定向次数过多，已中止抓取');
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new Error('网页返回了无效的重定向地址，已拦截');
      }
      await assertSafeUrlTarget(nextUrl, options.lookupImpl);
      currentUrl = nextUrl;
      continue;
    }
    res = nextRes;
    break;
  }

  if (!res) throw new Error('网页抓取未能获得响应');
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`网页抓取返回 HTTP ${res.status}`);
  }

  const finalUrl = res.url || currentUrl.toString();
  try {
    if (isBlockedFetchHost(new URL(finalUrl).hostname)) {
      await res.body?.cancel().catch(() => {});
      throw new Error('重定向目标为内网地址，已拦截');
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes('内网')) throw error;
  }

  const sliced = await readResponseBytesLimited(res, FETCH_MAX_BYTES);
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
