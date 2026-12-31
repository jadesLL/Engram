import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../config.js';
import { getSetting, setSetting } from '../lib/db.js';
import {
  normalizeModelOptionMapField,
  officialKeyRef,
  parseAgentModelConfig,
  readAgentModelConfig,
  stableStringify,
  type SyncedAgentModelConfig,
  type SyncedDefaultModel,
  type SyncedOfficialConfig,
  type SyncedOfficialModel,
  type SyncedProviderConfig,
  type SyncedProviderModel,
} from '../lib/agentModelConfig.js';
import { modelKeyRef, parseCredentialRefs, VIDEO_MODEL_API, VIDEO_MODEL_ID, VIDEO_PROVIDER_BASE_URL, VIDEO_PROVIDER_DISPLAY_NAME, VIDEO_PROVIDER_ID, VIDEO_PROVIDER_KEY_ENV } from '../lib/videoModel.js';
import {
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  MAX_TOKEN_LIMIT,
  parseTokenLimit,
} from '../lib/tokenLimits.js';
import { inferVideoSupport, normalizeInputModalities } from './modelCapabilities.js';
import {
  effectiveReasoningEffort,
  normalizeModelReasoningEfforts,
  normalizeReasoningEffort,
  resolveModelReasoningEffortChoice,
  supportedModelReasoningEfforts,
  type ReasoningEffortLevel,
} from '../lib/reasoningEffort.js';

/**
 * Engram 原生内置 Agent 的统一配置真源（存于 SQLite settings 表）。
 *
 * 取代历史上的 `$DSH_HOME/profiles/web/cordis.patch.yml` + `.credentials.yaml` + `dsh web` RPC：
 *  - 所有模型提供商、API Key、默认模型、联网搜索与运行时参数直接读写 SQLite，零子进程、零 YAML 补丁；
 *  - 聊天 Agent、编辑器就地 AI、自动取标题、视频理解、梦境思考、客户调研共用同一份配置；
 *  - 首次读取时若 SQLite 尚未初始化，会自动从旧 `$DSH_HOME` 或旧 `agent_config` 一次性无感迁移；
 *  - 与多端同步偏好 `agent_model_config` 使用完全相同的 JSON 数据结构，保证群组跨版本无缝互通。
 */

export const NATIVE_MODELS_SETTING_KEY = 'native_agent_models';
export const NATIVE_SEARCH_SETTING_KEY = 'native_agent_search';
export const NATIVE_RUNTIME_SETTING_KEY = 'native_agent_runtime';
export const OFFICIAL_PROVIDER_ID = 'deepseek-official';
export const OFFICIAL_BASE_URL = 'https://api.deepseek.com';
export const DEFAULT_OFFICIAL_MODEL = 'deepseek-chat';
export const NATIVE_ENGINE_NAME = 'engram-native';
export const NATIVE_ENGINE_VERSION = '1.0.0';

export type ModelWireApi = 'openai-completions' | 'openai-responses' | 'anthropic-messages' | 'google-generative-ai' | 'google-interactions';

export type WebSearchProvider =
  | 'auto'
  | 'deepseek'
  | 'deepseek-messages'
  | 'bocha'
  | 'tavily'
  | 'serper'
  | 'exa'
  | 'searxng'
  | 'duckduckgo';

export interface NativeWebSearchConfig {
  enabled: boolean;
  provider: WebSearchProvider;
  apiKey: string;
  baseUrl: string;
  fallbackDuckDuckGo: boolean;
  maxResults: number;
}

export interface NativeAgentRuntimeSettings {
  maxSteps: number;
  /** 模型目录未声明窗口时使用的默认上下文窗口（token） */
  contextWindow: number;
  /** 模型 / 提供商未声明输出上限时使用的默认最大输出 token */
  maxOutputTokens: number;
  compactionThreshold: number;
  enableDoxent: boolean;
  /** 是否将原生 Agent 运行轨迹以脱敏 JSONL 写入本地 DATA_DIR/agent/traces（默认关闭，永不上传） */
  sessionLogEnabled: boolean;
}

export interface AgentModelRoute {
  provider: string;
  model: string;
  /** 会话级思考强度（当前模型声明的档位名）；缺省 = 沿用控制台默认模型的思考强度 */
  reasoningEffort?: ReasoningEffortLevel;
}

