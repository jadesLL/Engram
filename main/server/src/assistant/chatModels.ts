import type { SyncedAgentModelConfig } from '../lib/agentModelConfig.js';
import {
  effectiveReasoningEffort,
  resolveModelReasoningEffort,
  supportedModelReasoningEfforts,
  type ReasoningEffortLevel,
} from '../lib/reasoningEffort.js';
import {
  effectiveDefaultRoute,
  getNativeModelsConfig,
  OFFICIAL_PROVIDER_ID,
  type AgentModelRoute,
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
}

export interface ChatModelsPayload {
  /** 当前有效默认模型（会话没有指定时用它）；reasoningEffort 已按默认模型支持集回落 */
  default: AgentModelRoute | null;
  /** 控制台配置的默认思考强度档位名（未按模型回落）；会话显式模型未指定强度时以它为期望档位 */
  defaultReasoningEffort: ReasoningEffortLevel;
  options: ChatModelOption[];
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
  return { default: resolvedDefault, defaultReasoningEffort: defaultEffort, options };
}

/** 读本机可用的聊天模型（设置页/聊天抽屉共用；失败一律降级为空目录，绝不抛） */
export function chatModelsPayload(): ChatModelsPayload {
  try {
    const config = getNativeModelsConfig();
    const defaultRoute = effectiveDefaultRoute();
    return chatModelOptions(config, defaultRoute);
  } catch {
    return { default: null, defaultReasoningEffort: effectiveReasoningEffort(undefined), options: [] };
  }
}
