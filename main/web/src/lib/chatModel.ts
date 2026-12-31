import type { SelectOption } from './agentConsoleApi';
import {
  DEFAULT_REASONING_EFFORT,
  normalizeReasoningEffort,
  reasoningEffortLabel,
  resolveModelReasoningEffort,
  supportedModelReasoningEfforts,
  type ReasoningEffort,
} from './reasoningEffort.ts';

/**
 * 对话输入区模型 / 思考强度下拉的数据整形。
 *
 * 选择是「全局记住」的：服务端 `/api/assistant/models` 同时返回控制台默认模型/默认强度（未选过时用）
 * 和本机记住的选择 `preference`。下拉只列真实模型与真实档位（没有「跟随默认」伪选项），
 * 选中值由 `preference` 决定；一旦用户选过，换会话、新建对话、重启软件都保持。
 *
 * 值编码：provider 与 model 之间用 NUL（模型 id 里不会出现），避免 `provider/model`
 * 这种分隔符跟模型名里的 `/` 撞上（pi-ai 的模型 id 常见 `openai/gpt-4o` 形态）。
 */

export interface ChatModelRoute {
  /** 缺省 = 尚未指定模型（用控制台默认模型） */
  provider?: string;
  model?: string;
  /** 全局记住的思考强度档位名；缺省 = 用控制台默认强度并按当前模型支持集回落 */
  reasoningEffort?: ReasoningEffort;
}

export interface ChatModelApiOption {
  provider: string;
  providerLabel: string;
  model: string;
  label: string;
  /** 模型声明的思考强度档位（从低到高；空数组 = 该模型不发送思考强度） */
  reasoningEfforts: ReasoningEffort[];
  /** 该模型是否声明了视频输入能力（旧服务端缺字段按 false） */
  supportsVideo: boolean;
}

export interface ChatModelsPayload {
  /** 控制台默认模型（用户从未选过模型时用它） */
  default: ChatModelRoute | null;
  /** 控制台配置的默认思考强度（用户从未选过强度时用它，再按模型支持集回落） */
  defaultReasoningEffort: ReasoningEffort;
  /** 用户记住的选择；{} = 还没选过 */
  preference: ChatModelRoute;
  options: ChatModelApiOption[];
}

const SEP = '\u0000';

export function hasExplicitModelRoute(
  route: ChatModelRoute | null | undefined,
): route is ChatModelRoute & { provider: string; model: string } {
  return Boolean(route && route.provider && route.model);
}

export function modelChoiceValue(route: ChatModelRoute | null | undefined): string {
  if (!route || !route.provider || !route.model) return '';
  return `${route.provider}${SEP}${route.model}`;
}

/** 解析模型下拉选中的值；空串/脏值返回 null（下拉已没有「跟随默认」项，解析不出来就不动） */
export function parseModelChoiceValue(value: string): ChatModelRoute | null {
  const index = value.indexOf(SEP);
  if (index <= 0) return null;
  const provider = value.slice(0, index).trim();
  const model = value.slice(index + 1).trim();
  return provider && model ? { provider, model } : null;
}

export function chatModelRouteLabel(payload: ChatModelsPayload | null, route: ChatModelRoute): string {
  if (!hasExplicitModelRoute(route)) {
    return payload?.default && hasExplicitModelRoute(payload.default)
      ? chatModelRouteLabel(payload, payload.default)
      : '默认模型';
  }
  const option = payload?.options.find((item) => item.provider === route.provider && item.model === route.model);
  if (option) return `${option.providerLabel} · ${option.label}`;
  return `${route.provider} · ${route.model}`;
}

/** 当前选中的模型：优先用全局记住的选择，从未选过模型时才用控制台默认模型 */
export function chatModelSelectedRoute(payload: ChatModelsPayload | null): ChatModelRoute | null {
  if (!payload) return null;
  const preferred = payload.preference;
  if (hasExplicitModelRoute(preferred)) return { provider: preferred.provider, model: preferred.model };
  return hasExplicitModelRoute(payload.default)
    ? { provider: payload.default.provider, model: payload.default.model }
    : null;
}

/**
 * 当前模型支持的思考强度档位：显式传 route 按 route，否则按当前选中的模型；空数组 = 不展示强度控件。
 */
export function chatModelSupportedEfforts(
  payload: ChatModelsPayload | null,
  route?: ChatModelRoute | null,
): ReasoningEffort[] {
  if (!payload) return [];
  const effective = route !== undefined ? route : chatModelSelectedRoute(payload);
  if (!effective || !effective.provider || !effective.model) return [];
  const option = payload.options.find((item) => item.provider === effective.provider && item.model === effective.model);
  return option ? [...option.reasoningEfforts] : [];
}

/** 未指定思考强度时的期望档位：控制台默认强度 */
export function chatModelDefaultEffortForRoute(
  payload: ChatModelsPayload | null,
  route?: ChatModelRoute | null,
): ReasoningEffort | undefined {
  if (!payload) return undefined;
  const supported = chatModelSupportedEfforts(payload, route);
  if (!supported.length) return undefined;
  const desired = payload.defaultReasoningEffort ?? payload.default?.reasoningEffort ?? DEFAULT_REASONING_EFFORT;
  return resolveModelReasoningEffort(supported, desired);
}