/**
 * 会话级模型覆盖：
 * - 指定模型（provider + model 同时给出）时可附带思考强度；
 * - 只给 reasoningEffort 时表示「继续跟随默认模型，只覆盖本会话思考强度」；
 * - null = 模型与思考强度都跟随默认。
 */
export interface SessionModelRoute {
  provider?: string;
  model?: string;
  reasoningEffort?: ReasoningEffortLevel;
}

export interface ResolvedAgentEndpoint {
  provider: string;
  providerLabel: string;
  model: string;
  api: ModelWireApi;
  baseUrl: string;
  apiKey: string;
  maxTokens?: number;
  contextWindow: number;
  supportsImage: boolean;
  supportsVideo?: boolean;
  /** 当前选中的逻辑档位名（模型声明里的 key） */
  reasoningEffort?: string;
  /** 该档位实际发送给模型 API 的参数值；空字符串表示显式不发送 */
  reasoningEffortValue?: string;
  /** ZCode 规则解析出的思考档位请求参数映射（受限 CEL → JSON Merge Patch） */
  reasoningLevelMap?: string;
  /** ZCode 规则解析出的最大输出请求参数映射（受限 CEL → JSON Merge Patch） */
  maxOutputTokensMap?: string;
}

export interface ProviderPresetTemplate {
  id: string;
  displayName: string;
  api: ModelWireApi;
  baseURL: string;
  apiKeyEnv: string;
  defaultModels: SyncedProviderModel[];
}

