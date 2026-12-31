import { getSetting, setSetting } from './db.js';
import { bundledDshHome } from '../assistant/config.js';
import {
  getNativeModelsConfig,
  resolveNativeModelEndpoint,
  type ResolvedAgentEndpoint,
} from '../assistant/nativeConfig.js';
import { AGENT_MODEL_CONFIG_KEY, parseAgentModelConfig, type SyncedAgentModelConfig } from './agentModelConfig.js';
import {
  VIDEO_MODEL_API,
  missingVideoModelFields,
  resolveVideoModel,
  type DshProvider,
  type ResolvedVideoModel,
  type VideoModelFallback,
  type VideoModelResolution,
} from './videoModel.js';
import { preferenceValue } from '../sync/preferences.js';
import { getInboxDistillConfig } from './inboxConfig.js';

/**
 * 视频理解模型的总开关 + 状态（2026-11 起）。
 *
 * 模型本身（提供商 / 地址 / 模型名 / API Key）不再存在这里：它们复用 dsh 的模型配置
 * （设置 → Agent 与自动化 → 内置 Agent 控制台 → 模型，见 lib/videoModel.ts）。
 * Engram 只保留「是否启用视频理解」这一个开关，避免同一份模型凭据维护两遍。
 *
 * 历史兼容：v1.5.x 的 video_config 里还有 baseUrl/apiKey/model/maxTokens/quality/douyinBrowser，
 * 旧客户端（手机 APK 里的旧 Web 包）仍会 POST 这些字段进来：这里一律忽略、只认 enabled，
 * 返回给前端的脱敏 JSON 也只带 enabled（不会再回显旧 Key）。
 */

export const VIDEO_CONFIG_KEY = 'video_config';

/** 单次纪要请求的输出上限（旧面板字段，现固定；改这里即可） */
export const VIDEO_MAX_TOKENS = 4096;
/** B站 / 抖音的下载清晰度：64=720P / 32=480P / 16=360P（旧面板字段，现固定 720P） */
export const VIDEO_QUALITY = 64;
/** 抖音接口抓取失败时是否用本机浏览器兜底（旧面板字段，现固定关闭） */
export const VIDEO_DOUYIN_BROWSER = false;

export interface VideoConfig {
  /** 总开关：关掉后收集箱视频条目不再可提炼（给「先开开关」的明确提示） */
  enabled: boolean;
}

const DEFAULTS: VideoConfig = {
  // 「内置 Agent 与视频理解都默认上」：默认开启，用户只需要去控制台填一个 API Key
  enabled: true,
};

function normalize(raw: unknown): VideoConfig {
  const source = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return { enabled: source.enabled !== false };
}

export function getVideoConfig(): VideoConfig {
  const text = getSetting(VIDEO_CONFIG_KEY);
  if (!text) return { ...DEFAULTS };
  try {
    return normalize(JSON.parse(text));
  } catch {
    return { ...DEFAULTS };
  }
}

/** 部分更新；返回合并后的完整配置（与 assistant 的 setAgentConfig 同一套语义） */
export function setVideoConfig(patch: Partial<VideoConfig>): VideoConfig {
  const next = normalize({ ...getVideoConfig(), ...(patch || {}) });
  setSetting(VIDEO_CONFIG_KEY, JSON.stringify(next));
  return next;
}

/**
 * 读给前端的脱敏 JSON：只带 enabled（这里根本没有 Key 可回显）。
 * 旧的「删掉 apiKey 再序列化」口径保留兼容：坏 JSON 按默认值返回，不让设置页被损坏配置打挂。
 */
export function videoConfigForClient(): string {
  const raw = getSetting(VIDEO_CONFIG_KEY) || '';
  if (!raw) return '';
  try {
    JSON.parse(raw);
  } catch {
    return JSON.stringify(DEFAULTS);
  }
  return JSON.stringify({ enabled: getVideoConfig().enabled });
}

/**
 * 解析写入口径（GET/PUT /api/settings 与 /api/settings/video-config 共用）：
 *  - 对象或 JSON 字符串都接受；
 *  - 只认 enabled（布尔），旧字段（baseUrl/apiKey/model/…）一律忽略；
 *  - enabled 缺省时不改（保持原值）。
 */
export function parseVideoConfigInput(input: unknown): Partial<VideoConfig> {
  let incoming: Record<string, unknown> = {};
  if (typeof input === 'string') {
    try {
      incoming = JSON.parse(input) as Record<string, unknown>;
    } catch {
      incoming = {};
    }
  } else if (input && typeof input === 'object') {
    incoming = { ...(input as Record<string, unknown>) };
  }
  const patch: Partial<VideoConfig> = {};
  if (typeof incoming.enabled === 'boolean') patch.enabled = incoming.enabled;
  return patch;
}

