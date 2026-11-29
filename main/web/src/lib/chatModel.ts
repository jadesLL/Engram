import type { SelectOption } from './agentConsoleApi';

/**
 * 聊天抽屉「本对话模型」下拉的数据整形。
 *
 * 服务端 `/api/assistant/models` 返回的是目录 + 当前有效默认模型（不启动控制台）；
 * 这里把它转成 AppSelect 的选项，并负责把 {provider, model} 编成字符串值。
 *
 * 值编码：provider 与 model 之间用 NUL（模型 id 里不会出现），避免 `provider/model`
 * 这种分隔符跟模型名里的 `/` 撞上（pi-ai 的模型 id 常见 `openai/gpt-4o` 形态）。
 */

export interface ChatModelRoute {
  provider: string;
  model: string;
}

export interface ChatModelApiOption {
  provider: string;
  providerLabel: string;
  model: string;
  label: string;
}

export interface ChatModelsPayload {
  default: ChatModelRoute | null;
  options: ChatModelApiOption[];
}

const SEP = '\u0000';

/** 空串 = 跟随默认模型 */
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
  const option = payload?.options.find((item) => item.provider === route.provider && item.model === route.model);
  if (option) return `${option.providerLabel} · ${option.label}`;
  return `${route.provider} · ${route.model}`;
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
  const defaultLabel = defaultRoute ? `跟随默认 · ${chatModelRouteLabel(payload, defaultRoute)}` : '跟随默认模型';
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
      });
    }
  }
  if (!provider && !model && !options.length) return null;
  return { default: provider && model ? { provider, model } : null, options };
}