export const DEFAULT_OFFICIAL_MODELS: SyncedOfficialModel[] = [
  { id: 'deepseek-chat', name: 'DeepSeek Chat', contextWindow: DEFAULT_CONTEXT_WINDOW_TOKENS, inputModalities: ['text'] },
  { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', contextWindow: DEFAULT_CONTEXT_WINDOW_TOKENS, inputModalities: ['text'] },
];

export const PROVIDER_PRESET_TEMPLATES: ProviderPresetTemplate[] = [
  {
    id: VIDEO_PROVIDER_ID,
    displayName: VIDEO_PROVIDER_DISPLAY_NAME,
    api: VIDEO_MODEL_API,
    baseURL: VIDEO_PROVIDER_BASE_URL,
    apiKeyEnv: VIDEO_PROVIDER_KEY_ENV,
    defaultModels: [
      { id: VIDEO_MODEL_ID, name: 'Qwen3.8 Omni Flash（视频/图文）', contextWindow: 128000, input: ['text', 'image', 'video'] },
      { id: 'qwen-plus', name: 'Qwen Plus', contextWindow: 128000, input: ['text'] },
    ],
  },
  {
    id: 'openai',
    displayName: 'OpenAI',
    api: 'openai-completions',
    baseURL: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
    defaultModels: [
      { id: 'gpt-4.1', name: 'GPT-4.1', contextWindow: 1000000, input: ['text', 'image'] },
      { id: 'gpt-4o', name: 'GPT-4o', contextWindow: 128000, input: ['text', 'image'] },
    ],
  },
  {
    id: 'anthropic',
    displayName: 'Anthropic Claude',
    api: 'anthropic-messages',
    baseURL: 'https://api.anthropic.com',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    defaultModels: [
      { id: 'claude-sonnet-4-20250514', name: 'Claude Sonnet 4', contextWindow: 200000, input: ['text', 'image'] },
    ],
  },
  {
    id: 'moonshot',
    displayName: '月之暗面（Kimi）',
    api: 'openai-completions',
    baseURL: 'https://api.moonshot.cn/v1',
    apiKeyEnv: 'MOONSHOT_API_KEY',
    defaultModels: [
      { id: 'kimi-k2-0905-preview', name: 'Kimi K2', contextWindow: 256000, input: ['text'] },
    ],
  },
  {
    id: 'zhipu',
    displayName: '智谱（GLM）',
    api: 'openai-completions',
    baseURL: 'https://open.bigmodel.cn/api/paas/v4',
    apiKeyEnv: 'ZHIPU_API_KEY',
    defaultModels: [
      { id: 'glm-4.5', name: 'GLM-4.5', contextWindow: 128000, input: ['text'] },
    ],
  },
  {
    id: 'siliconflow',
    displayName: '硅基流动（SiliconFlow）',
    api: 'openai-completions',
    baseURL: 'https://api.siliconflow.cn/v1',
    apiKeyEnv: 'SILICONFLOW_API_KEY',
    defaultModels: [
      { id: 'deepseek-ai/DeepSeek-V3', name: 'DeepSeek-V3', contextWindow: 128000, input: ['text'] },
    ],
  },
  {
    id: 'google',
    displayName: 'Google Gemini',
    api: 'google-generative-ai',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta',
    apiKeyEnv: 'GOOGLE_GENERATIVE_AI_API_KEY',
    defaultModels: [],
  },
  {
    id: 'openrouter',
    displayName: 'OpenRouter',
    api: 'openai-completions',
    baseURL: 'https://openrouter.ai/api/v1',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    defaultModels: [],
  },
  {
    id: 'ollama',
    displayName: '本地 Ollama',
    api: 'openai-completions',
    baseURL: 'http://127.0.0.1:11434/v1',
    apiKeyEnv: 'OLLAMA_API_KEY',
    defaultModels: [],
  },
];

const DEFAULT_SEARCH_CONFIG: NativeWebSearchConfig = {
  enabled: true,
  provider: 'auto',
  apiKey: '',
  baseUrl: '',
  fallbackDuckDuckGo: true,
  maxResults: 6,
};

const DEFAULT_RUNTIME_SETTINGS: NativeAgentRuntimeSettings = {
  maxSteps: 40,
  contextWindow: DEFAULT_CONTEXT_WINDOW_TOKENS,
  maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
  compactionThreshold: 0.75,
  enableDoxent: true,
  sessionLogEnabled: false,
};

function normalizeRuntimeContextWindow(value: unknown, fallback: number): number {
  const parsed = parseTokenLimit(value);
  return parsed == null ? fallback : Math.min(Math.max(parsed, 16000), 2_000_000);
}

function normalizeRuntimeMaxOutputTokens(value: unknown, fallback: number): number {
  const parsed = parseTokenLimit(value);
  return parsed == null ? fallback : Math.min(parsed, MAX_TOKEN_LIMIT);
}

const VALID_APIS = new Set<ModelWireApi>(['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai', 'google-interactions']);
const VALID_SEARCH_PROVIDERS = new Set<WebSearchProvider>([
  'auto', 'deepseek', 'deepseek-messages', 'bocha', 'tavily', 'serper', 'exa', 'searxng', 'duckduckgo',
]);

function normalizeApi(value: unknown): ModelWireApi {
  const raw = typeof value === 'string' ? value.trim() : '';
  return VALID_APIS.has(raw as ModelWireApi) ? (raw as ModelWireApi) : 'openai-completions';
}

function defaultModelsConfig(): SyncedAgentModelConfig {
  return {
    version: 1,
    official: {
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      models: DEFAULT_OFFICIAL_MODELS.map((m) => ({ ...m, inputModalities: [...(m.inputModalities || ['text'])] })),
    },
    providers: {},
    default: { provider: OFFICIAL_PROVIDER_ID, model: DEFAULT_OFFICIAL_MODEL },
    keys: {},
  };
}

/** 补齐必要缺省项，确保官方目录与基础结构始终合法 */
function normalizeNativeModels(input: SyncedAgentModelConfig | null | undefined): SyncedAgentModelConfig {
  const base = defaultModelsConfig();
  if (!input) return base;
  // 显式空数组（官方提供商被取消同步并被远端墓碑移除）要保留为空，不能回填默认模型，
  // 否则下一次镜像会把刚移除的官方模型重新同步出去。
  const officialModels = Array.isArray(input.official?.models)
    ? input.official.models.map((item) => {
        const reasoningEfforts = normalizeModelReasoningEfforts(item.reasoningEfforts);
        const reasoningLevelMap = normalizeModelOptionMapField(item.reasoningLevelMap, 'reasoningLevel');
        const maxOutputTokensMap = normalizeModelOptionMapField(item.maxOutputTokensMap, 'maxOutputTokens');
        return {
          id: item.id,
          ...(item.name ? { name: item.name } : {}),
          ...(typeof item.contextWindow === 'number' && item.contextWindow > 0 ? { contextWindow: item.contextWindow } : {}),
          ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
          inputModalities: normalizeInputModalities(item.inputModalities, ['text']),
          ...(reasoningLevelMap ? { reasoningLevelMap } : {}),
          ...(maxOutputTokensMap ? { maxOutputTokensMap } : {}),
        };
      })
    : base.official.models;

  const official: SyncedOfficialConfig = {
    apiKeyEnv: (input.official?.apiKeyEnv || '').trim() || 'DEEPSEEK_API_KEY',
    ...(typeof input.official?.baseURL === 'string' && input.official.baseURL.trim()
      ? { baseURL: input.official.baseURL.trim() }
      : {}),
    ...(typeof input.official?.maxTokens === 'number' && input.official.maxTokens > 0
      ? { maxTokens: Math.round(input.official.maxTokens) }
      : {}),
    models: officialModels,
    ...(input.official?.sync === false ? { sync: false } : {}),
  };

  const providers: Record<string, SyncedProviderConfig> = {};
  for (const [id, provider] of Object.entries(input.providers || {})) {
    const cleanId = id.trim();
    if (!cleanId || !provider) continue;
    providers[cleanId] = {
      ...(provider.displayName ? { displayName: provider.displayName } : {}),
      api: normalizeApi(provider.api),
      ...(provider.baseURL ? { baseURL: provider.baseURL.trim() } : {}),
      ...(provider.apiKeyEnv ? { apiKeyEnv: provider.apiKeyEnv.trim() } : {}),
      models: Array.isArray(provider.models)
        ? provider.models
            .filter((m) => m && typeof m.id === 'string' && m.id.trim())
            .map((m) => {
              const reasoningEfforts = normalizeModelReasoningEfforts(m.reasoningEfforts);
              const reasoningLevelMap = normalizeModelOptionMapField(m.reasoningLevelMap, 'reasoningLevel');
              const maxOutputTokensMap = normalizeModelOptionMapField(m.maxOutputTokensMap, 'maxOutputTokens');
              return {
                id: m.id.trim(),
                ...(m.name ? { name: m.name.trim() } : {}),
                ...(typeof m.contextWindow === 'number' && m.contextWindow > 0 ? { contextWindow: m.contextWindow } : {}),
                ...(typeof m.maxTokens === 'number' && m.maxTokens > 0 ? { maxTokens: Math.round(m.maxTokens) } : {}),
                ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
                ...(Array.isArray(m.input) ? { input: normalizeInputModalities(m.input, ['text']) } : {}),
                ...(reasoningLevelMap ? { reasoningLevelMap } : {}),
                ...(maxOutputTokensMap ? { maxOutputTokensMap } : {}),
              };
            })
        : [],
      ...(provider.sync === false ? { sync: false } : {}),
    };
  }

  const keys: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.keys || {})) {
    if (k.trim() && typeof v === 'string' && v.trim()) keys[k.trim()] = v.trim();
  }

  const reasoningEffort = normalizeReasoningEffort(input.default?.reasoningEffort);
  const def: SyncedDefaultModel = {
    provider: (input.default?.provider || '').trim(),
    model: (input.default?.model || '').trim(),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };

  return {
    version: 1,
    official,
    providers,
    default: def,
    keys,
    ...(input.removedProviders && Object.keys(input.removedProviders).length
      ? { removedProviders: { ...input.removedProviders } }
      : {}),
  };
}

