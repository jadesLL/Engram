import type { SelectOption } from './agentConsoleApi.ts';
import {
  chatModelRouteLabel,
  chatModelSelectOptions,
  chatModelSelectedRoute,
  modelChoiceValue,
  type ChatModelApiOption,
  type ChatModelRoute,
  type ChatModelsPayload,
} from './chatModel.ts';

/**
 * 收集箱提炼模型选择（2027-01 新增）：
 *  - 收集箱页面的「提炼模型」下拉从内置 Agent 控制台已配置的模型目录里选（同一份 `/api/assistant/models`）；
 *  - 未单独设置时跟随对话输入区全局记住的模型（再退回控制台默认模型），与旧行为一致；
 *  - 视频 / 图文条目若当前模型没声明视频能力、而目录里存在支持视频的模型，点提炼时弹出引导让用户选。
 */

export type InboxDistillStrategy = 'subtitle-first' | 'video-first';

export interface InboxModelRoute {
  provider: string;
  model: string;
}

export interface InboxDistillConfig {
  /** 收集箱默认提炼模型；null = 未单独设置，跟随对话输入区全局记住的模型 */
  modelRoute: InboxModelRoute | null;
  bilibiliStrategy: InboxDistillStrategy;
}

export const DEFAULT_INBOX_DISTILL_CONFIG: InboxDistillConfig = {
  modelRoute: null,
  bilibiliStrategy: 'subtitle-first',
};

export function normalizeInboxModelRoute(raw: unknown): InboxModelRoute | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  const provider = typeof source.provider === 'string' ? source.provider.trim() : '';
  const model = typeof source.model === 'string' ? source.model.trim() : '';
  if (!provider || !model || provider.length > 120 || model.length > 200) return null;
  return { provider, model };
}

export function normalizeInboxDistillConfig(raw: unknown): InboxDistillConfig {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    modelRoute: normalizeInboxModelRoute(source.modelRoute),
    bilibiliStrategy: source.bilibiliStrategy === 'video-first' ? 'video-first' : 'subtitle-first',
  };
}

/**
 * 收集箱当前生效的提炼模型：优先收集箱默认模型，未设置时跟随对话输入区全局记住的模型
 * （从未选过对话模型时为控制台默认模型）；都没有时返回 null。
 */
export function inboxEffectiveModelRoute(
  payload: ChatModelsPayload | null,
  configured: InboxModelRoute | null | undefined,
): ChatModelRoute | null {
  if (configured && configured.provider && configured.model) {
    return { provider: configured.provider, model: configured.model };
  }
  return chatModelSelectedRoute(payload);
}

/** 模型目录里该路由是否声明支持视频；目录里查不到时按不支持处理 */
export function inboxModelSupportsVideo(
  payload: ChatModelsPayload | null,
  route: ChatModelRoute | null | undefined,
): boolean {
  if (!payload || !route?.provider || !route?.model) return false;
  const option = payload.options.find((item) => item.provider === route.provider && item.model === route.model);
  return option?.supportsVideo === true;
}

/** 目录里声明支持视频的模型（视频条目引导弹窗的候选） */
export function inboxVideoModelOptions(payload: ChatModelsPayload | null): ChatModelApiOption[] {
  return (payload?.options ?? []).filter((item) => item.supportsVideo);
}

/** 收集箱「提炼模型」下拉选项：在通用模型选项基础上给支持视频的模型加「可看视频」标记 */
export function inboxModelSelectOptions(
  payload: ChatModelsPayload | null,
  current?: ChatModelRoute | null,
): SelectOption[] {
  const videoKeys = new Set(inboxVideoModelOptions(payload).map((item) => modelChoiceValue(item)));
  return chatModelSelectOptions(payload, current).map((option) => ({
    ...option,
    label: videoKeys.has(option.value) ? `${option.label}（可看视频）` : option.label,
  }));
}

/** 视频模型引导弹窗里的一条选项标签 */
export function inboxVideoModelLabel(option: ChatModelApiOption): string {
  return `${option.providerLabel} · ${option.label}`;
}

/**
 * 视频条目录制前判断要不要弹「选视频模型」引导：
 *  - 本次目标里没有视频条目 → 不弹；
 *  - 当前生效模型本身支持视频 → 不弹；
 *  - 目录里没有任何声明支持视频的模型 → 不弹（沿用既有兜底视频理解模型，不打扰）；
 *  - 否则弹窗让用户从支持视频的模型里选一个。
 */
export function videoModelPromptOptions(
  payload: ChatModelsPayload | null,
  currentRoute: ChatModelRoute | null,
  hasVideoTarget: boolean,
): ChatModelApiOption[] | null {
  if (!hasVideoTarget || !payload) return null;
  if (!currentRoute?.provider || !currentRoute?.model) return null;
  if (inboxModelSupportsVideo(payload, currentRoute)) return null;
  const options = inboxVideoModelOptions(payload);
  return options.length ? options : null;
}

/** 当前模型标签（下拉与引导弹窗共用） */
export function inboxModelRouteLabel(
  payload: ChatModelsPayload | null,
  route: ChatModelRoute | null,
): string {
  return chatModelRouteLabel(payload, route ?? {});
}
