/**
 * 内置 Agent 聊天抽屉的滚动判定。
 *
 * 组件只负责把 DOM 上的三个数（scrollTop / scrollHeight / clientHeight）摘出来传进来，
 * 「算不算贴底」「要不要显示回到底部按钮」都在这里做纯函数，便于单测、也不让组件里散落魔法数字。
 *
 * 口径（2026-12-31 调整）：
 * - 只允许一点点亚像素/小数舍入容差（BOTTOM_EPSILON_PX），不再留 64px 的「仍算贴底」盲区。
 *   旧的 64px 盲区和「离底 96px 才出按钮」在流式高频增量下会让用户小幅上滑（触控板、平滑滚轮、
 *   手指慢拖）还没越过阈值就被下一次自动跟随拽回底部，而且看不到回底按钮。
 * - 只要真正离开底部（距离 > BOTTOM_EPSILON_PX），立即停止自动跟随并显示「回到底部」箭头；
 *   回到最底部（距离 <= BOTTOM_EPSILON_PX）才恢复自动跟随并收起按钮。
 * - 可滚动区间不足容差时内容本来就能一屏看完：恒算贴底，不显示按钮。
 */

export interface ScrollMetrics {
  /** 已滚过的距离（px）；触控板 / iOS 回弹时会短暂大于最大值 */
  scrollTop: number;
  /** 内容总高度（px） */
  scrollHeight: number;
  /** 可视区高度（px） */
  clientHeight: number;
}

/** 贴底容差（px）：只吸收亚像素/四舍五入误差，不代表「往上翻一点还算贴底」 */
export const BOTTOM_EPSILON_PX = 2;

/**
 * 离底还有多远（px）：max(0, scrollHeight - scrollTop - clientHeight)。
 * 越过底部（回弹 / 越界）算出的负数归零；NaN、Infinity 这类异常值也按 0 处理，
 * 调用方不需要再兜底。
 */
export function distanceToBottom(m: ScrollMetrics): number {
  const distance = m.scrollHeight - m.scrollTop - m.clientHeight;
  return Number.isFinite(distance) ? Math.max(0, distance) : 0;
}

/** 是否贴底：只有贴着底部（含容差内）才继续自动跟随最新消息 */
export function isStuckToBottom(m: ScrollMetrics): boolean {
  const scrollRange = m.scrollHeight - m.clientHeight;
  if (!Number.isFinite(scrollRange) || scrollRange <= BOTTOM_EPSILON_PX) return true;
  return distanceToBottom(m) <= BOTTOM_EPSILON_PX;
}

/**
 * 是否显示「回到底部」按钮：内容确实可滚动，且当前不在最底部。
 * 只要离开底部就出现，不需要再往上滚出几十上百像素才肯出来。
 */
export function shouldShowJumpToBottom(m: ScrollMetrics): boolean {
  const scrollRange = m.scrollHeight - m.clientHeight;
  if (!Number.isFinite(scrollRange) || scrollRange <= BOTTOM_EPSILON_PX) return false;
  return !isStuckToBottom(m);
}