/** 从历史 `$DSH_HOME` 目录或旧版 `agent_config` 一次性导入配置（只读，不删除旧文件） */
function migrateLegacyDshModels(): SyncedAgentModelConfig | null {
  const legacyDshHome = path.join(DATA_DIR, 'dsh');
  const hasLegacyFiles = fs.existsSync(path.join(legacyDshHome, '.credentials.yaml'))
    || fs.existsSync(path.join(legacyDshHome, 'profiles', 'web', 'cordis.patch.yml'));

  let imported: SyncedAgentModelConfig | null = null;
  if (hasLegacyFiles) {
    try {
      const read = readAgentModelConfig(legacyDshHome);
      // 补齐凭据文件中直接写的 refs（即使 cordis.patch.yml 没显式写 llm-deepseek 块）
      try {
        const credText = fs.readFileSync(path.join(legacyDshHome, '.credentials.yaml'), 'utf8');
        const refs = parseCredentialRefs(credText);
        for (const [k, v] of Object.entries(refs)) {
          if (k && v && !read.keys[k]) read.keys[k] = v;
        }
      } catch { /* ignore */ }
      if (
        Object.keys(read.keys).length > 0
        || Object.keys(read.providers).length > 0
        || read.default.provider
        || read.official.baseURL
      ) {
        imported = read;
      }
    } catch {
      /* 忽略损坏的历史文件 */
    }
  }

  // 合并更早期的旧版 agent_config（0.1.x）
  try {
    const rawOld = getSetting('agent_config');
    if (rawOld) {
      const old = JSON.parse(rawOld) as { apiKey?: string; baseUrl?: string; api?: string; model?: string };
      const key = (old.apiKey || '').trim();
      const baseUrl = (old.baseUrl || '').trim();
      const model = (old.model || '').trim();
      if (key) {
        const base = imported ? normalizeNativeModels(imported) : defaultModelsConfig();
        if (baseUrl && model) {
          if (!base.providers.custom) {
            base.providers.custom = {
              displayName: '自定义网关',
              api: normalizeApi(old.api),
              baseURL: baseUrl,
              apiKeyEnv: 'CUSTOM_API_KEY',
              models: [{ id: model, name: model }],
            };
          }
          if (!base.keys.CUSTOM_API_KEY) base.keys.CUSTOM_API_KEY = key;
          if (!base.default.provider) base.default = { provider: 'custom', model };
        } else {
          const ref = officialKeyRef(base.official);
          if (!base.keys[ref]) base.keys[ref] = key;
          if (model && !base.default.model) base.default = { provider: OFFICIAL_PROVIDER_ID, model };
        }
        imported = base;
      }
    }
  } catch {
    /* 忽略旧配置解析异常 */
  }

  return imported ? normalizeNativeModels(imported) : null;
}

