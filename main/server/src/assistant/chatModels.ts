import type { SyncedAgentModelConfig } from '../lib/agentModelConfig.js';
import { getSetting, setSetting } from '../lib/db.js';
import {
  effectiveReasoningEffort,
  normalizeReasoningEffort,
  resolveModelReasoningEffort,
  supportedModelReasoningEfforts,
  type ReasoningEffortLevel,
} from '../lib/reasoningEffort.js';
import {
  effectiveDefaultRoute,
  getNativeModelsConfig,
  modelSupportsVideo,
  OFFICIAL_PROVIDER_ID,
  type AgentModelRoute,
  type SessionModelRoute,
} from './nativeConfig.js';

/**
 * 聊天抽屉「本对话模型」下拉的数据面。
 *
 * 直接从 SQLite 原生模型配置（nativeConfig.ts）读取，零子进程、毫秒级返回。
 */

export interface ChatModelOption {
  provider: string;
  /** 给下拉分组/前缀用的提供商名（官方是 DeepSeek，自定义取 displayName） */
  providerLabel: string;
  model: string;
  label: string;
  /** 该模型声明的思考强度档位（从低到高；空数组 = 明确不发送思考强度） */
  reasoningEfforts: ReasoningEffortLevel[];
  /** 该模型是否声明了视频输入能力（收集箱提炼视频据此引导选模型） */
  supportsVideo: boolean;
}

export interface ChatModelsPayload {
  /** 控制台默认模型（用户从未选过模型时用它）；reasoningEffort 已按默认模型支持集回落 */
  default: AgentModelRoute | null;
  /** 控制台配置的默认思考强度档位名（未按模型回落）；用户从未选过强度时以它为期望档位 */
  defaultReasoningEffort: ReasoningEffortLevel;
  /** 用户在对话输入区记住的模型 / 思考强度选择；空对象 = 还没选过，用控制台默认 */
  preference: ChatModelPreference;
  options: ChatModelOption[];
}

/**
 * 对话输入区全局记住的模型 / 思考强度选择（2027-01-01 起取代「按会话各选各的」）：
 * - 存本机 SQLite `settings`（`chat_model_preference`），不随会话走、不跨端同步；
 * - 用户选过的模型与思考强度在换会话、新建对话、重启软件后都保持，只有从未选过时才用控制台默认。
 */
export const CHAT_MODEL_PREFERENCE_KEY = 'chat_model_preference';

export interface ChatModelPreference {
  provider?: string;
  model?: string;
  reasoningEffort?: string;
}

