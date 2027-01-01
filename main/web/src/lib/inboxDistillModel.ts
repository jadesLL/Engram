import {
  chatModelRouteLabel,
  modelChoiceValue,
  type ChatModelApiOption,
  type ChatModelsPayload,
} from './chatModel.ts';

/**
 * 收集箱提炼模型选择（2027-01 口径）：
 *  - 不保存「默认提炼模型」，每次点提炼都弹出模型选择框，且打开时不预选任何模型；
 *  - 选定模型即写入内置 Agent 对话全局模型偏好（`chat_model_preference`），对话栏显示的与实际使用的一致；
 *  - 候选模型与内置 Agent 同源（chat store 的 `/api/assistant/models` 目录）。
 */

export interface InboxModelRoute {
  provider: string;
  model: string;
}

export interface InboxDistillSelectOption {
  value: string;
  label: string;
  /** 模型是否声明支持视频：弹窗里据此展示「可看视频」标记 */
  supportsVideo: boolean;
}

export function normalizeInboxModelRoute(raw: unknown): InboxModelRoute | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  const provider = typeof source.provider === 'string' ? source.provider.trim() : '';
  const model = typeof source.model === 'string' ? source.model.trim() : '';
  if (!provider || !model || provider.length > 120 || model.length > 200) return null;
  return { provider, model };
}

/** 模型目录里该路由是否声明支持视频；目录里查不到时按不支持处理 */
export function inboxModelSupportsVideo(
  payload: ChatModelsPayload | null,
  route: InboxModelRoute | null | undefined,
): boolean {
  if (!payload || !route?.provider || !route?.model) return false;
  const option = payload.options.find((item) => item.provider === route.provider && item.model === route.model);
  return option?.supportsVideo === true;
}

/** 目录里声明支持视频的模型 */
export function inboxVideoModelOptions(payload: ChatModelsPayload | null): ChatModelApiOption[] {
  return (payload?.options ?? []).filter((item) => item.supportsVideo);
}

/**
 * 提炼模型弹窗的候选模型（每次都给列表，由调用方强制弹窗）：
 *  - 本次包含视频且目录里有声明支持视频的模型 → 只列这些模型（选了一定能直接看视频）；
 *  - 其余情况（含目录里没有任何视频模型的极端情形）→ 列出全部已配置模型，支持视频的带「可看视频」标记。
 */
export function inboxDistillModelOptions(
  payload: ChatModelsPayload | null,
  hasVideoTarget: boolean,
): ChatModelApiOption[] {
  const all = payload?.options ?? [];
  if (!hasVideoTarget) return [...all];
  const video = inboxVideoModelOptions(payload);
  return video.length ? video : [...all];
}

/** 弹窗列表选项：统一编码 value（provider + NUL + model），支持视频带标记 */
export function inboxDistillSelectOptions(
  payload: ChatModelsPayload | null,
  hasVideoTarget: boolean,
): InboxDistillSelectOption[] {
  return inboxDistillModelOptions(payload, hasVideoTarget).map((option) => ({
    value: modelChoiceValue(option),
    label: `${option.providerLabel} · ${option.label}`,
    supportsVideo: option.supportsVideo,
  }));
}

/** 模型标签（提示与弹窗共用） */
export function inboxModelRouteLabel(
  payload: ChatModelsPayload | null,
  route: InboxModelRoute | null,
): string {
  return route ? chatModelRouteLabel(payload, route) : '';
}