/** 读取本机原生模型配置（SQLite 真源，保留本机 default；首次自动迁移旧 DSH 配置） */
export function getNativeModelsConfig(): SyncedAgentModelConfig {
  const raw = getSetting(NATIVE_MODELS_SETTING_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as SyncedAgentModelConfig;
      if (parsed && typeof parsed === 'object') return normalizeNativeModels(parsed);
    } catch {
      const fallback = parseAgentModelConfig(raw);
      if (fallback) return normalizeNativeModels(fallback);
    }
  }
  const migrated = migrateLegacyDshModels();
  if (migrated) {
    setSetting(NATIVE_MODELS_SETTING_KEY, stableStringify(migrated));
    return migrated;
  }
  return defaultModelsConfig();
}

/** 写入本机原生模型配置到 SQLite */
export function saveNativeModelsConfig(config: SyncedAgentModelConfig): SyncedAgentModelConfig {
  const normalized = normalizeNativeModels(config);
  setSetting(NATIVE_MODELS_SETTING_KEY, stableStringify(normalized));
  return normalized;
}

/** 读取联网搜索配置 */
export function getNativeWebSearchConfig(): NativeWebSearchConfig {
  const raw = getSetting(NATIVE_SEARCH_SETTING_KEY);
  if (!raw) return { ...DEFAULT_SEARCH_CONFIG };
  try {
    const parsed = JSON.parse(raw) as Partial<NativeWebSearchConfig>;
    const provider = VALID_SEARCH_PROVIDERS.has(parsed.provider as WebSearchProvider)
      ? (parsed.provider as WebSearchProvider)
      : 'auto';
    const maxResults = Number.isFinite(Number(parsed.maxResults))
      ? Math.min(Math.max(Math.round(Number(parsed.maxResults)), 1), 15)
      : DEFAULT_SEARCH_CONFIG.maxResults;
    return {
      enabled: parsed.enabled !== false,
      provider,
      apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey.trim() : '',
      baseUrl: typeof parsed.baseUrl === 'string' ? parsed.baseUrl.trim() : '',
      fallbackDuckDuckGo: parsed.fallbackDuckDuckGo !== false,
      maxResults,
    };
  } catch {
    return { ...DEFAULT_SEARCH_CONFIG };
  }
}

/** 保存联网搜索配置（patch.apiKey 为 undefined 时保留原密钥，传空串表示清空） */
export function saveNativeWebSearchConfig(patch: Partial<NativeWebSearchConfig>): NativeWebSearchConfig {
  const current = getNativeWebSearchConfig();
  const next: NativeWebSearchConfig = {
    enabled: typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled,
    provider: VALID_SEARCH_PROVIDERS.has(patch.provider as WebSearchProvider)
      ? (patch.provider as WebSearchProvider)
      : current.provider,
    apiKey: patch.apiKey === undefined ? current.apiKey : String(patch.apiKey).trim(),
    baseUrl: patch.baseUrl === undefined ? current.baseUrl : String(patch.baseUrl).trim(),
    fallbackDuckDuckGo: typeof patch.fallbackDuckDuckGo === 'boolean'
      ? patch.fallbackDuckDuckGo
      : current.fallbackDuckDuckGo,
    maxResults: Number.isFinite(Number(patch.maxResults))
      ? Math.min(Math.max(Math.round(Number(patch.maxResults)), 1), 15)
      : current.maxResults,
  };
  setSetting(NATIVE_SEARCH_SETTING_KEY, JSON.stringify(next));
  return next;
}