/**
 * 当前实际生效的思考强度：
 * - 模型不支持任何档位 → undefined；
 * - 显式 route 带了强度（测试/工具函数）→ 该期望档位；
 * - 否则用全局记住的强度 `preference.reasoningEffort`；
 * - 都没选过 → 控制台默认强度；统一按模型支持集回落。
 */
export function chatModelEffortForRoute(
  payload: ChatModelsPayload | null,
  route?: ChatModelRoute | null,
): ReasoningEffort | undefined {
  if (!payload) return undefined;
  const supported = chatModelSupportedEfforts(payload, route);
  if (!supported.length) return undefined;
  const desired = route?.reasoningEffort
    ?? payload.preference.reasoningEffort
    ?? payload.defaultReasoningEffort
    ?? payload.default?.reasoningEffort
    ?? DEFAULT_REASONING_EFFORT;
  return resolveModelReasoningEffort(supported, desired);
}

/** 思考强度下拉的当前值：当前实际生效的具体档位（不存在「跟随默认」空值） */
export function chatEffortSelectValue(
  payload: ChatModelsPayload | null,
  route?: ChatModelRoute | null,
): string {
  return chatModelEffortForRoute(payload, route) ?? '';
}

/**
 * Agent 输入区的思考强度下拉：只列当前模型声明的档位（没有「跟随默认」项），
 * 标签统一「思考：中文（原始档位）」格式，如 思考：低（low）、思考：高（high）、思考：最高（max）。
 */
export function chatEffortSelectOptions(
  payload: ChatModelsPayload | null,
  route?: ChatModelRoute | null,
): SelectOption[] {
  return chatModelSupportedEfforts(payload, route).map((level) => ({
    value: level,
    label: `思考：${reasoningEffortLabel(level)}`,
  }));
}

/**
 * AppSelect 选项：只列真实模型（没有「跟随默认」项），按服务端目录顺序。
 * 当前模型不在目录里（提供商被改过/模型被删）时补一项，保证当前值在列表里能看到勾选。
 */
export function chatModelSelectOptions(
  payload: ChatModelsPayload | null,
  current?: ChatModelRoute | null,
): SelectOption[] {
  const options: SelectOption[] = [];
  const seen = new Set<string>();
  for (const item of payload?.options ?? []) {
    const route = { provider: item.provider, model: item.model };
    const value = modelChoiceValue(route);
    if (!value || seen.has(value)) continue;
    seen.add(value);
    options.push({ value, label: `${item.providerLabel} · ${item.label}` });
  }
  const active = current === undefined ? chatModelSelectedRoute(payload) : current;
  const currentValue = modelChoiceValue(active);
  if (active && currentValue && !seen.has(currentValue)) {
    options.push({ value: currentValue, label: chatModelRouteLabel(payload, active) });
  }
  return options;
}

/** 服务端响应归一化（兼容旧服务端没有 preference 等字段的情况）；读不出东西时返回 null */
export function normalizeChatModelPreference(raw: unknown): ChatModelRoute {
  if (!raw || typeof raw !== 'object') return {};
  const source = raw as Record<string, unknown>;
  const provider = typeof source.provider === 'string' ? source.provider.trim() : '';
  const model = typeof source.model === 'string' ? source.model.trim() : '';
  const reasoningEffort = normalizeReasoningEffort(source.reasoningEffort);
  return {
    ...(provider && model ? { provider, model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

export function normalizeChatModelsPayload(raw: unknown): ChatModelsPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const source = raw as Record<string, any>;
  const defaultRaw = source.default && typeof source.default === 'object' ? source.default : null;
  const provider = defaultRaw && typeof defaultRaw.provider === 'string' ? defaultRaw.provider.trim() : '';
  const model = defaultRaw && typeof defaultRaw.model === 'string' ? defaultRaw.model.trim() : '';
  const defaultEffort = defaultRaw ? normalizeReasoningEffort(defaultRaw.reasoningEffort) : undefined;
  const defaultReasoningEffort = normalizeReasoningEffort(source.defaultReasoningEffort)
    ?? defaultEffort
    ?? DEFAULT_REASONING_EFFORT;
  const options: ChatModelApiOption[] = [];
  if (Array.isArray(source.options)) {
    const seen = new Set<string>();
    for (const item of source.options) {
      if (!item || typeof item !== 'object') continue;
      const providerId = typeof item.provider === 'string' ? item.provider.trim() : '';
      const modelId = typeof item.model === 'string' ? item.model.trim() : '';
      if (!providerId || !modelId) continue;
      const key = `${providerId}${SEP}${modelId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      options.push({
        provider: providerId,
        providerLabel: typeof item.providerLabel === 'string' && item.providerLabel.trim()
          ? item.providerLabel.trim()
          : providerId,
        model: modelId,
        label: typeof item.label === 'string' && item.label.trim() ? item.label.trim() : modelId,
        reasoningEfforts: supportedModelReasoningEfforts(item.reasoningEfforts),
        supportsVideo: item.supportsVideo === true,
      });
    }
  }
  if (!provider && !model && !options.length) return null;
  return {
    default: provider && model
      ? { provider, model, ...(defaultEffort ? { reasoningEffort: defaultEffort } : {}) }
      : null,
    defaultReasoningEffort,
    preference: normalizeChatModelPreference(source.preference),
    options,
  };
}
