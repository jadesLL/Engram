import type { SelectOption } from './agentConsoleApi';
import {
  DEFAULT_REASONING_EFFORT,
  normalizeReasoningEffort,
  reasoningEffortShortLabel,
  resolveModelReasoningEffort,
  supportedModelReasoningEfforts,
  type ReasoningEffort,
} from './reasoningEffort.ts';

/**
 * 聊天抽屉「本对话模型」下拉的数据整形。
 *
 * 服务端 `/api/assistant/models` 返回的是目录（含每个模型支持的思考强度档位）+
 * 当前有效默认模型与默认强度（不启动控制台）；这里把它转成 AppSelect 的选项，
 * 并负责把 {provider, model} 编成字符串值（思考强度单独选择、随路由保存）。
 *
 * 值编码：provider 与 model 之间用 NUL（模型 id 里不会出现），避免 `provider/model`
 * 这种分隔符跟模型名里的 `/` 撞上（pi-ai 的模型 id 常见 `openai/gpt-4o` 形态）。
 */

export interface ChatModelRoute {
  /** 缺省 = 跟随默认模型（此时可以只带 reasoningEffort 覆盖本会话思考强度） */
  provider?: string;
  model?: string;
  /** 会话级思考强度；缺省 = 沿用设置里的默认思考强度并按模型支持集回落 */
  reasoningEffort?: ReasoningEffort;
}

export interface ChatModelApiOption {
  provider: string;
  providerLabel: string;
  model: string;
  label: string;
  /** 模型声明的思考强度档位（从低到高；空数组 = 该模型不发送思考强度） */
  reasoningEfforts: ReasoningEffort[];
}

export interface ChatModelsPayload {
  default: ChatModelRoute | null;
  /** 控制台配置的默认思考强度（未按模型回落） */
  defaultReasoningEffort: ReasoningEffort;
  options: ChatModelApiOption[];
}

const SEP = '\u0000';

/** 是否明确指定了模型（provider + model 都有）；只覆盖思考强度时仍算「跟随默认模型」 */
export function hasExplicitModelRoute(
  route: ChatModelRoute | null | undefined,
): route is ChatModelRoute & { provider: string; model: string } {
  return Boolean(route && route.provider && route.model);
}

/** 空串 = 跟随默认模型（只覆盖思考强度的路由也算跟随默认模型） */
export function modelChoiceValue(route: ChatModelRoute | null | undefined): string {
  if (!route || !route.provider || !route.model) return '';
  return `${route.provider}${SEP}${route.model}`;
}

/** 空串 → null（跟随默认）；脏值也当 null，宁可回默认也不要发一个半截路由 */
export function parseModelChoiceValue(value: string): ChatModelRoute | null {
  const index = value.indexOf(SEP);
  if (index <= 0) return null;
  const provider = value.slice(0, index).trim();
  const model = value.slice(index + 1).trim();
  return provider && model ? { provider, model } : null;
}

/** 路由的可读标签（目录里有就用目录名，没有就用 provider · model 原值） */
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

/**
 * 当前模型支持的思考强度档位：
 * - 无模型 / 目录未加载 / 当前模型不在目录（已删除或旧服务端）→ []（不展示强度控件）；
 * - 只覆盖思考强度、没有指定模型时按默认模型的支持集；
 * - 旧服务端缺少 reasoningEfforts 时按全部三档兼容；
 * - 模型显式声明空集（false）→ []。
 */
export function chatModelSupportedEfforts(
  payload: ChatModelsPayload | null,
  route: ChatModelRoute | null | undefined,
): ReasoningEffort[] {
  if (!payload) return [];
  const effective = hasExplicitModelRoute(route) ? route : payload.default;
  if (!effective || !effective.provider || !effective.model) return [];
  const option = payload.options.find((item) => item.provider === effective.provider && item.model === effective.model);
  return option ? [...option.reasoningEfforts] : [];
}

/** 当前模型的「跟随默认」思考强度：设置里的默认强度按当前模型支持集回落 */
export function chatModelDefaultEffortForRoute(
  payload: ChatModelsPayload | null,
  route: ChatModelRoute | null | undefined,
): ReasoningEffort | undefined {
  if (!payload) return undefined;
  const supported = chatModelSupportedEfforts(payload, route);
  if (!supported.length) return undefined;
  const desired = payload.defaultReasoningEffort ?? payload.default?.reasoningEffort ?? DEFAULT_REASONING_EFFORT;
  return resolveModelReasoningEffort(supported, desired);
}

