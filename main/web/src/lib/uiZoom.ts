import { reactive } from 'vue';

/**
 * 软件全局界面缩放（仅在设置页「界面与检索 → 外观」调整，无快捷键）。
 *
 * 为什么缩放走桌面壳而不是 CSS zoom：整页缩放必须同时改变 CSS 视口宽度，
 * 页面的 640/768/1024 断点、window.innerWidth、媒体查询才会跟着一致地切换；
 * 只对某个容器写 CSS `zoom` 时媒体查询仍按物理窗口宽度判断，宽屏会被挤成
 * 「桌面三栏塞进窄容器」——所以真正的缩放由主进程 `webContents.setZoomFactor`
 * 执行（见 desktop/main.js），本模块只负责档位、设置页应用与启动时记忆读回。
 *
 * 本模块不注册任何 wheel / keydown 快捷键；Ctrl + 滚轮缩放由 contentZoom.ts
 * 专门用于编辑页面与阅读页面。
 */

/** 缩放档位：下限 50%，上限 200% */
export const UI_ZOOM_STEPS = [0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2] as const;
export const UI_ZOOM_MIN = UI_ZOOM_STEPS[0];
export const UI_ZOOM_MAX = UI_ZOOM_STEPS[UI_ZOOM_STEPS.length - 1];

export interface UiZoomBridge {
  getUiZoom?: () => Promise<number>;
  setUiZoom?: (factor: number) => Promise<number>;
}

export const uiZoomState = reactive({
  /** 仅桌面壳具备整页缩放桥（webContents.setZoomFactor）；Docker 浏览器 / 移动端不显示设置项 */
  supported: false,
  /** 当前缩放系数（1 = 100%） */
  factor: 1,
});

function zoomBridge(): Required<UiZoomBridge> | null {
  const desktop = (window as any).wikiDesktop as UiZoomBridge | undefined;
  if (!desktop) return null;
  if (typeof desktop.getUiZoom !== 'function' || typeof desktop.setUiZoom !== 'function') return null;
  return desktop as Required<UiZoomBridge>;
}

export function clampUiZoom(factor: number): number {
  if (!Number.isFinite(factor)) return 1;
  // 主进程按两位小数保存；这里同样归一，避免 IPC 往返出现 1.2500000001
  const rounded = Math.round(factor * 100) / 100;
  return Math.min(UI_ZOOM_MAX, Math.max(UI_ZOOM_MIN, rounded));
}

export function zoomPercent(factor: number): number {
  return Math.round(clampUiZoom(factor) * 100);
}

/** 从当前档位往方向走一格：+1 放大，-1 缩小；已在端点则停在端点 */
export function stepUiZoom(current: number, direction: 1 | -1): number {
  const value = clampUiZoom(current);
  if (direction > 0) {
    return UI_ZOOM_STEPS.find((step) => step > value + 1e-6) ?? UI_ZOOM_MAX;
  }
  for (let i = UI_ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
    const step = UI_ZOOM_STEPS[i];
    if (step < value - 1e-6) return step;
  }
  return UI_ZOOM_MIN;
}

let applySeq = 0;

/**
 * 桌面标题栏反缩放：Windows 原生窗口按钮不随页面缩放，融合标题栏与内容留白
 * 要按 1/z 抵消（见 main.css 的 html.desktop-frame.ui-zoomed），否则 150% 时
 * 标题栏变 54 物理像素、按钮还是 36，错位一眼可见。100% 时移除，不留痕迹。
 */
function syncZoomCssVars(factor: number) {
  const root = document.documentElement;
  if (Math.abs(factor - 1) < 0.001) {
    root.classList.remove('ui-zoomed');
    root.style.removeProperty('--ui-zoom-inverse');
    return;
  }
  root.classList.add('ui-zoomed');
  root.style.setProperty('--ui-zoom-inverse', String(Math.round((1 / factor) * 10000) / 10000));
}

/** 应用全局软件缩放（由设置页调用）：主进程负责持久化 + webContents 缩放 */
export function setUiZoom(factor: number) {
  const bridge = zoomBridge();
  const next = clampUiZoom(factor);
  // 先乐观更新，连点按钮时下一档从新值继续走，不依赖 IPC 往返时序
  uiZoomState.factor = next;
  syncZoomCssVars(next);
  if (!bridge) return;
  const seq = ++applySeq;
  bridge
    .setUiZoom(next)
    .then((applied) => {
      // 只认最后一次请求的返回值；前面的响应晚到不能把百分比改回去
      if (seq === applySeq && Number.isFinite(applied)) {
        uiZoomState.factor = clampUiZoom(applied);
        syncZoomCssVars(uiZoomState.factor);
      }
    })
    .catch(() => {
      /* 主进程异常时保留乐观值，用户可在设置页重试 */
    });
}

/** 重置全局软件缩放到 100%（仅设置页按钮调用，无快捷键） */
export function resetUiZoom() {
  setUiZoom(1);
}

/**
 * 初始化全局缩放状态：检测桌面桥并读回记忆系数，同步桌面标题栏反缩放变量。
 * 不注册任何全局键盘或滚轮快捷键。
 */
export function installUiZoom(): () => void {
  const bridge = zoomBridge();
  if (!bridge) return () => {};
  uiZoomState.supported = true;
  // 记忆值由主进程在窗口创建时应用；这里读回来同步给设置页展示与标题栏反缩放变量
  bridge
    .getUiZoom()
    .then((saved) => {
      if (Number.isFinite(saved)) {
        uiZoomState.factor = clampUiZoom(saved);
        syncZoomCssVars(uiZoomState.factor);
      }
    })
    .catch(() => {});

  return () => {};
}
