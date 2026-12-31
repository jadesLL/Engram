export type ReasoningEffort = 'low' | 'medium' | 'high';

export const DEFAULT_REASONING_EFFORT: ReasoningEffort = 'medium';

export const REASONING_EFFORT_OPTIONS: Array<{ value: ReasoningEffort; label: string }> = [
  { value: 'low', label: '低（更快）' },
  { value: 'medium', label: '中（均衡，默认）' },
  { value: 'high', label: '高（更深入）' },
];

/** 归一化为三档：low / medium / high；旧版别名会映射到最近档，缺省/未知值回到默认「中」 */
export function normalizeReasoningEffort(value: unknown): ReasoningEffort {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (raw === 'low' || raw === 'minimal') return 'low';
  if (raw === 'high' || raw === 'xhigh' || raw === 'max') return 'high';
  return 'medium';
}
