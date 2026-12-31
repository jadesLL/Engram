export type ReasoningEffortLevel = 'low' | 'medium' | 'high';

export const DEFAULT_REASONING_EFFORT: ReasoningEffortLevel = 'medium';
export const REASONING_EFFORT_LEVELS: readonly ReasoningEffortLevel[] = ['low', 'medium', 'high'];

/**
 * 模型支持的思考强度档位（DSH `reasoningEfforts` 形状：key 是档位，value 是发送值）。
 * Engram 只使用 low / medium / high 三档，value 统一归一到同一档位名。
 */
export type ModelReasoningEfforts = Partial<Record<ReasoningEffortLevel, string>>;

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

function buildModelReasoningEfforts(levels: ReadonlySet<ReasoningEffortLevel>): ModelReasoningEfforts {
  const out: ModelReasoningEfforts = {};
  for (const level of REASONING_EFFORT_LEVELS) {
    if (levels.has(level)) out[level] = level;
  }
  return out;
}

/**
 * 归一化模型声明的思考强度支持集：
 * - 缺省（undefined / null）= 未声明：旧配置默认支持全部三档；
 * - DSH 风格对象 `{ low: 'low', high: 'max' }`：按 key 取档位，忽略 off / 未知项；
 * - ZCode 风格数组 `['low', 'high']` 或单个档位字符串：同样归一化；
 * - `false` 或空对象/空数组 = 明确声明不支持任何档位（不会发送思考强度）。
 * 返回 undefined 表示「未声明」（沿用默认全部支持），与明确清空 `{}` 区分。
 */
export function normalizeModelReasoningEfforts(value: unknown): ModelReasoningEfforts | undefined {
  if (value === undefined || value === null) return undefined;
  if (value === false) return {};
  if (Array.isArray(value)) {
    const levels = new Set<ReasoningEffortLevel>();
    for (const item of value) {
      const level = normalizeReasoningEffort(item);
      if (level) levels.add(level);
    }
    return buildModelReasoningEfforts(levels);
  }
  if (typeof value === 'string') {
    const level = normalizeReasoningEffort(value);
    return level ? buildModelReasoningEfforts(new Set([level])) : undefined;
  }
  if (typeof value === 'object') {
    const levels = new Set<ReasoningEffortLevel>();
    for (const key of Object.keys(value as Record<string, unknown>)) {
      const level = normalizeReasoningEffort(key);
      if (level) levels.add(level);
    }
    return buildModelReasoningEfforts(levels);
  }
  return undefined;
}

/** 模型实际支持的档位列表（升序）；未声明时按全部三档兼容旧配置 */
export function supportedModelReasoningEfforts(value: unknown): ReasoningEffortLevel[] {
  const normalized = normalizeModelReasoningEfforts(value);
  if (normalized === undefined) return [...REASONING_EFFORT_LEVELS];
  return REASONING_EFFORT_LEVELS.filter((level) => normalized[level] !== undefined);
}

export function cloneModelReasoningEfforts(value: ModelReasoningEfforts | undefined): ModelReasoningEfforts | undefined {
  return value === undefined ? undefined : { ...value };
}

/**
 * 为指定模型解析实际要发送的思考强度：
 * - 模型不支持任何档位 → undefined（不发送该参数，由模型自身默认行为决定）；
 * - 期望档位在支持集内 → 使用期望档位；
 * - 否则回落到期望档位以下最接近的支持档；若都高于期望档，则取最低支持档。
 */
export function resolveModelReasoningEffort(
  supported: readonly ReasoningEffortLevel[],
  desired: unknown,
): ReasoningEffortLevel | undefined {
  if (!supported.length) return undefined;
  const wanted = effectiveReasoningEffort(desired);
  if (supported.includes(wanted)) return wanted;
  const wantedIndex = REASONING_EFFORT_LEVELS.indexOf(wanted);
  const atOrBelow = supported.filter((level) => REASONING_EFFORT_LEVELS.indexOf(level) <= wantedIndex);
  return atOrBelow.length ? atOrBelow[atOrBelow.length - 1] : supported[0];
}