/** 读取原生 Agent 运行时高级参数 */
export function getNativeRuntimeSettings(): NativeAgentRuntimeSettings {
  const raw = getSetting(NATIVE_RUNTIME_SETTING_KEY);
  if (!raw) return { ...DEFAULT_RUNTIME_SETTINGS };
  try {
    const parsed = JSON.parse(raw) as Partial<NativeAgentRuntimeSettings>;
    const maxSteps = Number.isFinite(Number(parsed.maxSteps))
      ? Math.min(Math.max(Math.round(Number(parsed.maxSteps)), 5), 120)
      : DEFAULT_RUNTIME_SETTINGS.maxSteps;
    const contextWindow = normalizeRuntimeContextWindow(parsed.contextWindow, DEFAULT_RUNTIME_SETTINGS.contextWindow);
    const maxOutputTokens = normalizeRuntimeMaxOutputTokens(parsed.maxOutputTokens, DEFAULT_RUNTIME_SETTINGS.maxOutputTokens);
    const compactionThreshold = Number.isFinite(Number(parsed.compactionThreshold))
      ? Math.min(Math.max(Number(parsed.compactionThreshold), 0.4), 0.92)
      : DEFAULT_RUNTIME_SETTINGS.compactionThreshold;
    return {
      maxSteps,
      contextWindow,
      maxOutputTokens,
      compactionThreshold,
      enableDoxent: parsed.enableDoxent !== false,
      sessionLogEnabled: parsed.sessionLogEnabled === true,
    };
  } catch {
    return { ...DEFAULT_RUNTIME_SETTINGS };
  }
}

/** 保存原生 Agent 运行时高级参数 */
export function saveNativeRuntimeSettings(patch: Partial<NativeAgentRuntimeSettings>): NativeAgentRuntimeSettings {
  const current = getNativeRuntimeSettings();
  const next: NativeAgentRuntimeSettings = {
    maxSteps: Number.isFinite(Number(patch.maxSteps))
      ? Math.min(Math.max(Math.round(Number(patch.maxSteps)), 5), 120)
      : current.maxSteps,
    contextWindow: normalizeRuntimeContextWindow(patch.contextWindow, current.contextWindow),
    maxOutputTokens: normalizeRuntimeMaxOutputTokens(patch.maxOutputTokens, current.maxOutputTokens),
    compactionThreshold: Number.isFinite(Number(patch.compactionThreshold))
      ? Math.min(Math.max(Number(patch.compactionThreshold), 0.4), 0.92)
      : current.compactionThreshold,
    enableDoxent: typeof patch.enableDoxent === 'boolean' ? patch.enableDoxent : current.enableDoxent,
    sessionLogEnabled: typeof patch.sessionLogEnabled === 'boolean'
      ? patch.sessionLogEnabled
      : current.sessionLogEnabled,
  };
  setSetting(NATIVE_RUNTIME_SETTING_KEY, JSON.stringify(next));
  return next;
}

/** 读取 DeepSeek 官方模型配置的 API Key（供 DeepSeek 联网搜索与网页抓取自动复用） */
export function resolveDeepSeekOfficialApiKey(env: NodeJS.ProcessEnv = process.env): string {
  const models = getNativeModelsConfig();
  const officialRef = officialKeyRef(models.official);
  return (models.keys[officialRef] || env[officialRef] || env.DEEPSEEK_API_KEY || '').trim();
}

/** 检查是否已存在任何可用的模型凭据 */
export function hasNativeModelCredentials(env: NodeJS.ProcessEnv = process.env): boolean {
  const models = getNativeModelsConfig();
  const officialRef = officialKeyRef(models.official);
  if ((models.keys[officialRef] || '').trim() || (env[officialRef] || '').trim()) return true;
  if ((env.DEEPSEEK_API_KEY || '').trim()) return true;
  for (const [id, provider] of Object.entries(models.providers)) {
    const ref = modelKeyRef(id, provider.apiKeyEnv);
    if ((models.keys[ref] || '').trim() || (env[ref] || '').trim()) return true;
  }
  for (const val of Object.values(models.keys)) {
    if (val.trim()) return true;
  }
  // 兼容极老的 agent_config
  try {
    const rawOld = getSetting('agent_config');
    if (rawOld) {
      const old = JSON.parse(rawOld) as { apiKey?: string };
      if ((old.apiKey || '').trim()) return true;
    }
  } catch {
    /* ignore */
  }
  return false;
}

