/**
 * 内置 Agent 的 Token 预算常量与输入解析。
 *
 * 控制台输入允许纯数字，也支持 K / M 单位（大小写均可，如 128K、128k、1M、1m、1.5M），
 * 统一换算为整数 token 后再保存；真正的上下限裁剪由运行时设置与模型目录各自负责。
 */
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 1_000_000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 128_000;
export const MAX_TOKEN_LIMIT = 10_000_000;

/** 解析 Token 上限：纯数字或带 K / M 后缀；空值、非法值与非正数返回 undefined */
export function parseTokenLimit(value: unknown): number | undefined {
  let parsed: number;
  if (typeof value === 'number') {
    parsed = value;
  } else if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return undefined;
    const match = /^(\d+(?:\.\d+)?)\s*([km])?$/i.exec(text);
    if (!match) return undefined;
    const unit = (match[2] || '').toLowerCase();
    const factor = unit === 'm' ? 1_000_000 : unit === 'k' ? 1_000 : 1;
    parsed = Number(match[1]) * factor;
  } else {
    return undefined;
  }
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return Math.round(parsed);
}
