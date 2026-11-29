import { bundledDshExecutable, bundledDshHome, bundledDshVersion, getAgentConfig } from './config.js';
import { ensureAgentNodeRuntime } from './agentNode.js';
import { resolveAgentModelRoute, type AgentModelRoute } from './agentModelRoute.js';
import { readAgentModelConfig, type SyncedAgentModelConfig } from '../lib/agentModelConfig.js';

/**
 * 聊天抽屉「本对话模型」下拉的数据面。
 *
 * 只读本机配置，不启动控制台进程：
 *  - 模型目录来自 profile patch（`llm-deepseek` 官方 + `llm-pi-ai` 自定义提供商），与控制台写的是同一份；
 *  - 有效默认模型来自 `dsh --dump-config`（控制台保存过就是它，没保存过就是 dsh bundle 默认），
 *    和聊天运行时的取值口径完全一致（见 agentModelRoute.ts）。
 *
 * 读不到 dump（旧 dsh / 启动失败）时退回 profile patch 里的 `agent-default-model`；
 * 都读不到就只返回模型目录，前端把「默认」显示成默认模型。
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

const OFFICIAL_PROVIDER = 'deepseek-official';
const OFFICIAL_LABEL = 'DeepSeek';

/**
 * 目录 + 默认模型 → 下拉数据（纯函数，便于钉住去重与标签口径）。
 *
 * 默认模型一定在选项里：控制台目录可能没声明它（目录外模型、刚删掉旧条目），
 * 不补一项的话下拉会显示当前值但点不回它。
 */
export function chatModelOptions(
  config: SyncedAgentModelConfig,
  defaultRoute: AgentModelRoute | null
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
    push(OFFICIAL_PROVIDER, OFFICIAL_LABEL, model.id, model.name || model.id);
  }
  for (const [id, provider] of Object.entries(config.providers)) {
    const providerLabel = provider.displayName || id;
    for (const model of provider.models) push(id, providerLabel, model.id, model.name || model.id);
  }
  if (defaultRoute) {
    const known = options.find((item) => item.provider === defaultRoute.provider);
    push(defaultRoute.provider, known?.providerLabel || defaultRoute.provider, defaultRoute.model, defaultRoute.model);
  }
  return { default: defaultRoute, options };
}

/** 读本机可用的聊天模型（设置页/聊天抽屉共用；失败一律降级为空目录，绝不抛） */
export function chatModelsPayload(): ChatModelsPayload {
  const home = bundledDshHome();
  let config: SyncedAgentModelConfig = {
    version: 1,
    official: {},
    providers: {},
    default: { provider: '', model: '' },
    keys: {},
  };
  try {
    config = readAgentModelConfig(home);
  } catch {
    /* 配置读不到：只剩默认模型 */
  }

  let defaultRoute: AgentModelRoute | null = null;
  try {
    const node = ensureAgentNodeRuntime();
    const dshBin = getAgentConfig().dshPath || bundledDshExecutable();
    if (node.ok && dshBin) {
      defaultRoute = resolveAgentModelRoute({ node: node.path, dshBin, home, version: bundledDshVersion() }) ?? null;
    }
  } catch {
    /* 运行时不可用时退回 profile patch 里的默认值 */
  }
  if (!defaultRoute && config.default.provider && config.default.model) {
    defaultRoute = { provider: config.default.provider, model: config.default.model };
  }
  return chatModelOptions(config, defaultRoute);
}
