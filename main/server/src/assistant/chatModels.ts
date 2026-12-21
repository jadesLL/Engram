import type { SyncedAgentModelConfig } from '../lib/agentModelConfig.js';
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
}

export interface ChatModelsPayload {
  /** 当前有效默认模型（会话没有指定时用它）；读不到为 null */
  default: AgentModelRoute | null;
  options: ChatModelOption[];
}

const OFFICIAL_LABEL = 'DeepSeek';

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
  const push = (provider: string, providerLabel: string, model: string, label: string) => {
    if (!provider || !model) return;
    const key = `${provider}\u0000${model}`;
    if (seen.has(key)) return;
    seen.add(key);
    options.push({ provider, providerLabel, model, label: label || model });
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
  return { default: defaultRoute, options };
}

/** 读本机可用的聊天模型（设置页/聊天抽屉共用；失败一律降级为空目录，绝不抛） */
export function chatModelsPayload(): ChatModelsPayload {
  try {
    const config = getNativeModelsConfig();
    const defaultRoute = effectiveDefaultRoute();
    return chatModelOptions(config, defaultRoute);
  } catch {
    return { default: null, options: [] };
  }
}