/** 保存入口，返回是否真的变了 + 合并后的完整配置 */
export function applyVideoConfigInput(input: unknown): { changed: boolean; next: VideoConfig } {
  const before = getSetting(VIDEO_CONFIG_KEY) || '';
  const next = setVideoConfig(parseVideoConfigInput(input));
  return { changed: JSON.stringify(next) !== before, next };
}

/**
 * 同步下来的模型配置 → 视频回退数据（多端同步的 agent_model_config）。
 *
 * 直接读偏好值而不是走 sync/agentModelSync：这里只做只读展示/调用，没必要把同步队列模块拉进来；
 * 合并后的偏好值就是本机已知的最新一份（应用远端后会把合并结果写回偏好）。
 */
function syncedModelConfig(): SyncedAgentModelConfig | null {
  try {
    const preference = preferenceValue(AGENT_MODEL_CONFIG_KEY);
    return parseAgentModelConfig(preference?.value ?? getSetting(AGENT_MODEL_CONFIG_KEY));
  } catch {
    return null;
  }
}

function toVideoFallback(config: SyncedAgentModelConfig | null): VideoModelFallback {
  if (!config) return {};
  const providers: DshProvider[] = Object.entries(config.providers).map(([id, provider]) => ({
    id,
    ...(provider.displayName ? { displayName: provider.displayName } : {}),
    ...(provider.api ? { api: provider.api } : {}),
    ...(provider.baseURL ? { baseURL: provider.baseURL } : {}),
    ...(provider.apiKeyEnv ? { apiKeyEnv: provider.apiKeyEnv } : {}),
    models: provider.models.map((model) => ({ ...model })),
  }));
  return { providers, keys: config.keys };
}

function syncedVideoFallback(): VideoModelFallback {
  return toVideoFallback(syncedModelConfig());
}

/**
 * 当前解析到的视频模型：
 *  1. 优先读取原生 SQLite 模型配置（nativeConfig）；
 *  2. 兼容读取旧 `$DSH_HOME` 配置文件；
 *  3. 本机未配 Key 时回退多端同步的 `agent_model_config`。
 */
export function videoModelConfig(): VideoModelResolution {
  const nativeConfig = getNativeModelsConfig();
  const nativeFallback = toVideoFallback(nativeConfig);
  const fromNative = resolveVideoModel('', nativeFallback);
  if (fromNative.configured) {
    return { ...fromNative, keySource: 'local' };
  }
  const home = bundledDshHome();
  const local = resolveVideoModel(home);
  if (local.configured) return local;
  return resolveVideoModel(home, syncedVideoFallback());
}

/** 实际视频理解模型来源：优先直接复用具备视频能力的 Agent 模型，否则回退保留的视频理解模型 */
export type EffectiveVideoModelSource = 'agent' | 'fallback' | 'none';

export interface EffectiveVideoModelResolution extends VideoModelResolution {
  source: EffectiveVideoModelSource;
  agentSupportsVideo: boolean;
  agentModelLabel: string;
}

/** 若当前 Agent 端点本身具备视频理解能力（支持 video 模态且走 OpenAI 兼容协议），直接转成视频模型配置 */
export function agentEndpointToVideoModel(
  endpoint: ResolvedAgentEndpoint | null | undefined,
): ResolvedVideoModel | null {
  if (!endpoint || !endpoint.supportsVideo) return null;
  if (endpoint.api !== VIDEO_MODEL_API) return null;
  if (!endpoint.baseUrl || !endpoint.apiKey || !endpoint.model) return null;
  return {
    providerId: endpoint.provider,
    providerName: endpoint.providerLabel || endpoint.provider,
    baseUrl: endpoint.baseUrl,
    api: endpoint.api,
    model: endpoint.model,
    apiKey: endpoint.apiKey,
    keyRef: '',
  };
}

/**
 * 解析收集箱提炼视频实际要用的视觉理解模型：
 *  1. 若内置 Agent 当前生效模型本身具备视频能力，直接复用它（不再需要单独配置兜底视频模型）；
 *  2. 否则在「视频理解模型」开关开启时，回退使用保留的视频理解模型（如 DashScope qwen3.8-omni-flash）。
 */
export function resolveEffectiveVideoModel(options: {
  agentEndpoint?: ResolvedAgentEndpoint | null;
  config?: VideoConfig;
  fallback?: VideoModelResolution;
} = {}): EffectiveVideoModelResolution {
  const config = options.config ?? getVideoConfig();
  const endpoint = options.agentEndpoint !== undefined
    ? options.agentEndpoint
    : resolveNativeModelEndpoint();
  const agentVideo = agentEndpointToVideoModel(endpoint);
  const agentModelLabel = endpoint
    ? `${endpoint.model} · ${endpoint.providerLabel || endpoint.provider}`
    : '';

  if (agentVideo) {
    return {
      provider: agentVideo,
      missing: [],
      providerFound: true,
      configured: true,
      keySource: 'local',
      source: 'agent',
      agentSupportsVideo: true,
      agentModelLabel,
    };
  }

  const fallback = options.fallback ?? videoModelConfig();
  if (!config.enabled) {
    return {
      ...fallback,
      configured: false,
      source: 'none',
      agentSupportsVideo: false,
      agentModelLabel,
    };
  }

  return {
    ...fallback,
    source: fallback.configured ? 'fallback' : 'none',
    agentSupportsVideo: false,
    agentModelLabel,
  };
}

