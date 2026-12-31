import { reactive } from 'vue';

/**
 * 编辑页面与阅读页面的内容等比缩放（Ctrl + 滚轮）。
 *
 * 与全局界面缩放（lib/uiZoom.ts，仅在设置页调整、无快捷键）和阅读字号（A−/A+）各自独立：
 *  - 全局缩放改变整个软件（侧栏、顶栏、设置页、窗口断点）；
 *  - 阅读字号只调文字大小（px）；
 *  - 本模块只在编辑页与阅读页内响应 Ctrl/⌘ + 滚轮，通过 CSS `zoom` 对文档内容区
 *    （标题、正文、图片、公式、代码块、表格、图表）做整体等比缩放（50%–200%），
 *    同时保持侧栏、顶栏、工具栏与目录列为原始 100% 尺寸。
 */

export const CONTENT_ZOOM_STORAGE_KEY = 'engram.contentZoom';

/** Ctrl + 滚轮每格步进档位（50%–200%） */
export const CONTENT_ZOOM_STEPS = [0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2] as const;
export const CONTENT_ZOOM_MIN = CONTENT_ZOOM_STEPS[0];
export const CONTENT_ZOOM_MAX = CONTENT_ZOOM_STEPS[CONTENT_ZOOM_STEPS.length - 1];
export const CONTENT_ZOOM_DEFAULT = 1;

/** 缩放结束后右上角提示保留多久（1.5 秒后自动收起） */
export const CONTENT_ZOOM_HINT_MS = 1500;

/**
 * 累计多少像素 deltaY 走一档。
 * 鼠标滚轮一格约 100px（deltaMode=0）/ 3 行（deltaMode=1）；
 * 触控板双指捏合会连续发小 delta，累计到阈值才走档避免连跳。
 */
export const CONTENT_ZOOM_WHEEL_STEP = 100;

export function clampContentZoom(factor: number): number {
  if (!Number.isFinite(factor)) return CONTENT_ZOOM_DEFAULT;
  const rounded = Math.round(factor * 100) / 100;
  return Math.min(CONTENT_ZOOM_MAX, Math.max(CONTENT_ZOOM_MIN, rounded));
}

export function contentZoomPercent(factor: number): number {
  return Math.round(clampContentZoom(factor) * 100);
}

/** 从当前比例往方向走一档：+1 放大，-1 缩小；端点不越界，非档位值落到相邻档 */
export function stepContentZoom(current: number, direction: 1 | -1): number {
  const value = clampContentZoom(current);
  if (direction > 0) {
    return CONTENT_ZOOM_STEPS.find((step) => step > value + 1e-6) ?? CONTENT_ZOOM_MAX;
  }
  for (let i = CONTENT_ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
    const step = CONTENT_ZOOM_STEPS[i];
    if (step < value - 1e-6) return step;
  }
  return CONTENT_ZOOM_MIN;
}

function readSavedContentZoom(): number {
  try {
    if (typeof localStorage === 'undefined') return CONTENT_ZOOM_DEFAULT;
    const raw = localStorage.getItem(CONTENT_ZOOM_STORAGE_KEY);
    if (!raw) return CONTENT_ZOOM_DEFAULT;
    return clampContentZoom(Number(raw));
  } catch {
    return CONTENT_ZOOM_DEFAULT;
  }
}

function persistContentZoom(factor: number) {
  try {
    if (typeof localStorage === 'undefined') return;
    if (Math.abs(factor - CONTENT_ZOOM_DEFAULT) < 0.001) {
      localStorage.removeItem(CONTENT_ZOOM_STORAGE_KEY);
    } else {
      localStorage.setItem(CONTENT_ZOOM_STORAGE_KEY, String(factor));
    }
  } catch {
    /* 无痕模式或存储受限时忽略持久化 */
  }
}

