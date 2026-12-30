/**
 * 安全区桥载荷的纯函数解析与合并（不依赖 Vue / DOM，便于直接跑运行态单测）。
 *
 * 契约（Android SystemBars.java 与 HarmonyOS SystemBarsBridge.ets 共用）：
 *  - `EngramSystemBars.insets()` 必须严格 0 参数调用：Android WebView 的 JS 桥对参数个数敏感，
 *    多传实参（曾传过 window.innerWidth）会抛 `Method not found`，把已生效的安全区回退成 0，
 *    导致侧栏/满窗目录钻进状态栏与底部任务栏（安卓平板目录显示不全的根因）。
 *  - 推送 `window.__engramSystemBars(value)` 可能只带变化字段：未给出的字段必须保留上次值，
 *    显式 0 照常生效（例如系统栏隐藏、键盘收起 imeBottom 归 0）。
 *  - 空对象 `{}`、坏 JSON、空串都不是有效的安全区载荷：返回 null / 保留基准值，绝不把 top/bottom 清零。
 */

export interface SystemInsetsLike {
  top: number;
  right: number;
  bottom: number;
  left: number;
  imeBottom: number;
  dark?: boolean;
}

export const ZERO_INSETS_PAYLOAD: SystemInsetsLike = { top: 0, right: 0, bottom: 0, left: 0, imeBottom: 0 };

export interface InsetsBridgeLike {
  insets?: () => string;
}

function toRecord(input: unknown): Record<string, unknown> | null {
  if (input === null || input === undefined) return null;
  if (typeof input === 'string') {
    const text = input.trim();
    if (!text) return null;
    try {
      const parsed: unknown = JSON.parse(text);
      return toRecord(parsed);
    } catch {
      return null;
    }
  }
  return typeof input === 'object' ? (input as Record<string, unknown>) : null;
}

function sanitizeInsetValue(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : undefined;
}

/** 部分载荷合并到基准值：只有明确给出且为有限数字的字段才覆盖，未给出的字段保持原值。 */
export function mergeSystemInsets<T extends SystemInsetsLike>(base: T, input: unknown): T {
  const obj = toRecord(input);
  if (!obj) return { ...base };
  const next: T = { ...base };
  for (const key of ['top', 'right', 'bottom', 'left', 'imeBottom'] as const) {
    const value = sanitizeInsetValue(obj[key]);
    if (value !== undefined) next[key] = value as T[typeof key];
  }
  return next;
}

/** 解析原生 insets() 返回的 JSON 字符串（或推送对象）。至少包含一个有效安全区字段才认作有效载荷。 */
export function parseNativeInsetsJson(raw: unknown): SystemInsetsLike | null {
  const obj = toRecord(raw);
  if (!obj) return null;
  const hasKnownKey = ['top', 'right', 'bottom', 'left', 'imeBottom']
    .some((key) => sanitizeInsetValue(obj[key]) !== undefined);
  if (!hasKnownKey) return null;
  return mergeSystemInsets(ZERO_INSETS_PAYLOAD, obj);
}

/**
 * 从原生桥同步读取当前安全区。
 *  - 没有桥（桌面/Docker 网页端）：返回全 0，保持桌面零留白；
 *  - 有桥但调用抛错 / 返回坏 JSON / 空对象：返回 fallback（通常是上次已生效的安全区），绝不误清零。
 */
export function readBridgeInsets<T extends SystemInsetsLike>(
  bridge: InsetsBridgeLike | null | undefined,
  fallback: T,
): T {
  if (!bridge || typeof bridge.insets !== 'function') return { ...(ZERO_INSETS_PAYLOAD as T) };
  try {
    // 严格 0 参数：Android WebView 桥多传实参直接抛 Method not found
    const parsed = parseNativeInsetsJson(bridge.insets());
    return parsed ? ({ ...fallback, ...parsed } as T) : { ...fallback };
  } catch {
    return { ...fallback };
  }
}
