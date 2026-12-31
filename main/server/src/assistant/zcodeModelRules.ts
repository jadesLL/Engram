import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../config.js';
import { compileModelOptionMap } from '../lib/modelOptionMap.js';

/**
 * ZCode 内置模型规则同步与解析。
 *
 * 与 zai-org/ZCode 的关系：
 *  - 直接复用其公开的规则发布链路：控制面 `/api/v1/client/configs` 给出 `builtin_provider_config_json`
 *    下载地址与刷新间隔，CDN 上是带 revision 的完整规则 JSON（Apache-2.0 仓库内的
 *    `config/provider/zcode-builtin.json` 同一格式）。
 *  - 解析语义对齐 ZCode `ModelConfigRules.resolve`：modelRules → modelApiRules → providerSiteRules
 *    → templateModelRules → builtinProviderModelRules，按数组顺序稀疏覆盖。
 *  - 只提取 Engram 运行时真正会用的字段：上下文窗口、最大输出、输入模态、思考档位及两段请求参数 map。
 *
 * 稳健性原则：规则只是「推荐填充」来源，任何网络 / 格式失败都静默降级为「无推荐」，
 * 绝不阻断用户手动保存模型；缓存 last-known-good 在本机数据目录，绝不发送用户密钥。
 */

export type EngramWireApi =
  | 'openai-completions'
  | 'openai-responses'
  | 'anthropic-messages'
  | 'google-generative-ai'
  | 'google-interactions';

export type ZcodeApiType =
  | 'openai-chat-completions'
  | 'openai-responses'
  | 'anthropic-messages'
  | 'google-generative-ai'
  | 'google-interactions';

const WIRE_TO_ZCODE_API: Record<EngramWireApi, ZcodeApiType> = {
  'openai-completions': 'openai-chat-completions',
  'openai-responses': 'openai-responses',
  'anthropic-messages': 'anthropic-messages',
  'google-generative-ai': 'google-generative-ai',
  'google-interactions': 'google-interactions',
};

export function zcodeApiTypeForWireApi(api: string): ZcodeApiType | null {
  return WIRE_TO_ZCODE_API[api as EngramWireApi] ?? null;
}

export type ZcodeModelInputModality = 'text' | 'image' | 'video';

export interface ZcodeModelSuggestion {
  contextWindow?: number;
  maxTokens?: number;
  input?: ZcodeModelInputModality[];
  reasoningEfforts?: Record<string, string>;
  reasoningLevelMap?: string;
  maxOutputTokensMap?: string;
}

export interface ZcodeResolveSource {
  readonly revision: number;
  readonly templateId?: string;
  readonly apiType: ZcodeApiType;
  readonly baseUrl?: string;
  readonly appliedRules: number;
}

export interface ZcodeResolveResult {
  readonly matched: boolean;
  readonly suggestion: ZcodeModelSuggestion;
  readonly source?: ZcodeResolveSource;
  readonly issue?: string;
}

export interface ZcodeRulesStatus {
  readonly revision: number | null;
  readonly fetchedAt: number | null;
  readonly sourceUrl: string | null;
  readonly refreshIntervalMs: number;
  readonly cached: boolean;
  readonly lastError: string | null;
}

/* ------------------------------------------------------------------ *
 * 规则的原始形态（与 ZCode JSON 对齐，字段全部可缺省）
 * ------------------------------------------------------------------ */

interface ModelInputFormatConfig {
  supportsText?: boolean;
  supportsImage?: boolean;
  supportsVideo?: boolean;
  supportsAudio?: boolean;
  supportsPdf?: boolean;
}

interface ModelOptionSpecsConfig {
  reasoningLevel?: {
    values?: readonly string[];
    map?: string;
  };
  maxOutputTokens?: {
    max?: number;
    map?: string;
  };
}

interface ModelConfigLayer {
  enabled?: boolean;
  properties?: {
    requiresMfjsToolSchema?: boolean;
    contextWindow?: number;
    inputFormat?: ModelInputFormatConfig;
    outputFormat?: { supportsText?: boolean };
    supportsToolCall?: boolean;
    supportsJsonSchemaOutput?: boolean;
    supportsNativeWebSearch?: boolean;
    supportsMidConversationSystem?: boolean;
  };
  optionSpecs?: ModelOptionSpecsConfig;
}

interface ParsedRule {
  readonly type: 'model' | 'model-api' | 'provider-site' | 'template-model' | 'provider-model';
  /** 是否针对具体模型/模板/站点（仅命中兜底 `.*` 规则时不返回推荐，避免把通用假设盖到未知模型上） */
  readonly specific: boolean;
  readonly modelMatch?: RegExp;
  readonly apiTypeMatch?: RegExp;
  readonly baseUrlMatch?: RegExp;
  readonly templateId?: string;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly config: ModelConfigLayer;
}

