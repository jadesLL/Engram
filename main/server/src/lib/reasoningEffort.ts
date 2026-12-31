export type ReasoningEffortLevel = 'low' | 'medium' | 'high';

export const DEFAULT_REASONING_EFFORT: ReasoningEffortLevel = 'medium';
export const REASONING_EFFORT_LEVELS: readonly ReasoningEffortLevel[] = ['low', 'medium', 'high'];

/**
 * 归一化思考强度：只接受 low / medium / high 及旧版别名
 * （minimal → low、xhigh / max → high）；空值、none/off、未知值返回 undefined。
 */
export function normalizeReasoningEffort(value: unknown): ReasoningEffortLevel | undefined {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!raw) return undefined;
  if (raw === 'low' || raw === 'minimal') return 'low';
  if (raw === 'medium') return 'medium';
  if (raw === 'high' || raw === 'xhigh' || raw === 'max') return 'high';
  return undefined;
}

/** 实际生效的思考强度：未配置、旧版关闭值或非法值统一回落到默认「中」 */
export function effectiveReasoningEffort(value: unknown): ReasoningEffortLevel {
  return normalizeReasoningEffort(value) ?? DEFAULT_REASONING_EFFORT;
}