function resolveForProvider(
  models: SyncedAgentModelConfig,
  providerId: string,
  modelId: string,
  env: NodeJS.ProcessEnv,
  desiredReasoningEffort?: string,
): ResolvedAgentEndpoint | null {
  const isOfficial = providerId === OFFICIAL_PROVIDER_ID || providerId === 'deepseek';
  if (isOfficial) {
    const ref = officialKeyRef(models.official);
    const apiKey = (models.keys[ref] || env[ref] || env.DEEPSEEK_API_KEY || '').trim();
    if (!apiKey) return null;
    const officialModels = models.official.models || DEFAULT_OFFICIAL_MODELS;
    const pickedId = modelId || officialModels[0]?.id || DEFAULT_OFFICIAL_MODEL;
    const meta = officialModels.find((m) => m.id === pickedId);
    const modalities = meta?.inputModalities || ['text'];
    const baseUrl = (models.official.baseURL || env.DEEPSEEK_BASE_URL || OFFICIAL_BASE_URL).trim();
    const reasoningChoice = resolveModelReasoningEffortChoice(
      meta?.reasoningEfforts,
      desiredReasoningEffort,
    );
    return {
      provider: OFFICIAL_PROVIDER_ID,
      providerLabel: 'DeepSeek',
      model: pickedId,
      api: 'openai-completions',
      baseUrl,
      apiKey,
      ...(models.official.maxTokens ? { maxTokens: models.official.maxTokens } : {}),
      // 0 = 模型目录未声明窗口，由运行时设置里的「默认上下文窗口」兜底（见 nativeRuntime.resolveAgentContextWindow）
      contextWindow: meta?.contextWindow || 0,
      supportsImage: modalities.includes('image'),
      supportsVideo: modalities.includes('video'),
      ...(reasoningChoice
        ? { reasoningEffort: reasoningChoice.level, reasoningEffortValue: reasoningChoice.value }
        : {}),
      ...(meta?.reasoningLevelMap ? { reasoningLevelMap: meta.reasoningLevelMap } : {}),
      ...(meta?.maxOutputTokensMap ? { maxOutputTokensMap: meta.maxOutputTokensMap } : {}),
    };
  }

  const provider = models.providers[providerId];
  if (!provider) return null;
  const ref = modelKeyRef(providerId, provider.apiKeyEnv);
  const apiKey = (models.keys[ref] || env[ref] || '').trim();
  const baseUrl = (provider.baseURL || '').trim();
  const pickedId = modelId || provider.models[0]?.id || '';
  if (!baseUrl || !pickedId) return null;
  // 本地 Ollama 等无鉴权网关允许用占位 key
  const effectiveKey = apiKey || (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(baseUrl) ? 'ollama' : '');
  if (!effectiveKey) return null;
  const meta = provider.models.find((m) => m.id === pickedId);
  const modalities = meta?.input || ['text'];
  const supportsVideo = Array.isArray(meta?.input) && meta.input.length > 0
    ? meta.input.includes('video')
    : inferVideoSupport(pickedId, meta?.name);
  const reasoningChoice = resolveModelReasoningEffortChoice(
    meta?.reasoningEfforts,
    desiredReasoningEffort,
  );
  return {
    provider: providerId,
    providerLabel: provider.displayName || providerId,
    model: pickedId,
    api: normalizeApi(provider.api),
    baseUrl,
    apiKey: effectiveKey,
    ...(typeof meta?.maxTokens === 'number' && meta.maxTokens > 0 ? { maxTokens: meta.maxTokens } : {}),
    // 0 = 模型目录未声明窗口，由运行时设置里的「默认上下文窗口」兜底
    contextWindow: meta?.contextWindow || 0,
    supportsImage: modalities.includes('image'),
    supportsVideo,
    ...(reasoningChoice
      ? { reasoningEffort: reasoningChoice.level, reasoningEffortValue: reasoningChoice.value }
      : {}),
    ...(meta?.reasoningLevelMap ? { reasoningLevelMap: meta.reasoningLevelMap } : {}),
    ...(meta?.maxOutputTokensMap ? { maxOutputTokensMap: meta.maxOutputTokensMap } : {}),
  };
}

