import { resolveNativeModelEndpoint, type ResolvedAgentEndpoint } from '../assistant/nativeConfig.js';
import { expandBuiltinSynonyms } from '../lib/searchSynonyms.js';

/**
 * 搜索同义词实时扩展（方案 C 优先 + 只读内置词表兜底）。
 *
 * 策略：
 *  1. 优先调用内置 Agent 已配置的模型，为当前查询实时生成高精度的同义词 / 简称 / 中英对照词；
 *  2. 成功结果按「模型路由 + 归一化查询」做内存 LRU + TTL 缓存，重复查询零延迟；
 *  3. 未配置模型、网络异常、超时或模型未给出有效同义词时，自动静默回退到代码内置的只读预置词表
 *     （DEFAULT_SEARCH_SYNONYMS），确保离线、无 Key 或弱网环境下检索照常工作且不拖垮搜索。
 */

export const AI_SYNONYM_TIMEOUT_MS = 4000;
export const AI_SYNONYM_MAX_TOKENS = 1024;
export const AI_SYNONYM_MAX_TERMS = 6;
export const AI_SYNONYM_CACHE_MAX = 256;
export const AI_SYNONYM_CACHE_TTL_MS = 30 * 60 * 1000;

export type SynonymSource = 'ai' | 'builtin' | 'none';

export interface SynonymResolution {
  terms: string[];
  source: SynonymSource;
  cached?: boolean;
}

export interface AiSynonymRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  pick: (json: any) => string;
}

export interface AiSynonymDeps {
  /** 覆盖模型端点解析（用于单测或调用方显式指定路由） */
  resolveEndpoint?: () => ResolvedAgentEndpoint | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  /** 跳过共享内存缓存（默认不跳过；注入自定义 fetchImpl 时若未传则自动跳过避免污染缓存） */
  bypassCache?: boolean;
}

interface CacheEntry {
  terms: string[];
  expiresAt: number;
}

const synonymCache = new Map<string, CacheEntry>();

export function clearAiSynonymCache(): void {
  synonymCache.clear();
}

function cacheGet(key: string, currentMs: number): string[] | undefined {
  const hit = synonymCache.get(key);
  if (!hit) return undefined;
  if (hit.expiresAt <= currentMs) {
    synonymCache.delete(key);
    return undefined;
  }
  // 刷新 LRU 位置
  synonymCache.delete(key);
  synonymCache.set(key, hit);
  return hit.terms;
}

function cacheSet(key: string, terms: string[], currentMs: number): void {
  if (synonymCache.has(key)) synonymCache.delete(key);
  synonymCache.set(key, { terms, expiresAt: currentMs + AI_SYNONYM_CACHE_TTL_MS });
  while (synonymCache.size > AI_SYNONYM_CACHE_MAX) {
    const oldest = synonymCache.keys().next().value;
    if (oldest === undefined) break;
    synonymCache.delete(oldest);
  }
}

function joinUrl(base: string, suffix: string): string {
  return `${base.replace(/\/+$/, '')}${suffix}`;
}

function anthropicMessagesUrl(base: string): string {
  const trimmed = base.replace(/\/+$/, '');
  return /\/v\d+$/.test(trimmed) ? `${trimmed}/messages` : `${trimmed}/v1/messages`;
}

const pickChatCompletions = (json: any): string => {
  const content = json?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((b: any) => (typeof b?.text === 'string' ? b.text : '')).join('');
  return '';
};

const pickResponses = (json: any): string => {
  if (typeof json?.output_text === 'string') return json.output_text;
  const output = Array.isArray(json?.output) ? json.output : [];
  const parts: string[] = [];
  for (const item of output) {
    const content = Array.isArray(item?.content) ? item.content : [];
    for (const block of content) if (typeof block?.text === 'string') parts.push(block.text);
  }
  return parts.join('');
};

const pickAnthropic = (json: any): string => {
  const content = Array.isArray(json?.content) ? json.content : [];
  return content.map((b: any) => (typeof b?.text === 'string' ? b.text : '')).join('');
};

/** 构造同义词扩展提示词：约束短词、逗号分隔、严禁闲聊与泛化 */
export function buildAiSynonymPrompt(query: string): string {
  const clean = query.trim().slice(0, 80);
  return [
    '你是个人知识库的全文检索同义词扩展助手。',
    '请为用户搜索词给出最贴切的同义词、近义表达、常见简称/全称或中英对照词，用于在本地知识库里提升检索召回率。',
    '要求：',
    `1. 只输出同义/近义检索词，用英文逗号分隔，最多 ${AI_SYNONYM_MAX_TERMS} 个词。`,
    '2. 只给高度等价或常用替换词，不要给泛泛的相关词，不要输出单字，不要重复原查询词。',
    '3. 如果没有明确同义词（如纯数字、无意义字符或特定编号），只输出 NONE。',
    '4. 不要解释、不要编号、不要换行，直接输出词列表。',
    '',
    `搜索词：${clean}`,
  ].join('\n');
}

