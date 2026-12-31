/**
 * Agent 控制台 Token 预算输入的共享解析 / 回显工具。
 *
 * 用户可输入纯数字或带 K / M 单位（大小写均可，如 128K、128k、1M、1m、1.5M），
 * 保存时换算为整数 token；回显时把 1,000,000 / 128,000 这类常见值格式化成 1M / 128K。
 */
export const MAX_TOKEN_LIMIT = 10_000_000;
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 1_000_000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 128_000;

/** 解析 Token 上限：纯数字或带 K / M 后缀；空值、非法值与非正数返回 null */
export function parseTokenLimit(value: unknown): number | null {
  let parsed: number;
  if (typeof value === 'number') {
    parsed = value;
  } else if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return null;
    const match = /^(\d+(?:\.\d+)?)\s*([km])?$/i.exec(text);
    if (!match) return null;
    const unit = (match[2] || '').toLowerCase();
    const factor = unit === 'm' ? 1_000_000 : unit === 'k' ? 1_000 : 1;
    parsed = Number(match[1]) * factor;
  } else {
    return null;
  }
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.round(parsed);
}

/** 把整数 token 数回显为紧凑写法（1M / 128K / 原始数字），无法识别时返回空串 */
export function formatTokenLimit(value: unknown): string {
  const tokens = typeof value === 'number' ? value : (parseTokenLimit(value) ?? Number.NaN);
  if (!Number.isFinite(tokens) || tokens <= 0) return '';
  const rounded = Math.round(tokens);
  if (rounded >= 1_000_000 && rounded % 100_000 === 0) {
    const millions = rounded / 1_000_000;
    return `${Number.isInteger(millions) ? millions : Number(millions.toFixed(1))}M`;
  }
  if (rounded % 1_000 === 0) return `${rounded / 1_000}K`;
  return String(rounded);
}

/**
 * 校验 Token 输入，返回空串表示合法；否则返回可直接展示给用户的中文原因。
 * allowZeroAsEmpty：模型级字段允许 0 表示「使用默认 / 留空」。
 */
export function tokenLimitError(
  value: unknown,
  options: { min?: number; max?: number; allowZeroAsEmpty?: boolean } = {},
): string {
  const raw = typeof value === 'number'
    ? String(value)
    : (typeof value === 'string' ? value.trim() : '');
  if (!raw) return '';
  if (options.allowZeroAsEmpty && raw === '0') return '';
  const parsed = parseTokenLimit(raw);
  if (parsed == null) return '格式无效：请输入数字，或带 K / M 单位的数值（如 128K、1M）';
  const min = options.min ?? 1;
  const max = Math.min(options.max ?? MAX_TOKEN_LIMIT, MAX_TOKEN_LIMIT);
  if (parsed < min || parsed > max) return `超出范围：需在 ${min} 到 ${max} 之间`;
  return '';
}