/** 某个模型路由声明支持哪些思考强度；未声明时按旧配置兼容全部三档 */
export function modelReasoningEffortsForRoute(
  models: SyncedAgentModelConfig,
  providerId: string,
  modelId: string,
): ReasoningEffortLevel[] {
  if (providerId === OFFICIAL_PROVIDER_ID || providerId === 'deepseek') {
    const officialModels = models.official.models || DEFAULT_OFFICIAL_MODELS;
    const pickedId = modelId || officialModels[0]?.id || DEFAULT_OFFICIAL_MODEL;
    const meta = officialModels.find((m) => m.id === pickedId);
    return supportedModelReasoningEfforts(meta?.reasoningEfforts);
  }
  const provider = models.providers[providerId];
  if (!provider) return supportedModelReasoningEfforts(undefined);
  const pickedId = modelId || provider.models[0]?.id || '';
  const meta = provider.models.find((m) => m.id === pickedId);
  return supportedModelReasoningEfforts(meta?.reasoningEfforts);
}

/**
 * 模型目录里该模型是否声明了视频输入能力（与 resolveForProvider 的判定口径一致）：
 *  - 官方 DeepSeek 模型看 inputModalities（未声明按纯文本）；
 *  - 自定义提供商模型显式声明 input 时以声明为准，未声明按模型名兜底推断。
 */
export function modelSupportsVideo(
  models: SyncedAgentModelConfig,
  providerId: string,
  modelId: string,
): boolean {
  if (providerId === OFFICIAL_PROVIDER_ID || providerId === 'deepseek') {
    const officialModels = models.official.models || DEFAULT_OFFICIAL_MODELS;
    const meta = officialModels.find((m) => m.id === modelId);
    const modalities = meta?.inputModalities || ['text'];
    return modalities.includes('video');
  }
  const provider = models.providers[providerId];
  if (!provider) return false;
  const meta = provider.models.find((m) => m.id === modelId);
  if (Array.isArray(meta?.input) && meta.input.length > 0) return meta.input.includes('video');
  return inferVideoSupport(modelId, meta?.name);
}

/**
 * 解析当前生效的模型端点（按：显式指定会话模型 → 本机默认模型 → 官方 DeepSeek → 第一个有凭据的自定义提供商）。
 */
export function resolveNativeModelEndpoint(
  route?: SessionModelRoute | null,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedAgentEndpoint | null {
  const models = getNativeModelsConfig();
  const defaultEffort = effectiveReasoningEffort(models.default?.reasoningEffort);
  // 只覆盖思考强度的会话路由（没有 provider/model）也走这一条：继续用默认模型，但带上会话强度
  const sessionEffort = normalizeReasoningEffort(route?.reasoningEffort) ?? defaultEffort;

  // 1. 会话显式指定模型
  if (route?.provider && route?.model) {
    const exact = resolveForProvider(models, route.provider, route.model, env, sessionEffort);
    if (exact) return exact;
  }

  // 2. 本机默认模型
  if (models.default?.provider) {
    const def = resolveForProvider(models, models.default.provider, models.default.model, env, sessionEffort);
    if (def) return def;
  }

  // 3. 官方 DeepSeek
  const official = resolveForProvider(models, OFFICIAL_PROVIDER_ID, '', env, sessionEffort);
  if (official) return official;

  // 4. 任意一个有凭据的自定义提供商
  for (const [id, provider] of Object.entries(models.providers)) {
    const picked = resolveForProvider(models, id, provider.models[0]?.id || '', env, sessionEffort);
    if (picked) return picked;
  }

  return null;
}

/** 返回本机当前有效默认路由（即使尚未填 Key，也用于 UI 展示默认选中的模型） */
export function effectiveDefaultRoute(): AgentModelRoute {
  const models = getNativeModelsConfig();
  if (models.default?.provider && models.default?.model) {
    return { provider: models.default.provider, model: models.default.model };
  }
  const officialFirst = models.official.models?.[0]?.id || DEFAULT_OFFICIAL_MODEL;
  return { provider: OFFICIAL_PROVIDER_ID, model: officialFirst };
}
