export type ReasoningEffort = string;

export const DEFAULT_REASONING_EFFORT: ReasoningEffort = 'medium';
export const REASONING_EFFORT_LEVELS: readonly ReasoningEffort[] = ['low', 'medium', 'high'];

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

/** 严格解析档位名：保留用户原始命名（含大小写），去首尾空白并排除危险键；空值返回 undefined */
export function normalizeReasoningEffort(value: unknown): ReasoningEffort | undefined {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || raw.length > MAX_LEVEL_NAME_LENGTH) return undefined;
  if (!/^[\p{L}\p{N}_.-]+$/u.test(raw) || RESERVED_KEYS.has(raw)) return undefined;
  return raw;
}

/** 实际生效的思考强度：未配置或非法值回落到默认「中」，其余保留调用方声明的档位名 */
export function effectiveReasoningEffort(value: unknown): ReasoningEffort {
  return normalizeReasoningEffort(value) ?? DEFAULT_REASONING_EFFORT;
}

/**
 * 档位完整标签：统一「中文档位名（原始档位名）」，避免 low/medium/high 没括号而 xhigh/max 有括号的不一致。
 * 自定义档位名没有单独的英文原值可附时原样显示（如「超强思考」）。
 */
export function reasoningEffortLabel(level: ReasoningEffort): string {
  const original = level.trim();
  switch (level.trim().toLowerCase()) {
    case 'low':
      return `低（${original}）`;
    case 'medium':
      return `中（${original}）`;
    case 'high':
      return `高（${original}）`;
    case 'minimal':
      return `极低（${original}）`;
    case 'xhigh':
      return `超高（${original}）`;
    case 'max':
      return `最高（${original}）`;
    case 'off':
    case 'disabled':
      return `关闭思考（${original}）`;
    case 'none':
      return `不思考（${original}）`;
    default:
      return level;
  }
}

/** 通知/提示里的紧凑短标签：标准三档用「低 / 中 / 高」，下拉与设置项请用带括号的 reasoningEffortLabel */
export function reasoningEffortShortLabel(level: ReasoningEffort): string {
  switch (level.trim().toLowerCase()) {
    case 'low':
      return '低';
    case 'medium':
      return '中';
    case 'high':
      return '高';
    default:
      return reasoningEffortLabel(level);
  }
}

function addReasoningEffort(out: ModelReasoningEfforts, level: string, wire: string): void {
  if (Object.prototype.hasOwnProperty.call(out, level)) return;
  out[level] = wire;
}

/**
 * 归一化模型声明的思考强度：
 * - 缺省（undefined / null）= 未声明：旧配置默认支持全部三档；
 * - DSH 对象 `{ low: 'low', high: 'max' }`：保留档位名、发送值与声明顺序；
 * - ZCode 数组 `['low', 'high']` 或单个档位字符串：档位名与发送值同名；
 * - `false` / 空对象 / 空数组 = 明确不支持任何档位；
 * - 发送值留空 = 选中该档位时不发送思考参数。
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

/** 模型实际支持的档位名（保持声明顺序）；未声明时兼容旧配置，返回全部三档 */
export function supportedModelReasoningEfforts(value: unknown): ReasoningEffort[] {
  const normalized = normalizeModelReasoningEfforts(value);
  if (normalized === undefined) return [...REASONING_EFFORT_LEVELS];
  return Object.keys(normalized);
}

export interface ReasoningEffortDraft {
  level: string;
  value: string;
}

/** 把模型编辑器的「档位名 / 发送值」行转成保存形状：保留顺序，忽略空名与重复档位 */
export function modelReasoningEffortsFromEntries(entries: readonly ReasoningEffortDraft[]): ModelReasoningEfforts {
  const out: ModelReasoningEfforts = {};
  for (const entry of entries) {
    const level = normalizeReasoningEffort(entry.level);
    if (!level) continue;
    const wire = typeof entry.value === 'string' ? entry.value.trim() : '';
    if (wire.length > MAX_WIRE_VALUE_LENGTH) continue;
    addReasoningEffort(out, level, wire);
  }
  return out;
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
 * 为指定模型解析实际选中的档位名：
 * - 模型不支持任何档位 → undefined（不发送该参数）；
 * - 期望档位受支持 → 直接使用；
 * - 期望档与模型档位都是已知档位名 → 回落到不超过期望档位的最高支持档；都更高时取最低支持档；
 * - 否则取模型声明的第一个档位（按从低到高）。
 */
export function resolveModelReasoningEffort(
  supported: readonly ReasoningEffort[],
  desired: unknown,
): ReasoningEffort | undefined {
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
