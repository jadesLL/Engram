import { reactive } from 'vue';

/**
 * 编辑页面与阅读页面的内容缩放（Ctrl + 滚轮）。
 *
 * 与全局界面缩放（lib/uiZoom.ts，仅在设置页调整、无快捷键）职责分离：
 *  - 全局缩放改变整个软件（侧栏、顶栏、设置页、窗口断点）；
 *  - 本模块只在编辑页与阅读页内响应 Ctrl/⌘ + 滚轮，通过调整共享的
 *    `readingPreferences.fontSize`（基准 16px = 100%，区间 8–48px）等比缩放
 *    文档标题与正文排版：编辑器/阅读视图实时同步、不扭曲 Vditor 选区与浮条坐标、
 *    正文在列宽内自然重排不出现横向滚动条。
 */

/** 基准字号（16px = 100%，与 readingPreview.ts 的 DEFAULT_READING_PREFERENCES.fontSize 一致） */
export const CONTENT_ZOOM_DEFAULT_FONT_SIZE = 16;

/** Ctrl + 滚轮每格步进档位（对应 50%–300%，与阅读字号 8–48px 范围一致） */
export const CONTENT_ZOOM_FONT_STEPS = [
  8, 10, 12, 13, 14, 15, 16, 18, 20, 22, 24, 28, 32, 36, 40, 48,
] as const;
export const CONTENT_ZOOM_MIN = CONTENT_ZOOM_FONT_STEPS[0];
export const CONTENT_ZOOM_MAX = CONTENT_ZOOM_FONT_STEPS[CONTENT_ZOOM_FONT_STEPS.length - 1];

/** 缩放结束后右上角提示保留多久（1.5 秒后自动收起） */
export const CONTENT_ZOOM_HINT_MS = 1500;

/**
 * 累计多少像素 deltaY 走一档。
 * 鼠标滚轮一格约 100px（deltaMode=0）/ 3 行（deltaMode=1）；
 * 触控板双指捏合会连续发小 delta，累计到阈值才走档避免连跳。
 */
export const CONTENT_ZOOM_WHEEL_STEP = 100;

export const contentZoomState = reactive({
  /** 右上角缩放提示是否可见（缩放停止 1.5 秒后自动消失） */
  visible: false,
  /** 当前正文字号（px，16 = 100%） */
  fontSize: CONTENT_ZOOM_DEFAULT_FONT_SIZE,
});

export function clampContentFontSize(value: number): number {
  if (!Number.isFinite(value)) return CONTENT_ZOOM_DEFAULT_FONT_SIZE;
  const rounded = Math.round(value);
  return Math.min(CONTENT_ZOOM_MAX, Math.max(CONTENT_ZOOM_MIN, rounded));
}

export function contentZoomScale(fontSize: number): number {
  return clampContentFontSize(fontSize) / CONTENT_ZOOM_DEFAULT_FONT_SIZE;
}

export function contentZoomPercent(fontSize: number): number {
  return Math.round(contentZoomScale(fontSize) * 100);
}

/** 从当前字号往方向走一档：+1 放大，-1 缩小；端点不越界，非档位值落到相邻档 */
export function stepContentFontSize(current: number, direction: 1 | -1): number {
  const value = clampContentFontSize(current);
  if (direction > 0) {
    return CONTENT_ZOOM_FONT_STEPS.find((step) => step > value) ?? CONTENT_ZOOM_MAX;
  }
  for (let i = CONTENT_ZOOM_FONT_STEPS.length - 1; i >= 0; i -= 1) {
    const step = CONTENT_ZOOM_FONT_STEPS[i];
    if (step < value) return step;
  }
  return CONTENT_ZOOM_MIN;
}

let hideTimer: ReturnType<typeof setTimeout> | null = null;
let activeResetHandler: (() => void) | null = null;

export function showContentZoomHint(fontSize: number) {
  contentZoomState.fontSize = clampContentFontSize(fontSize);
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

/** 重置编辑/阅读正文缩放到 100%（16px），由右上角提示「重置」按钮或编辑/阅读页内 Ctrl+0 调用 */
export function resetContentZoom() {
  if (activeResetHandler) {
    activeResetHandler();
  } else {
    showContentZoomHint(CONTENT_ZOOM_DEFAULT_FONT_SIZE);
  }
}

export interface ContentZoomControllerOptions {
  /** 当前是否处于可缩放的编辑/阅读页面（例如非文件预览、非出错态） */
  isActive: () => boolean;
  /** 读取当前正文字号 */
  getFontSize: () => number;
  /** 写回新字号（持久化由调用方接入 store） */
  setFontSize: (next: number) => void;
}

/**
 * 为编辑/阅读页面安装 Ctrl + 滚轮缩放控制器。
 * 返回 wheel 处理器与清理函数；只作用于绑定容器内部，不影响侧栏/首页/设置页。
 */
export function createContentZoomController(options: ContentZoomControllerOptions) {
  let wheelAccumulator = 0;
  let wheelIdleTimer: ReturnType<typeof setTimeout> | null = null;

  const applyFontSize = (next: number) => {
    const clamped = clampContentFontSize(next);
    options.setFontSize(clamped);
    showContentZoomHint(clamped);
  };

  const reset = () => {
    if (!options.isActive()) return;
    applyFontSize(CONTENT_ZOOM_DEFAULT_FONT_SIZE);
  };

  activeResetHandler = reset;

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
    let current = options.getFontSize();
    let changed = false;
    while (Math.abs(wheelAccumulator) >= CONTENT_ZOOM_WHEEL_STEP && guard < 3) {
      // 滚轮向上（deltaY < 0）= 放大，与浏览器 / 看图组件方向一致
      const sign = wheelAccumulator < 0 ? -1 : 1;
      wheelAccumulator -= sign * CONTENT_ZOOM_WHEEL_STEP;
      current = stepContentFontSize(current, sign < 0 ? 1 : -1);
      changed = true;
      guard += 1;
    }
    if (changed) {
      applyFontSize(current);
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
    if (activeResetHandler === reset) activeResetHandler = null;
    hideContentZoomHint();
  };

  return { onWheel, reset, dispose };
}