export function normalizeChatModelPreference(input: unknown): ChatModelPreference {
  if (!input || typeof input !== 'object') return {};
  const raw = input as Record<string, unknown>;
  const provider = typeof raw.provider === 'string' ? raw.provider.trim() : '';
  const model = typeof raw.model === 'string' ? raw.model.trim() : '';
  const reasoningEffort = normalizeReasoningEffort(raw.reasoningEffort);
  return {
    ...(provider && model ? { provider, model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

export function getChatModelPreference(): ChatModelPreference {
  try {
    const raw = getSetting(CHAT_MODEL_PREFERENCE_KEY);
    if (!raw || !raw.trim()) return {};
    return normalizeChatModelPreference(JSON.parse(raw));
  } catch {
    return {};
  }
}

export function saveChatModelPreference(input: unknown): ChatModelPreference {
  const pref = normalizeChatModelPreference(input);
  setSetting(CHAT_MODEL_PREFERENCE_KEY, Object.keys(pref).length ? JSON.stringify(pref) : '');
  return pref;
}

/** 运行时用的模型路由：只来自全局记忆；空 = 控制台默认模型 + 默认强度 */
export function chatModelPreferenceRoute(pref: ChatModelPreference): SessionModelRoute | null {
  const normalized = normalizeChatModelPreference(pref);
  const route: SessionModelRoute = {
    ...(normalized.provider && normalized.model
      ? { provider: normalized.provider, model: normalized.model }
      : {}),
    ...(normalized.reasoningEffort ? { reasoningEffort: normalized.reasoningEffort } : {}),
  };
  return Object.keys(route).length ? route : null;
}

/**
 * 校验本轮上下文里携带的模型覆盖（收集箱提炼等）：provider 与 model 必须成对非空。
 * 非法值返回 null（视为未指定，走默认模型路由）。
 */
export function normalizeContextModelRoute(value: unknown): { provider: string; model: string } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const provider = typeof source.provider === 'string' ? source.provider.trim() : '';
  const model = typeof source.model === 'string' ? source.model.trim() : '';
  if (!provider || !model || provider.length > 120 || model.length > 200) return null;
  return { provider, model };
}

const OFFICIAL_LABEL = 'DeepSeek';

/** 按 provider/model 找模型目录里声明的思考强度支持集；未声明模型兼容全部三档 */
function effortsForModel(config: SyncedAgentModelConfig, provider: string, model: string): ReasoningEffortLevel[] {
  if (provider === OFFICIAL_PROVIDER_ID || provider === 'deepseek') {
    const meta = (config.official.models ?? []).find((item) => item.id === model);
    return supportedModelReasoningEfforts(meta?.reasoningEfforts);
  }
  const providerConfig = config.providers[provider];
  const meta = providerConfig?.models.find((item) => item.id === model);
  return supportedModelReasoningEfforts(meta?.reasoningEfforts);
}

/**
 * 目录 + 默认模型 → 下拉数据（纯函数，便于钉住去重与标签口径）。
 *
 * 默认模型一定在选项里：避免下拉显示当前值却点不回去。
 */
export function chatModelOptions(
  config: SyncedAgentModelConfig,
  defaultRoute: AgentModelRoute | null,
  preference: ChatModelPreference = {},
): ChatModelsPayload {
  const options: ChatModelOption[] = [];
  const seen = new Set<string>();
  const defaultEffort = effectiveReasoningEffort(config.default?.reasoningEffort);
  const push = (provider: string, providerLabel: string, model: string, label: string) => {
    if (!provider || !model) return;
    const key = `${provider}\u0000${model}`;
    if (seen.has(key)) return;
    seen.add(key);
    options.push({
      provider,
      providerLabel,
      model,
      label: label || model,
      reasoningEfforts: effortsForModel(config, provider, model),
      supportsVideo: modelSupportsVideo(config, provider, model),
    });
  };

  for (const model of config.official.models ?? []) {
    push(OFFICIAL_PROVIDER_ID, OFFICIAL_LABEL, model.id, model.name || model.id);
  }
  for (const [id, provider] of Object.entries(config.providers)) {
    const providerLabel = provider.displayName || id;
    for (const model of provider.models) push(id, providerLabel, model.id, model.name || model.id);
  }
  if (defaultRoute) {
    const known = options.find((item) => item.provider === defaultRoute.provider);
    push(
      defaultRoute.provider,
      known?.providerLabel || (defaultRoute.provider === OFFICIAL_PROVIDER_ID ? OFFICIAL_LABEL : defaultRoute.provider),
      defaultRoute.model,
      defaultRoute.model,
    );
  }
  let resolvedDefault: AgentModelRoute | null = null;
  if (defaultRoute) {
    const supported = effortsForModel(config, defaultRoute.provider, defaultRoute.model);
    const effort = resolveModelReasoningEffort(supported, defaultRoute.reasoningEffort ?? defaultEffort);
    resolvedDefault = {
      provider: defaultRoute.provider,
      model: defaultRoute.model,
      ...(effort ? { reasoningEffort: effort } : {}),
    };
  }
  return { default: resolvedDefault, defaultReasoningEffort: defaultEffort, preference, options };
}

/** 读本机可用的聊天模型（设置页/聊天抽屉共用；失败一律降级为空目录，绝不抛） */
export function chatModelsPayload(): ChatModelsPayload {
  const preference = getChatModelPreference();
  try {
    const config = getNativeModelsConfig();
    const defaultRoute = effectiveDefaultRoute();
    return chatModelOptions(config, defaultRoute, preference);
  } catch {
    return {
      default: null,
      defaultReasoningEffort: effectiveReasoningEffort(undefined),
      preference,
      options: [],
    };
  }
}