/** 按端点线协议构造一次性补全请求（纯函数，便于单测验证三种协议） */
export function buildAiSynonymRequest(endpoint: ResolvedAgentEndpoint, query: string): AiSynonymRequest | null {
  const apiKey = (endpoint.apiKey || '').trim();
  const baseUrl = (endpoint.baseUrl || '').trim();
  const model = (endpoint.model || '').trim();
  if (!apiKey || !baseUrl || !model) return null;

  const prompt = buildAiSynonymPrompt(query);
  if (endpoint.api === 'anthropic-messages') {
    return {
      url: anthropicMessagesUrl(baseUrl),
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: {
        model,
        max_tokens: AI_SYNONYM_MAX_TOKENS,
        messages: [{ role: 'user', content: prompt }],
      },
      pick: pickAnthropic,
    };
  }
  if (endpoint.api === 'openai-responses') {
    return {
      url: joinUrl(baseUrl, '/responses'),
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: {
        model,
        input: prompt,
        max_output_tokens: AI_SYNONYM_MAX_TOKENS,
      },
      pick: pickResponses,
    };
  }
  return {
    url: joinUrl(baseUrl, '/chat/completions'),
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: {
      model,
      messages: [{ role: 'user', content: prompt }],
      max_tokens: AI_SYNONYM_MAX_TOKENS,
      temperature: 0.1,
      stream: false,
    },
    pick: pickChatCompletions,
  };
}

const EMPTY_MARKERS = new Set(['none', 'null', 'n/a', 'na', '无', '没有', '暂无', '空', '无同义词']);
const SENTENCE_PUNCT = /[。！？!?：:（）()【】[\]{}<>《》]/;

/** 清洗模型返回的同义词列表：去装饰、滤掉单字/长句/原查询子串，去重并限长 */
export function parseAiSynonymResponse(raw: string, query: string, maxTerms = AI_SYNONYM_MAX_TERMS): string[] {
  const cleaned = String(raw || '')
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/^```[^\n]*\n?|\n?```$/g, ''))
    .trim();
  if (!cleaned) return [];

  const withoutPrefix = cleaned.replace(/^(?:同义词|近义词|扩展词|结果|synonyms?)\s*[:：]\s*/i, '');
  if (EMPTY_MARKERS.has(withoutPrefix.trim().toLowerCase())) return [];

  const queryLower = query.trim().toLowerCase();
  const seen = new Set<string>();
  const terms: string[] = [];

  for (const part of withoutPrefix.split(/[,，、;；\r\n]+/)) {
    let token = part
      .replace(/^\s*(?:\d+[.)、]\s*|[-*•]\s*)/, '')
      .replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, '')
      .trim();
    if (!token) continue;
    const lower = token.toLowerCase();
    if (EMPTY_MARKERS.has(lower)) continue;
    if ([...token].length < 2 || [...token].length > 20) continue;
    if (SENTENCE_PUNCT.test(token)) continue;
    if ((token.match(/\s+/g)?.length || 0) > 2) continue;
    if (lower === queryLower || queryLower.includes(lower)) continue;
    if (seen.has(lower)) continue;
    seen.add(lower);
    terms.push(token);
    if (terms.length >= maxTerms) break;
  }
  return terms;
}

function builtinFallback(query: string): SynonymResolution {
  const builtin = expandBuiltinSynonyms(query);
  return builtin.length > 0 ? { terms: builtin, source: 'builtin' } : { terms: [], source: 'none' };
}

/**
 * 解析本次查询应并入检索的同义词：
 *  - 优先走 AI 实时扩词（命中缓存零延迟）；
 *  - 单字查询不调 AI；未配模型、网络失败、超时或模型无有效产出时自动回退只读内置词表。
 */
export async function resolveSearchSynonyms(
  query: string,
  deps: AiSynonymDeps = {},
): Promise<SynonymResolution> {
  const trimmed = query.trim();
  if ([...trimmed].length < 2) return { terms: [], source: 'none' };

  const resolveEndpoint = deps.resolveEndpoint ?? (() => resolveNativeModelEndpoint());
  const endpoint = resolveEndpoint();
  if (!endpoint) return builtinFallback(trimmed);

  const request = buildAiSynonymRequest(endpoint, trimmed);
  if (!request) return builtinFallback(trimmed);

  const currentMs = (deps.now ?? Date.now)();
  const useCache = deps.bypassCache !== undefined ? !deps.bypassCache : !deps.fetchImpl;
  const cacheKey = `${endpoint.provider}:${endpoint.model}:${trimmed.toLowerCase()}`;
  if (useCache) {
    const cached = cacheGet(cacheKey, currentMs);
    if (cached !== undefined) {
      if (cached.length > 0) return { terms: cached, source: 'ai', cached: true };
      return builtinFallback(trimmed);
    }
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(request.url, {
      method: 'POST',
      headers: request.headers,
      body: JSON.stringify(request.body),
      signal: AbortSignal.timeout(deps.timeoutMs ?? AI_SYNONYM_TIMEOUT_MS),
    });
    if (!res.ok) return builtinFallback(trimmed);
    const json: any = await res.json();
    const terms = parseAiSynonymResponse(request.pick(json), trimmed);
    if (useCache) cacheSet(cacheKey, terms, currentMs);
    if (terms.length > 0) return { terms, source: 'ai', cached: false };
    return builtinFallback(trimmed);
  } catch {
    return builtinFallback(trimmed);
  }
}