export const contentZoomState = reactive({
  /** 右上角缩放提示是否可见（缩放停止 1.5 秒后自动消失） */
  visible: false,
  /** 当前内容缩放系数（1 = 100%） */
  factor: readSavedContentZoom(),
});

let hideTimer: ReturnType<typeof setTimeout> | null = null;

export function showContentZoomHint(factor: number) {
  contentZoomState.factor = clampContentZoom(factor);
  contentZoomState.visible = true;
  if (hideTimer) clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    hideTimer = null;
    contentZoomState.visible = false;
  }, CONTENT_ZOOM_HINT_MS);
}

export function hideContentZoomHint() {
  if (hideTimer) clearTimeout(hideTimer);
  hideTimer = null;
  contentZoomState.visible = false;
}

/** 设置编辑/阅读页面内容缩放比例，并持久化到本机 */
export function setContentZoom(factor: number, options: { showHint?: boolean } = {}) {
  const next = clampContentZoom(factor);
  contentZoomState.factor = next;
  persistContentZoom(next);
  if (options.showHint !== false) {
    showContentZoomHint(next);
  }
}

/** 重置编辑/阅读内容缩放到 100%，由右上角提示「重置」按钮或编辑/阅读页内 Ctrl+0 调用 */
export function resetContentZoom() {
  setContentZoom(CONTENT_ZOOM_DEFAULT, { showHint: true });
}

export interface ContentZoomControllerOptions {
  /** 当前是否处于可缩放的编辑/阅读页面（例如非文件预览、非出错态） */
  isActive: () => boolean;
}

/**
 * 为编辑/阅读页面安装 Ctrl + 滚轮缩放控制器。
 * 只作用于绑定容器内部，不影响侧栏/首页/设置页，也不触发全局界面缩放。
 */
export function createContentZoomController(options: ContentZoomControllerOptions) {
  let wheelAccumulator = 0;
  let wheelIdleTimer: ReturnType<typeof setTimeout> | null = null;

  const reset = () => {
    if (!options.isActive()) return;
    resetContentZoom();
  };

  const onWheel = (event: WheelEvent) => {
    if (!options.isActive()) return;
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
    if (!event.deltaY) return;
    const target = event.target as HTMLElement | null;
    // 弹窗 / 浮层对话框内不抢滚轮（如 AI 写作弹窗、移动端底部设置面板）
    if (target?.closest('[role="dialog"]')) return;

    event.preventDefault();
    event.stopPropagation();

    // deltaMode：0=像素、1=行、2=页；统一换算成像素再累计
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 800 : 1;
    const delta = event.deltaY * unit;
    if (Math.sign(delta) !== Math.sign(wheelAccumulator)) wheelAccumulator = 0;
    wheelAccumulator += delta;

    // 一次事件最多走 3 档，避免异常大 delta 一步跳到极值
    let guard = 0;
    let current = contentZoomState.factor;
    let changed = false;
    while (Math.abs(wheelAccumulator) >= CONTENT_ZOOM_WHEEL_STEP && guard < 3) {
      // 滚轮向上（deltaY < 0）= 放大，与浏览器 / 看图组件方向一致
      const sign = wheelAccumulator < 0 ? -1 : 1;
      wheelAccumulator -= sign * CONTENT_ZOOM_WHEEL_STEP;
      current = stepContentZoom(current, sign < 0 ? 1 : -1);
      changed = true;
      guard += 1;
    }
    if (changed) {
      setContentZoom(current, { showHint: true });
    }

    if (wheelIdleTimer) clearTimeout(wheelIdleTimer);
    wheelIdleTimer = setTimeout(() => {
      wheelIdleTimer = null;
      wheelAccumulator = 0;
    }, 250);
  };

  const dispose = () => {
    if (wheelIdleTimer) clearTimeout(wheelIdleTimer);
    wheelIdleTimer = null;
    wheelAccumulator = 0;
    hideContentZoomHint();
  };

  return { onWheel, reset, dispose };
}
