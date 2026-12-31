export type ReasoningEffortLevel = string;

export const DEFAULT_REASONING_EFFORT: ReasoningEffortLevel = 'medium';
/** 旧配置未声明模型档位时的默认三档；仍作为缺省兼容口径 */
export const REASONING_EFFORT_LEVELS: readonly ReasoningEffortLevel[] = ['low', 'medium', 'high'];
/** 模型声明: 档位名 → 实际发送给模型 API 的参数值（DSH `reasoningEfforts` 形状） */
export type ModelReasoningEfforts = Record<string, string>;

export const DEFAULT_MODEL_REASONING_EFFORTS: Readonly<ModelReasoningEfforts> = Object.freeze({
  low: 'low',
  medium: 'medium',
  high: 'high',
});

const MAX_LEVEL_NAME_LENGTH = 40;
const MAX_WIRE_VALUE_LENGTH = 200;
const RESERVED_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

/** 归一化档位名或全局选中的档位键：保留用户原始命名（含大小写），只去首尾空白并排除危险键 */
export function normalizeReasoningEffort(value: unknown): string | undefined {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || raw.length > MAX_LEVEL_NAME_LENGTH) return undefined;
  if (!/^[\p{L}\p{N}_.-]+$/u.test(raw) || RESERVED_KEYS.has(raw)) return undefined;
  return raw;
}

/** 实际生效的思考强度：未配置或非法值回落到默认「中」，其余保留调用方声明的档位名 */
export function effectiveReasoningEffort(value: unknown): ReasoningEffortLevel {
  return normalizeReasoningEffort(value) ?? DEFAULT_REASONING_EFFORT;
}

function addReasoningEffort(out: ModelReasoningEfforts, level: string, wire: string): void {
  if (Object.prototype.hasOwnProperty.call(out, level)) return;
  out[level] = wire;
}

/**
 * 归一化模型声明的思考强度档位：
 * - 缺省（undefined / null）= 未声明：旧配置默认支持 low / medium / high；
 * - DSH 对象 `{ low: 'low', high: 'max' }`：保留声明顺序、档位名和发送值；
 * - ZCode 数组 `['low', 'high']` 或单个档位字符串：档位名与发送值同名；
 * - `false` 或空对象 / 空数组 = 明确不支持任何档位；
 * - 发送值留空（含 DSH `off:` 空值）= 选中该档位时不发送思考参数。
 * 返回 undefined 表示未声明，与明确清空 `{}` 区分。
 */
export function normalizeModelReasoningEfforts(value: unknown): ModelReasoningEfforts | undefined {
  if (value === undefined || value === null) return undefined;
  if (value === false) return {};
  if (Array.isArray(value)) {
    const out: ModelReasoningEfforts = {};
    for (const item of value) {
      const level = normalizeReasoningEffort(item);
      if (level) addReasoningEffort(out, level, level);
    }
    return out;
  }
  if (typeof value === 'string') {
    const level = normalizeReasoningEffort(value);
    return level ? { [level]: level } : undefined;
  }
  if (typeof value === 'object') {
    const out: ModelReasoningEfforts = {};
    for (const [rawKey, rawValue] of Object.entries(value as Record<string, unknown>)) {
      const level = normalizeReasoningEffort(rawKey);
      if (!level) continue;
      let wire: string;
      if (rawValue === null || rawValue === undefined) {
        wire = '';
      } else if (typeof rawValue === 'string') {
        wire = rawValue.trim();
      } else if (typeof rawValue === 'number' || typeof rawValue === 'boolean') {
        wire = String(rawValue);
      } else {
        continue;
      }
      if (wire.length > MAX_WIRE_VALUE_LENGTH) continue;
      addReasoningEffort(out, level, wire);
    }
    return out;
  }
  return undefined;
}

/** 模型实际支持的档位名（保持声明顺序）；未声明时按所有旧配置兼容全部三档 */
export function supportedModelReasoningEfforts(value: unknown): ReasoningEffortLevel[] {
  const normalized = normalizeModelReasoningEfforts(value);
  if (normalized === undefined) return [...REASONING_EFFORT_LEVELS];
  return Object.keys(normalized);
}

/** 某个档位实际要发送给模型 API 的值；无法解析或不在该模型档位内返回 undefined（空字符串表示不发送） */
export function modelReasoningEffortValue(
  value: unknown,
  level: unknown,
): string | undefined {
  const normalized = normalizeModelReasoningEfforts(value) ?? DEFAULT_MODEL_REASONING_EFFORTS;
  const wanted = normalizeReasoningEffort(level);
  if (!wanted || !Object.prototype.hasOwnProperty.call(normalized, wanted)) return undefined;
  return normalized[wanted];
}

export function cloneModelReasoningEfforts(value: ModelReasoningEfforts | undefined): ModelReasoningEfforts | undefined {
  return value === undefined ? undefined : { ...value };
}

const KNOWN_EFFORT_RANK: Readonly<Record<string, number>> = {
  none: -1,
  off: -1,
  disabled: -1,
  minimal: 0,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
};

function knownEffortRank(level: string): number | undefined {
  const key = level.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(KNOWN_EFFORT_RANK, key) ? KNOWN_EFFORT_RANK[key] : undefined;
}

/**
 * 为指定模型解析选中的档位名：
 * - 模型不支持任何档位 → undefined（不发送该参数，由模型自身默认行为决定）；
 * - 期望档位在支持集内 → 使用期望档位；
 * - 期望档与模型档位都是已知档位名 → 回落到不超过期望档位的最高支持档；都更高时取最低支持档；
 * - 否则取模型声明的第一个档位（按从低到高）。
 */
export function resolveModelReasoningEffort(
  supported: readonly ReasoningEffortLevel[],
  desired: unknown,
): ReasoningEffortLevel | undefined {
  if (!supported.length) return undefined;
  const wanted = normalizeReasoningEffort(desired);
  if (wanted && supported.includes(wanted)) return wanted;
  const target = wanted ? knownEffortRank(wanted) : knownEffortRank(DEFAULT_REASONING_EFFORT);
  if (target !== undefined) {
    const ranked = supported
      .map((level) => ({ level, rank: knownEffortRank(level) }))
      .filter((entry): entry is { level: string; rank: number } => entry.rank !== undefined)
      .sort((a, b) => a.rank - b.rank);
    if (ranked.length) {
      const atOrBelow = ranked.filter((entry) => entry.rank <= target);
      return atOrBelow.length ? atOrBelow[atOrBelow.length - 1].level : ranked[0].level;
    }
  }
  return supported[0];
}

/** 解析模型最终生效的档位名与发送值（整个档位选择/回落逻辑的唯一入口） */
export function resolveModelReasoningEffortChoice(
  efforts: unknown,
  desired: unknown,
): { level: string; value: string } | undefined {
  const normalized = normalizeModelReasoningEfforts(efforts) ?? DEFAULT_MODEL_REASONING_EFFORTS;
  const level = resolveModelReasoningEffort(Object.keys(normalized), desired);
  if (level === undefined) return undefined;
  return { level, value: normalized[level] ?? '' };
}