/** 能不能直接提炼：当前 Agent 模型具备视频能力，或兜底视频理解开关打开且模型与 Key 齐全 */
export function videoConfigReady(
  config: VideoConfig = getVideoConfig(),
  model?: ResolvedVideoModel,
  agentEndpoint?: ResolvedAgentEndpoint | null,
): boolean {
  if (model) {
    if (!config.enabled) return false;
    return missingVideoModelFields(model).length === 0;
  }
  return resolveEffectiveVideoModel({ config, agentEndpoint }).configured;
}

/** 不可用时的可读中文原因（界面 hint 与任务错误共用） */
export function videoConfigHint(
  config: VideoConfig = getVideoConfig(),
  model?: ResolvedVideoModel,
  agentEndpoint?: ResolvedAgentEndpoint | null,
): string {
  if (model) {
    if (!config.enabled) return '视频理解未启用：请到 设置 → Agent 与自动化 → 视频理解模型 打开开关';
    const missing = missingVideoModelFields(model);
    const where = '（设置 → Agent 与自动化 → 视频理解模型 → 去配置，在内置 Agent 控制台的「模型」里填 API Key）';
    return missing.length ? '视频理解模型还缺：' + missing.join('、') + where : '';
  }
  const effective = resolveEffectiveVideoModel({ config, agentEndpoint });
  if (effective.source === 'agent' || effective.source === 'fallback') return '';
  if (!config.enabled) return '视频理解未启用：请到 设置 → Agent 与自动化 → 视频理解模型 打开开关';
  const where = '（设置 → Agent 与自动化 → 视频理解模型 → 去配置，在内置 Agent 控制台的「模型」里填 DashScope API Key）';
  if (!effective.providerFound) {
    return '视频理解模型还没有初始化：打开 设置 → Agent 与自动化 → 视频理解模型 会自动预置 DashScope 提供商' + where;
  }
  return effective.missing.length ? '视频理解模型还缺：' + effective.missing.join('、') + where : '';
}

/**
 * 把库里旧的 video_config JSON 归一化成只含 enabled（清掉 v1.5.x 的 baseUrl/apiKey/model 等字段）。
 *
 * 必须在 stampPreference / recordLocalChange 之前跑：否则旧 JSON 里的陈旧 Key 会被当设置同步出去。
 * @returns 是否真的改写了设置（调用方据此 stamp + 入队一次）
 */
export function normalizeStoredVideoConfig(): boolean {
  const raw = getSetting(VIDEO_CONFIG_KEY) || '';
  if (!raw) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // 坏 JSON 按默认值归一化：旧面板写坏的配置不再阻塞同步
    parsed = {};
  }
  const normalized = JSON.stringify(normalize(parsed));
  if (normalized === raw) return false;
  setSetting(VIDEO_CONFIG_KEY, normalized);
  return true;
}

/**
 * 给前端的状态摘要：永远不返回 API Key，只给 hasKey + keySource。
 * keySource：local=本机控制台配了 Key / synced=来自多端同步 / none=未配置（前端据此显示 Key 来源）。
 */
export function videoConfigStatus() {
  const config = getVideoConfig();
  const resolution = videoModelConfig();
  const effective = resolveEffectiveVideoModel({ config, fallback: resolution });
  const model = resolution.provider;
  const syncedPreference = resolution.keySource === 'synced' ? preferenceValue(AGENT_MODEL_CONFIG_KEY) : null;
  const distill = getInboxDistillConfig();
  return {
    configured: effective.configured,
    enabled: config.enabled,
    provider: model.providerId,
    providerName: model.providerName,
    baseUrl: model.baseUrl,
    model: model.model,
    hasKey: Boolean(model.apiKey),
    keySource: resolution.keySource,
    agentSupportsVideo: effective.agentSupportsVideo,
    agentModelLabel: effective.agentModelLabel,
    activeSource: effective.source,
    activeModel: effective.configured ? effective.provider.model : '',
    activeProviderName: effective.configured ? effective.provider.providerName : '',
    bilibiliStrategy: distill.bilibiliStrategy,
    ...(syncedPreference ? { keyFromNode: syncedPreference.nodeId } : {}),
    missing: effective.source === 'agent' ? [] : config.enabled ? resolution.missing : [],
    // 旧面板字段：固定值，保持旧客户端能正常渲染（v1.5.x APK 里的旧 Web 包）
    maxTokens: VIDEO_MAX_TOKENS,
    quality: VIDEO_QUALITY,
    douyinBrowser: VIDEO_DOUYIN_BROWSER,
  };
}