/**
 * 会话显式指定的思考强度；缺省或模型不支持任何档位时 undefined（= 跟随设置默认）。
 * 期望档位若不在模型支持集里按模型支持集回落，保证 UI 显示的选择项始终存在。
 */
export function chatModelEffortOverride(
  payload: ChatModelsPayload | null,
  route: ChatModelRoute | null | undefined,
): ReasoningEffort | undefined {
  const wanted = normalizeReasoningEffort(route?.reasoningEffort);
  if (!wanted) return undefined;
  const supported = chatModelSupportedEfforts(payload, route);
  if (!supported.length) return undefined;
  return resolveModelReasoningEffort(supported, wanted);
}

/**
 * 当前会话实际生效的思考强度：
 * - 模型不支持任何档位 → undefined；
 * - 会话路由已显式指定且受支持 → 该档位；
 * - 否则按模型支持集回落（未指定时以设置里的默认思考强度为期望档位）。
 */
export function chatModelEffortForRoute(
  payload: ChatModelsPayload | null,
  route: ChatModelRoute | null | undefined,
): ReasoningEffort | undefined {
  return chatModelEffortOverride(payload, route) ?? chatModelDefaultEffortForRoute(payload, route);
}

/** 思考强度下拉的当前值：空串 = 跟随设置默认，其余为会话显式覆盖档位 */
export function chatEffortSelectValue(
  payload: ChatModelsPayload | null,
  route: ChatModelRoute | null | undefined,
): string {
  return chatModelEffortOverride(payload, route) ?? '';
}

/**
 * Agent 输入区的思考强度下拉：
 * - 第一项「跟随默认 · X」：沿用设置 → 控制台里的默认思考强度（空串值，可随时改回）；
 * - 其余只列当前模型支持的档位，标签带「思考：」前缀。
 */
export function chatEffortSelectOptions(
  payload: ChatModelsPayload | null,
  route: ChatModelRoute | null | undefined,
): SelectOption[] {
  const supported = chatModelSupportedEfforts(payload, route);
  if (!supported.length) return [];
  const defaultEffort = chatModelDefaultEffortForRoute(payload, route);
  return [
    {
      value: '',
      label: defaultEffort ? `跟随默认 · ${reasoningEffortShortLabel(defaultEffort)}` : '跟随默认',
    },
    ...supported.map((level) => ({
      value: level,
      label: `思考：${reasoningEffortShortLabel(level)}`,
    })),
  ];
}

/**
 * AppSelect 选项：第一项是「跟随默认」，其余按服务端目录顺序。
 * 当前会话指定的模型不在目录里（目录被改过/模型被删）时补一项，否则下拉打开看不到当前值。
 */
export function chatModelSelectOptions(
  payload: ChatModelsPayload | null,
  current: ChatModelRoute | null
): SelectOption[] {
  const defaultRoute = payload?.default ?? null;
  // 触发条里只带模型名（下拉目录里仍会看到「提供商 · 模型」）：完整写出「跟随默认 · 提供商 · 模型」会把
  // 输入区工具条撑到换行，这里用短标签保证常规抽屉宽度下模型名能完整显示。
  const defaultOption = defaultRoute && hasExplicitModelRoute(defaultRoute)
    ? payload?.options.find((item) => item.provider === defaultRoute.provider && item.model === defaultRoute.model)
    : undefined;
  const defaultModelLabel = defaultRoute
    ? defaultOption?.label || defaultRoute.model || chatModelRouteLabel(payload, defaultRoute)
    : '';
  const defaultLabel = defaultRoute ? `跟随默认 · ${defaultModelLabel}` : '跟随默认模型';
  const options: SelectOption[] = [{ value: '', label: defaultLabel }];
  const seen = new Set<string>(['']);
  for (const item of payload?.options ?? []) {
    const route = { provider: item.provider, model: item.model };
    const value = modelChoiceValue(route);
    if (!value || seen.has(value)) continue;
    seen.add(value);
    options.push({ value, label: `${item.providerLabel} · ${item.label}` });
  }
  const currentValue = modelChoiceValue(current);
  if (current && currentValue && !seen.has(currentValue)) {
    options.push({ value: currentValue, label: chatModelRouteLabel(payload, current) });
  }
  return options;
}

/** 服务端响应归一化（兼容旧服务端没有该接口/字段的情况）；读不出东西时返回 null */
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
      });
    }
  }
  if (!provider && !model && !options.length) return null;
  return {
    default: provider && model
      ? { provider, model, ...(defaultEffort ? { reasoningEffort: defaultEffort } : {}) }
      : null,
    defaultReasoningEffort,
    options,
  };
}
