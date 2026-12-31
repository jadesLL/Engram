export type ReasoningEffort = 'low' | 'medium' | 'high';

export const DEFAULT_REASONING_EFFORT: ReasoningEffort = 'medium';
export const REASONING_EFFORT_LEVELS: readonly ReasoningEffort[] = ['low', 'medium', 'high'];

export const REASONING_EFFORT_LABELS: Record<ReasoningEffort, string> = {
  low: '低',
  medium: '中',
  high: '高',
};

export const REASONING_EFFORT_OPTIONS: Array<{ value: ReasoningEffort; label: string }> = [
  { value: 'low', label: '低（更快）' },
  { value: 'medium', label: '中（均衡，默认）' },
  { value: 'high', label: '高（更深入）' },
];

/** 模型支持的思考强度档位（DSH `reasoningEfforts` 形状：key 是档位，value 是发送值） */
export type ModelReasoningEfforts = Partial<Record<ReasoningEffort, string>>;

/** 严格解析思考强度别名（minimal → low、xhigh / max → high）；空值、none / off、未知值返回 undefined */
export function parseReasoningEffortLevel(value: unknown): ReasoningEffort | undefined {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!raw) return undefined;
  if (raw === 'low' || raw === 'minimal') return 'low';
  if (raw === 'medium') return 'medium';
  if (raw === 'high' || raw === 'xhigh' || raw === 'max') return 'high';
  return undefined;
}

/** 归一化为三档：low / medium / high；缺省/未知值回到默认「中」 */
export function normalizeReasoningEffort(value: unknown): ReasoningEffort {
  return parseReasoningEffortLevel(value) ?? DEFAULT_REASONING_EFFORT;
}

function buildModelReasoningEfforts(levels: ReadonlySet<ReasoningEffort>): ModelReasoningEfforts {
  const out: ModelReasoningEfforts = {};
  for (const level of REASONING_EFFORT_LEVELS) {
    if (levels.has(level)) out[level] = level;
  }
  return out;
}

/**
 * 归一化模型支持的思考强度：
 * - 缺省（undefined / null）= 未声明：旧配置默认支持全部三档；
 * - DSH 对象 `{ low: 'low', high: 'max' }`、ZCode 数组 `['low', 'high']` 或单个档位字符串；
 * - `false` / 空对象 / 空数组 = 明确不支持任何档位。
 */
export function normalizeModelReasoningEfforts(value: unknown): ModelReasoningEfforts | undefined {
  if (value === undefined || value === null) return undefined;
  if (value === false) return {};
  if (Array.isArray(value)) {
    const levels = new Set<ReasoningEffort>();
    for (const item of value) {
      const level = parseReasoningEffortLevel(item);
      if (level) levels.add(level);
    }
    return buildModelReasoningEfforts(levels);
  }
  if (typeof value === 'string') {
    const level = parseReasoningEffortLevel(value);
    return level ? buildModelReasoningEfforts(new Set([level])) : undefined;
  }
  if (typeof value === 'object') {
    const levels = new Set<ReasoningEffort>();
    for (const key of Object.keys(value as Record<string, unknown>)) {
      const level = parseReasoningEffortLevel(key);
      if (level) levels.add(level);
    }
    return buildModelReasoningEfforts(levels);
  }
  return undefined;
}

/** 模型实际支持的档位（升序）；未声明时兼容旧配置，返回全部三档 */
export function supportedModelReasoningEfforts(value: unknown): ReasoningEffort[] {
  const normalized = normalizeModelReasoningEfforts(value);
  if (normalized === undefined) return [...REASONING_EFFORT_LEVELS];
  return REASONING_EFFORT_LEVELS.filter((level) => normalized[level] !== undefined);
}

/** 把一组档位转成模型字段形状（用于模型行勾选与保存） */
export function modelReasoningEffortsFromLevels(levels: readonly ReasoningEffort[]): ModelReasoningEfforts {
  return buildModelReasoningEfforts(new Set(levels));
}

export function cloneModelReasoningEfforts(value: ModelReasoningEfforts | undefined): ModelReasoningEfforts | undefined {
  return value === undefined ? undefined : { ...value };
}

/**
 * 为指定模型解析实际要发送的思考强度：
 * - 模型不支持任何档位 → undefined（不发送该参数）；
 * - 期望档位受支持 → 直接使用；
 * - 否则回落到不超过期望档位的最高支持档；若支持档都更高，则取最低支持档。
 */
export function resolveModelReasoningEffort(
  supported: readonly ReasoningEffort[],
  desired: unknown,
): ReasoningEffort | undefined {
  if (!supported.length) return undefined;
  const wanted = normalizeReasoningEffort(desired);
  if (supported.includes(wanted)) return wanted;
  const wantedIndex = REASONING_EFFORT_LEVELS.indexOf(wanted);
  const atOrBelow = supported.filter((level) => REASONING_EFFORT_LEVELS.indexOf(level) <= wantedIndex);
  return atOrBelow.length ? atOrBelow[atOrBelow.length - 1] : supported[0];
}