interface TemplateInfo {
  readonly templateId: string;
  readonly apiType?: string;
  readonly baseUrl?: string;
}

interface ParsedRuleset {
  readonly revision: number;
  readonly rules: readonly ParsedRule[];
  readonly templates: readonly TemplateInfo[];
  readonly raw: unknown;
}

const MAX_BODY_BYTES = 10_000_000;
const DEFAULT_REFRESH_INTERVAL_MS = 60 * 60 * 1_000;
const DEFAULT_CONTROL_ENDPOINT = 'https://zcode.z.ai/api/v1/client/configs';
const DEFAULT_ZCODE_APP_VERSION = '4.2.4';
const DEFAULT_ZCODE_PLATFORM = 'win32-x64';
const GITHUB_RAW_RULES_URL = 'https://raw.githubusercontent.com/zai-org/ZCode/main/config/provider/zcode-builtin.json';
const MIN_REFRESH_INTERVAL_SECONDS = 60;
const MAX_REFRESH_INTERVAL_SECONDS = 3600;
const FAILURE_BACKOFF_BASE_MS = 60_000;
const FAILURE_BACKOFF_MAX_MS = 60 * 60 * 1_000;

/** 与 ZCode `normalizeBaseURLForRuleMatch` 一致：host 大小写 / 默认端口 / 尾部斜杠归一，path 大小写保留 */
export function normalizeBaseUrlForRuleMatch(value: string): string | undefined {
  try {
    const parsed = new URL(value);
    const suffix = `${parsed.search}${parsed.hash}`;
    const serialized = parsed.toString();
    const endpoint = suffix.length === 0 ? serialized : serialized.slice(0, -suffix.length);
    return `${endpoint.replace(/\/+$/, '')}${suffix}`;
  } catch {
    return undefined;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function compilePattern(pattern: unknown, label: string): RegExp {
  if (typeof pattern !== 'string' || !pattern) throw new Error(`${label} 必须是非空正则`);
  const regex = new RegExp(`^(?:${pattern})$`, 'u');
  return regex;
}

function compileModelMatch(pattern: unknown, label: string): RegExp {
  if (typeof pattern !== 'string' || !pattern) throw new Error(`${label} 必须是非空正则`);
  // 模型名匹配忽略大小写，但不能改动真实请求里的模型 ID（对齐 ZCode matchesRule(..., true)）
  return new RegExp(`^(?:${pattern})$`, 'iu');
}

function matchPattern(regex: RegExp, value: string): boolean {
  regex.lastIndex = 0;
  return regex.test(value);
}

function validateAndCompileMaps(config: unknown, label: string): void {
  if (!isPlainObject(config)) return;
  const optionSpecs = config.optionSpecs;
  if (!isPlainObject(optionSpecs)) return;
  const reasoning = optionSpecs.reasoningLevel;
  if (isPlainObject(reasoning) && typeof reasoning.map === 'string') {
    compileModelOptionMap(reasoning.map, 'reasoningLevel');
  }
  const maxOutput = optionSpecs.maxOutputTokens;
  if (isPlainObject(maxOutput) && typeof maxOutput.map === 'string') {
    compileModelOptionMap(maxOutput.map, 'maxOutputTokens');
  }
  // 顶层结构非法时尽早抛错：由调用方整份丢弃这份规则包，回落 last-known-good。
  void label;
}

function parseRuleList(
  input: unknown,
  type: ParsedRule['type'],
): ParsedRule[] {
  if (!Array.isArray(input)) throw new Error(`modelConfigRules 缺少数组：${type}`);
  return input.map((raw, index) => {
    const label = `${type}[${index}]`;
    if (!isPlainObject(raw)) throw new Error(`${label} 不是对象`);
    const config = raw.config;
    if (!isPlainObject(config)) throw new Error(`${label}.config 缺失`);
    validateAndCompileMaps(config, label);
    const modelMatchText = typeof raw.modelMatch === 'string' ? raw.modelMatch : undefined;
    const specific = type === 'provider-site'
      || type === 'template-model'
      || type === 'provider-model'
      || (modelMatchText !== undefined && modelMatchText !== '.*');
    const rule: ParsedRule = {
      type,
      specific,
      config: config as ModelConfigLayer,
      ...(modelMatchText !== undefined
        ? { modelMatch: compileModelMatch(modelMatchText, `${label}.modelMatch`) }
        : {}),
      ...(typeof raw.apiTypeMatch === 'string'
        ? { apiTypeMatch: compilePattern(raw.apiTypeMatch, `${label}.apiTypeMatch`) }
        : {}),
      ...(typeof raw.baseUrlMatch === 'string'
        ? { baseUrlMatch: compilePattern(raw.baseUrlMatch, `${label}.baseUrlMatch`) }
        : {}),
      ...(typeof raw.templateId === 'string' ? { templateId: raw.templateId } : {}),
      ...(typeof raw.providerId === 'string' ? { providerId: raw.providerId } : {}),
      ...(typeof raw.modelId === 'string' ? { modelId: raw.modelId } : {}),
    };
    if (type === 'model' && !rule.modelMatch) throw new Error(`${label} 缺少 modelMatch`);
    if (type === 'model-api' && (!rule.modelMatch || !rule.apiTypeMatch)) {
      throw new Error(`${label} 缺少 modelMatch 或 apiTypeMatch`);
    }
    if (type === 'provider-site' && (!rule.modelMatch || !rule.baseUrlMatch)) {
      throw new Error(`${label} 缺少 modelMatch 或 baseUrlMatch`);
    }
    if (type === 'template-model' && (!rule.templateId || !rule.modelId)) {
      throw new Error(`${label} 缺少 templateId 或 modelId`);
    }
    if (type === 'provider-model' && (!rule.providerId || !rule.modelId)) {
      throw new Error(`${label} 缺少 providerId 或 modelId`);
    }
    return rule;
  });
}

function parseTemplates(input: unknown): TemplateInfo[] {
  if (!Array.isArray(input)) throw new Error('providerConfigRules 缺少 templateRules');
  const templates: TemplateInfo[] = [];
  for (const raw of input) {
    if (!isPlainObject(raw)) continue;
    if (typeof raw.templateId !== 'string' || !raw.templateId) continue;
    const config = isPlainObject(raw.config) ? raw.config : {};
    const api = isPlainObject(config.api) ? config.api : undefined;
    templates.push({
      templateId: raw.templateId,
      ...(typeof api?.type === 'string' ? { apiType: api.type } : {}),
      ...(typeof api?.baseUrl === 'string' ? { baseUrl: api.baseUrl } : {}),
    });
  }
  return templates;
}

function parseBuiltinRelease(raw: unknown): ParsedRuleset {
  if (!isPlainObject(raw)) throw new Error('ZCode 规则包不是对象');
  if (raw.schemaVersion !== 1) throw new Error(`不支持的 ZCode 规则 schemaVersion: ${String(raw.schemaVersion)}`);
  if (typeof raw.revision !== 'number' || !Number.isInteger(raw.revision) || raw.revision < 0) {
    throw new Error('ZCode 规则包 revision 非法');
  }
  const config = raw.config;
  if (!isPlainObject(config)) throw new Error('ZCode 规则包缺少 config');
  const providerConfigRules = config.providerConfigRules;
  const modelConfigRules = config.modelConfigRules;
  if (!isPlainObject(providerConfigRules) || !isPlainObject(modelConfigRules)) {
    throw new Error('ZCode 规则包缺少 providerConfigRules / modelConfigRules');
  }
  const templates = parseTemplates(providerConfigRules.templateRules);
  const rules = [
    ...parseRuleList(modelConfigRules.modelRules, 'model'),
    ...parseRuleList(modelConfigRules.modelApiRules, 'model-api'),
    ...parseRuleList(modelConfigRules.providerSiteRules, 'provider-site'),
    ...parseRuleList(modelConfigRules.templateModelRules, 'template-model'),
    ...parseRuleList(modelConfigRules.builtinProviderModelRules, 'provider-model'),
  ];
  return { revision: raw.revision, rules, templates, raw };
}

/* ------------------------------------------------------------------ *
 * 规则解析 / 覆盖
 * ------------------------------------------------------------------ */

function overlayConfig(base: unknown, next: unknown): unknown {
  if (next === undefined) return base;
  if (next === null) return null;
  if (!isPlainObject(next)) return next;
  const result: Record<string, unknown> = isPlainObject(base) ? { ...base } : {};
  for (const [key, value] of Object.entries(next)) {
    if (value === undefined) continue;
    if (value === null) {
      delete result[key];
      continue;
    }
    if (isPlainObject(value)) {
      result[key] = overlayConfig(result[key], value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

function extractSuggestion(layer: unknown): ZcodeModelSuggestion {
  if (!isPlainObject(layer)) return {};
  const properties = isPlainObject(layer.properties) ? layer.properties : {};
  const optionSpecs = isPlainObject(layer.optionSpecs) ? layer.optionSpecs : {};
  const suggestion: ZcodeModelSuggestion = {};

  if (typeof properties.contextWindow === 'number' && Number.isFinite(properties.contextWindow) && properties.contextWindow > 0) {
    suggestion.contextWindow = Math.round(properties.contextWindow);
  }

  const inputFormat = isPlainObject(properties.inputFormat) ? properties.inputFormat : {};
  const input: ZcodeModelInputModality[] = [];
  // Enram 的输入模态只有文本 / 图片 / 视频；ZCode 的 audio / pdf 在引擎里没有对应能力位，忽略。
  if (inputFormat.supportsText !== false) input.push('text');
  if (inputFormat.supportsImage === true) input.push('image');
  if (inputFormat.supportsVideo === true) input.push('video');
  if (input.length > 0) suggestion.input = input;

  const reasoning = isPlainObject(optionSpecs.reasoningLevel) ? optionSpecs.reasoningLevel : {};
  const values = Array.isArray(reasoning.values)
    ? reasoning.values.filter((value): value is string => typeof value === 'string' && /^[\p{L}\p{N}_.-]+$/u.test(value))
    : [];
  if (values.length > 0) {
    const efforts: Record<string, string> = {};
    for (const value of values) efforts[value] = value;
    suggestion.reasoningEfforts = efforts;
    if (typeof reasoning.map === 'string' && reasoning.map.trim()) {
      // 保存前再编译一次，坏表达式不写入模型配置。
      compileModelOptionMap(reasoning.map, 'reasoningLevel');
      suggestion.reasoningLevelMap = reasoning.map;
    }
  }

  const maxOutput = isPlainObject(optionSpecs.maxOutputTokens) ? optionSpecs.maxOutputTokens : {};
  if (typeof maxOutput.max === 'number' && Number.isFinite(maxOutput.max) && maxOutput.max > 0) {
    suggestion.maxTokens = Math.round(maxOutput.max);
  }
  if (typeof maxOutput.map === 'string' && maxOutput.map.trim()) {
    compileModelOptionMap(maxOutput.map, 'maxOutputTokens');
    suggestion.maxOutputTokensMap = maxOutput.map;
  }

  return suggestion;
}

export function resolveZcodeRuleset(
  ruleset: ParsedRuleset,
  input: {
    readonly modelId: string;
    readonly apiType: ZcodeApiType;
    readonly baseUrl?: string;
    readonly templateId?: string;
    readonly providerId?: string;
  },
): ZcodeResolveResult {
  const modelId = input.modelId.trim();
  if (!modelId) return { matched: false, suggestion: {} };
  const baseUrl = input.baseUrl == null ? undefined : normalizeBaseUrlForRuleMatch(input.baseUrl);
  let merged: unknown = {};
  let appliedRules = 0;
  let specificMatched = false;

  for (const rule of ruleset.rules) {
    if (rule.type === 'model' || rule.type === 'model-api' || rule.type === 'provider-site') {
      if (!rule.modelMatch || !matchPattern(rule.modelMatch, modelId)) continue;
      if (rule.type === 'model-api' || rule.type === 'provider-site') {
        if (rule.apiTypeMatch && !matchPattern(rule.apiTypeMatch, input.apiType)) continue;
      }
      if (rule.type === 'provider-site') {
        if (!rule.baseUrlMatch || baseUrl === undefined || !matchPattern(rule.baseUrlMatch, baseUrl)) continue;
      }
      merged = overlayConfig(merged, rule.config);
      appliedRules += 1;
      if (rule.specific) specificMatched = true;
      continue;
    }
    if (rule.type === 'template-model') {
      if (!input.templateId || rule.templateId !== input.templateId || rule.modelId !== modelId) continue;
      merged = overlayConfig(merged, rule.config);
      appliedRules += 1;
      specificMatched = true;
      continue;
    }
    if (rule.type === 'provider-model') {
      if (!input.providerId || rule.providerId !== input.providerId || rule.modelId !== modelId) continue;
      merged = overlayConfig(merged, rule.config);
      appliedRules += 1;
      specificMatched = true;
    }
  }

  // 只命中 `.*` 兜底规则时不给推荐：Engram 自己的默认窗口/输出/档位更符合手动配置，
  // 且 ZCode 协议级通用 map 会把多种厂商字段一起写进请求体，不适合未知模型。
  if (appliedRules === 0 || !specificMatched) return { matched: false, suggestion: {} };
  let suggestion: ZcodeModelSuggestion;
  try {
    suggestion = extractSuggestion(merged);
  } catch (error) {
    return {
      matched: false,
      suggestion: {},
      issue: error instanceof Error ? error.message : String(error),
    };
  }
  const source: ZcodeResolveSource = {
    revision: ruleset.revision,
    apiType: input.apiType,
    appliedRules,
    ...(input.templateId ? { templateId: input.templateId } : {}),
    ...(baseUrl ? { baseUrl } : {}),
  };
  return {
    matched: Object.keys(suggestion).length > 0,
    suggestion,
    source,
  };
}

/** 通过 ZCode 模板表按协议 + Base URL 反查模板身份（用于 templateModelRules 的精确规则）。 */
export function matchZcodeTemplateId(
  ruleset: ParsedRuleset,
  input: { readonly apiType: ZcodeApiType; readonly baseUrl?: string },
): string | undefined {
  const baseUrl = input.baseUrl == null ? undefined : normalizeBaseUrlForRuleMatch(input.baseUrl);
  if (!baseUrl) return undefined;
  const matches = ruleset.templates.filter((template) => (
    template.apiType === input.apiType &&
    typeof template.baseUrl === 'string' &&
    normalizeBaseUrlForRuleMatch(template.baseUrl) === baseUrl
  ));
  return matches.length === 1 ? matches[0]!.templateId : undefined;
}

/* ------------------------------------------------------------------ *
 * 缓存 / 远端同步
 * ------------------------------------------------------------------ */

interface CacheMeta {
  readonly revision: number;
  readonly fetchedAt: number;
  readonly sourceUrl: string | null;
  readonly refreshIntervalMs: number;
}

interface ControlPlaneResult {
  readonly kind: 'release';
  readonly release: unknown;
  readonly url: string;
  readonly refreshIntervalMs: number;
}

interface FetchedRelease extends ControlPlaneResult {
  readonly revision: number;
}

function positiveIntervalMs(seconds: unknown): number {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return DEFAULT_REFRESH_INTERVAL_MS;
  const clamped = Math.min(MAX_REFRESH_INTERVAL_SECONDS, Math.max(MIN_REFRESH_INTERVAL_SECONDS, Math.round(seconds)));
  return clamped * 1000;
}

async function readResponseJson(response: Response, url: string): Promise<unknown> {
  if (!response.ok) throw new Error(`${url} 返回 HTTP ${response.status}`);
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) throw new Error(`${url} 响应超过 10MB 上限`);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${url} 响应不是合法 JSON`);
  }
}

function assertSafeHttpUrl(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new Error('缺少规则下载地址');
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('规则下载地址不是合法 URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('规则下载地址只允许 http/https');
  if (parsed.username || parsed.password) throw new Error('规则下载地址不允许携带 userinfo');
  return value;
}

export interface ZcodeModelRulesOptions {
  readonly dataDir?: string;
  readonly fetchImpl?: typeof fetch;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  readonly controlEndpoint?: string;
  readonly appVersion?: string;
  readonly platform?: string;
  readonly timeoutMs?: number;
}

const CACHE_DIR_NAME = 'zcode-model-rules';
const CACHE_ACTIVE_FILE = 'active.json';
const CACHE_META_FILE = 'meta.json';

export class ZcodeModelRulesStore {
  readonly #dataDir: string;
  readonly #fetch: typeof fetch;
  readonly #env: NodeJS.ProcessEnv;
  readonly #now: () => number;
  readonly #controlEndpoint: string;
  readonly #appVersion: string;
  readonly #platform: string;
  readonly #timeoutMs: number;
  #ruleset: ParsedRuleset | null = null;
  #meta: CacheMeta | null = null;
  #nextRefreshAt = 0;
  #failureCount = 0;
  #lastError: string | null = null;
  #inFlight: Promise<void> | null = null;
  #loadedFromDisk = false;

  constructor(options: ZcodeModelRulesOptions = {}) {
    this.#dataDir = path.join(options.dataDir ?? DATA_DIR, CACHE_DIR_NAME);
    this.#fetch = options.fetchImpl ?? fetch;
    this.#env = options.env ?? process.env;
    this.#now = options.now ?? Date.now;
    this.#controlEndpoint = (options.controlEndpoint ?? '').trim() || DEFAULT_CONTROL_ENDPOINT;
    this.#appVersion = (options.appVersion ?? '').trim()
      || (this.#env.ENGRAM_ZCODE_APP_VERSION || '').trim()
      || DEFAULT_ZCODE_APP_VERSION;
    this.#platform = (options.platform ?? '').trim()
      || (this.#env.ENGRAM_ZCODE_PLATFORM || '').trim()
      || DEFAULT_ZCODE_PLATFORM;
    this.#timeoutMs = Math.max(1_000, Math.round(options.timeoutMs ?? 20_000));
  }

  get activeFilePath(): string {
    return path.join(this.#dataDir, CACHE_ACTIVE_FILE);
  }

  private get metaFilePath(): string {
    return path.join(this.#dataDir, CACHE_META_FILE);
  }

  status(): ZcodeRulesStatus {
    this.#loadFromDisk();
    return {
      revision: this.#ruleset?.revision ?? this.#meta?.revision ?? null,
      fetchedAt: this.#meta?.fetchedAt ?? null,
      sourceUrl: this.#meta?.sourceUrl ?? null,
      refreshIntervalMs: this.#meta?.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS,
      cached: Boolean(this.#ruleset),
      lastError: this.#lastError,
    };
  }

  /** 读取规则：优先 fresh 缓存；到期则尝试刷新一次，失败保留 last-known-good。 */
  async getRules(options: { readonly allowRefresh?: boolean } = {}): Promise<ParsedRuleset | null> {
    this.#loadFromDisk();
    const allowRefresh = options.allowRefresh !== false;
    if (this.#ruleset && this.#now() < this.#nextRefreshAt) return this.#ruleset;
    if (allowRefresh) {
      await this.refresh({ force: !this.#ruleset, timeoutMs: this.#ruleset ? 6_000 : 12_000 }).catch(() => {});
    }
    return this.#ruleset;
  }

  async refresh(options: { readonly force?: boolean; readonly timeoutMs?: number } = {}): Promise<boolean> {
    this.#loadFromDisk();
    if (this.#inFlight) {
      if (!options.force) {
        await this.#inFlight;
        return Boolean(this.#ruleset);
      }
      await this.#inFlight.catch(() => {});
    }
    if (!options.force && this.#ruleset && this.#now() < this.#nextRefreshAt) return true;
    const run = this.#doRefresh(options.timeoutMs ?? this.#timeoutMs).finally(() => {
      if (this.#inFlight === run) this.#inFlight = null;
    });
    this.#inFlight = run;
    await run;
    return Boolean(this.#ruleset);
  }

  async #doRefresh(timeoutMs: number): Promise<void> {
    const startedAt = this.#now();
    try {
      const fetched = await this.#fetchRelease(timeoutMs);
      const parsed = parseBuiltinRelease(fetched.release);
      const current = this.#ruleset;
      if (current && parsed.revision < current.revision) {
        // 远端回退不覆盖已采用的高版本（对齐 ZCode stale 语义）
        this.#scheduleNext(fetched.refreshIntervalMs);
        this.#lastError = null;
        return;
      }
      if (current && parsed.revision === current.revision) {
        const same = JSON.stringify(current.raw) === JSON.stringify(parsed.raw);
        if (!same) throw new Error(`ZCode 规则同 revision ${parsed.revision} 对应不同内容`);
        this.#meta = {
          revision: parsed.revision,
          fetchedAt: this.#meta?.fetchedAt ?? startedAt,
          sourceUrl: fetched.url,
          refreshIntervalMs: fetched.refreshIntervalMs,
        };
        this.#writeMeta();
        this.#scheduleNext(fetched.refreshIntervalMs);
        this.#lastError = null;
        return;
      }
      this.#ruleset = parsed;
      this.#meta = {
        revision: parsed.revision,
        fetchedAt: startedAt,
        sourceUrl: fetched.url,
        refreshIntervalMs: fetched.refreshIntervalMs,
      };
      this.#writeActive(parsed.raw);
      this.#writeMeta();
      this.#failureCount = 0;
      this.#lastError = null;
      this.#scheduleNext(fetched.refreshIntervalMs);
    } catch (error) {
      this.#failureCount += 1;
      this.#lastError = error instanceof Error ? error.message : String(error);
      const backoff = Math.min(FAILURE_BACKOFF_MAX_MS, FAILURE_BACKOFF_BASE_MS * (2 ** Math.min(6, this.#failureCount - 1)));
      const baseInterval = this.#meta?.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS;
      this.#nextRefreshAt = this.#now() + Math.min(baseInterval, backoff);
      throw error;
    }
  }

  #scheduleNext(intervalMs: number): void {
    const interval = Math.max(MIN_REFRESH_INTERVAL_SECONDS * 1000, Math.min(MAX_REFRESH_INTERVAL_SECONDS * 1000, intervalMs));
    this.#nextRefreshAt = this.#now() + interval;
  }

  async #fetchRelease(timeoutMs: number): Promise<FetchedRelease> {
    const directUrl = (this.#env.ENGRAM_ZCODE_RULES_URL || '').trim();
    if (directUrl) {
      // 允许直接指向 release JSON，也允许仍指向控制面（方便换源/反代）
      return this.#validateFetched(await this.#fetchUrlRelease(assertSafeHttpUrl(directUrl), timeoutMs));
    }
    const githubUrl = (this.#env.ENGRAM_ZCODE_RULES_GITHUB_URL || '').trim()
      || (this.#env.ENGRAM_ZCODE_RULES_DISABLE_GITHUB === '1' ? '' : GITHUB_RAW_RULES_URL);
    const tasks: Array<Promise<FetchedRelease>> = [this.#fetchControlPlane(timeoutMs).then((result) => this.#validateFetched(result))];
    if (githubUrl) {
      tasks.push(
        this.#fetchUrlRelease(githubUrl, Math.min(timeoutMs, 5_000)).then((result) => this.#validateFetched(result)),
      );
    }
    const settled = await Promise.allSettled(tasks);
    const candidates: FetchedRelease[] = [];
    const errors: string[] = [];
    for (const item of settled) {
      if (item.status === 'fulfilled') candidates.push(item.value);
      else errors.push(item.reason instanceof Error ? item.reason.message : String(item.reason));
    }
    if (!candidates.length) {
      throw new Error(errors.length ? errors.join('; ') : 'ZCode 规则刷新失败');
    }
    // 控制面与 GitHub 源可能版本不同（实测控制面可能滞后）：取 revision 更高者。
    candidates.sort((left, right) => right.revision - left.revision);
    return candidates[0]!;
  }

  #validateFetched(result: ControlPlaneResult): FetchedRelease {
    const parsed = parseBuiltinRelease(result.release);
    return { ...result, revision: parsed.revision };
  }

  async #fetchControlPlane(timeoutMs: number): Promise<ControlPlaneResult> {
    const url = new URL(this.#controlEndpoint);
    url.searchParams.set('app_version', this.#appVersion);
    url.searchParams.set('platform', this.#platform);
    return this.#fetchUrlRelease(url.toString(), timeoutMs);
  }

  async #fetchUrlRelease(url: string, timeoutMs: number): Promise<ControlPlaneResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const payload = await this.#getJson(url, controller.signal);
      return await this.#decodePayload(payload, url, controller.signal);
    } catch (error) {
      if (controller.signal.aborted) throw new Error(`ZCode 规则刷新超时（${Math.round(timeoutMs / 1000)} 秒）`);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async #getJson(url: string, signal: AbortSignal): Promise<unknown> {
    const response = await this.#fetch(url, {
      method: 'GET',
      signal,
      credentials: 'omit',
      redirect: 'error',
      headers: { accept: 'application/json' },
    });
    return readResponseJson(response, new URL(url).origin);
  }

  async #decodePayload(payload: unknown, sourceUrl: string, signal: AbortSignal): Promise<ControlPlaneResult> {
    if (isPlainObject(payload) && isPlainObject(payload.data) && isPlainObject(payload.data.configs)) {
      const configs = payload.data.configs as Record<string, unknown>;
      // 控制面响应：只有发布地址存在才下载；地址缺失表示本次无发布，保留现有缓存。
      const downloadUrl = configs.builtin_provider_config_json;
      if (downloadUrl === undefined) {
        throw new Error('ZCode 控制面未下发内置规则地址');
      }
      const url = assertSafeHttpUrl(downloadUrl);
      const refreshIntervalMs = positiveIntervalMs(configs.clientConfigRefreshIntervalSeconds);
      const release = await this.#getJson(url, signal);
      return { kind: 'release', release, url, refreshIntervalMs };
    }
    if (isPlainObject(payload) && payload.schemaVersion !== undefined) {
      return { kind: 'release', release: payload, url: sourceUrl, refreshIntervalMs: DEFAULT_REFRESH_INTERVAL_MS };
    }
    throw new Error('无法识别 ZCode 规则响应格式');
  }

  #writeActive(raw: unknown): void {
    fs.mkdirSync(this.#dataDir, { recursive: true });
    const tmp = `${this.activeFilePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(raw), 'utf8');
    fs.renameSync(tmp, this.activeFilePath);
  }

  #writeMeta(): void {
    if (!this.#meta) return;
    fs.mkdirSync(this.#dataDir, { recursive: true });
    const tmp = `${this.metaFilePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.#meta), 'utf8');
    fs.renameSync(tmp, this.metaFilePath);
  }

  #loadFromDisk(): void {
    if (this.#loadedFromDisk) return;
    this.#loadedFromDisk = true;
    try {
      const metaRaw = fs.readFileSync(this.metaFilePath, 'utf8');
      const meta = JSON.parse(metaRaw) as CacheMeta;
      if (meta && typeof meta.revision === 'number' && typeof meta.fetchedAt === 'number') {
        this.#meta = {
          revision: meta.revision,
          fetchedAt: meta.fetchedAt,
          sourceUrl: typeof meta.sourceUrl === 'string' ? meta.sourceUrl : null,
          refreshIntervalMs: positiveIntervalMs((meta.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS) / 1000),
        };
      }
    } catch { /* 没有 meta 或损坏：继续尝试加载 active */ }
    try {
      const raw = JSON.parse(fs.readFileSync(this.activeFilePath, 'utf8')) as unknown;
      const parsed = parseBuiltinRelease(raw);
      // active 文件是 last-known-good；若 meta 缺失，按 revision 最高且立即视为到期，下次解析时刷新。
      if (!this.#meta) {
        this.#meta = {
          revision: parsed.revision,
          fetchedAt: 0,
          sourceUrl: null,
          refreshIntervalMs: DEFAULT_REFRESH_INTERVAL_MS,
        };
      }
      this.#ruleset = parsed;
      const fetchedAt = this.#meta.fetchedAt || 0;
      const interval = this.#meta.refreshIntervalMs;
      this.#nextRefreshAt = fetchedAt > 0 ? fetchedAt + interval : 0;
    } catch (error) {
      this.#ruleset = null;
      this.#nextRefreshAt = 0;
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (!this.#lastError && code !== 'ENOENT') {
        this.#lastError = error instanceof Error ? error.message : String(error);
      }
    }
  }
}

let defaultStore: ZcodeModelRulesStore | null = null;

export function getZcodeModelRulesStore(): ZcodeModelRulesStore {
  if (!defaultStore) defaultStore = new ZcodeModelRulesStore();
  return defaultStore;
}

/** 供测试重置单例（不影响生产路径，仅在 test 内使用）。 */
export function resetZcodeModelRulesStoreForTest(): void {
  defaultStore = null;
}

/** Engram 内置预设 / 官方提供商与 ZCode 模板的显式对应关系（用于命中 ZCode 的 templateModelRules 精确规则）。 */
const ENGRAM_TO_ZCODE_TEMPLATE: Readonly<Record<string, string>> = {
  'deepseek-official': 'deepseek',
  openai: 'openai',
  anthropic: 'anthropic',
  moonshot: 'moonshot-kimi',
  zhipu: 'bigmodel-standard-api',
  siliconflow: 'siliconflow-cn',
  openrouter: 'openrouter',
};

export function resolveZcodeTemplateId(
  ruleset: ParsedRuleset,
  input: { readonly providerId?: string; readonly apiType: ZcodeApiType; readonly baseUrl?: string },
): string | undefined {
  const providerId = input.providerId?.trim();
  if (providerId && ENGRAM_TO_ZCODE_TEMPLATE[providerId]) return ENGRAM_TO_ZCODE_TEMPLATE[providerId];
  const bySite = matchZcodeTemplateId(ruleset, { apiType: input.apiType, baseUrl: input.baseUrl });
  if (bySite) return bySite;
  // 有些入口 Engram 与 ZCode 的 baseURL 只差末尾 /v1（例如 OpenRouter）：再试一次补 / 去 /v1
  const raw = input.baseUrl?.trim();
  if (!raw) return undefined;
  const alternates = raw.endsWith('/v1') ? [raw.slice(0, -3)] : [`${raw.replace(/\/+$/, '')}/v1`];
  for (const alternate of alternates) {
    const matched = matchZcodeTemplateId(ruleset, { apiType: input.apiType, baseUrl: alternate });
    if (matched) return matched;
  }
  return undefined;
}

/** 解析并映射为 Engram 模型建议；任何异常降级为「无推荐」。 */
export async function resolveZcodeModelSuggestion(input: {
  readonly modelId: string;
  readonly api: string;
  readonly baseUrl?: string;
  readonly templateId?: string;
  readonly providerId?: string;
}): Promise<ZcodeResolveResult> {
  try {
    const apiType = zcodeApiTypeForWireApi(input.api);
    if (!apiType) return { matched: false, suggestion: {} };
    const store = getZcodeModelRulesStore();
    const ruleset = await store.getRules();
    if (!ruleset) {
      return { matched: false, suggestion: {}, issue: store.status().lastError ?? 'ZCode 规则尚未缓存' };
    }
    const templateId = input.templateId ?? resolveZcodeTemplateId(ruleset, {
      providerId: input.providerId,
      apiType,
      baseUrl: input.baseUrl,
    });
    return resolveZcodeRuleset(ruleset, {
      modelId: input.modelId,
      apiType,
      baseUrl: input.baseUrl,
      templateId,
      providerId: input.providerId,
    });
  } catch (error) {
    return { matched: false, suggestion: {}, issue: error instanceof Error ? error.message : String(error) };
  }
}

export { parseBuiltinRelease as parseZcodeBuiltinReleaseForTest };
