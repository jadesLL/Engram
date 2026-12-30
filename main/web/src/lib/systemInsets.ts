/**
 * 系统栏安全区（Android 与 HarmonyOS 原生壳；桌面/Docker 网页端取 0）。
 *
 * 背景：移动 WebView / ArkWeb 里 `env(safe-area-inset-*)` 不可靠（Android 实测恒为 0，
 * 鸿蒙 ArkWeb 在窗口全屏 + viewport-fit=cover 下同样实测恒为 0），原生侧必须桥接真实避让区：
 *
 *   window.EngramSystemBars.insets()   同步读一次当前值（严格 0 参数，两端桥签名一致；多传实参会抛 Method not found）
 *   window.__engramSystemBars({...})   原生在旋转/折叠/窗口尺寸/系统栏变化时回调（按给出的字段合并，缺字段保留原值）
 *   window.EngramSystemBars.setDark(bool) 网页把应用主题报给原生，决定系统栏图标明暗
 *
 * 这里把值写进 CSS 变量 `--inset-top/right/bottom/left`（单位 CSS px，原生已换算过），
 * 样式层统一用 `--safe-top/right/bottom/left`（= max(env(...), var(--inset-*))）留白。
 */
import { ref } from 'vue';
import {
  mergeSystemInsets,
  readBridgeInsets,
  type SystemInsetsLike,
} from './systemInsetsMerge';

export interface SystemInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
  /** 软键盘顶起的高度（原生 ime inset），> 0 时给 <html> 加 kb-open */
  imeBottom: number;
  /** 网页上一次报告的主题：原生据此决定系统栏图标明暗 */
  dark?: boolean;
}

export const ZERO_INSETS: SystemInsets = { top: 0, right: 0, bottom: 0, left: 0, imeBottom: 0 };

/** 最近一次生效的安全区（组件里需要按数值算布局时用，例如阅读器可视高度）。 */
export const systemInsets = ref<SystemInsets>({ ...ZERO_INSETS });

interface NativeBridge {
  insets?: () => string;
  setDark?: (dark: boolean) => void;
}

function nativeBridge(): NativeBridge | null {
  if (typeof window === 'undefined') return null;
  const value = (window as unknown as { EngramSystemBars?: NativeBridge }).EngramSystemBars;
  return value && typeof value === 'object' ? value : null;
}

/**
 * 是否存在原生移动壳的系统栏桥（Android / HarmonyOS 原生壳）。
 * 这是显式的原生桥能力判断，不看 UA 或平台字符串：供折叠屏侧栏宽度升级和触屏热区兜底使用。
 */
export function hasNativeSystemBars(): boolean {
  return nativeBridge() !== null;
}

function normalize(input: Partial<SystemInsets> | null | undefined): SystemInsets {
  const px = (value: unknown) => (Number.isFinite(Number(value)) ? Math.max(0, Math.round(Number(value))) : 0);
  return {
    top: px(input?.top),
    right: px(input?.right),
    bottom: px(input?.bottom),
    left: px(input?.left),
    imeBottom: px(input?.imeBottom),
  };
}

/**
 * 同步读原生当前值：
 *  - 无原生桥（桌面/网页/Docker）：返回全 0；
 *  - 有桥但读取失败 / 返回无效 JSON：保留上次已生效的安全区（绝不因一次读取失败把状态栏/底栏让位清零）。
 */
export function readNativeInsets(): SystemInsets {
  const bridge = nativeBridge();
  const current: SystemInsetsLike = systemInsets.value;
  const next = readBridgeInsets(bridge, current);
  return normalize(next);
}

/** 把安全区写进 CSS 变量（样式层只认 --inset-*，见 styles/main.css 的 --safe-*）。 */
export function applySystemInsets(input: Partial<SystemInsets> | null | undefined): SystemInsets {
  const next = normalize(input);
  const root = document.documentElement;
  root.style.setProperty('--inset-top', `${next.top}px`);
  root.style.setProperty('--inset-right', `${next.right}px`);
  root.style.setProperty('--inset-bottom', `${next.bottom}px`);
  root.style.setProperty('--inset-left', `${next.left}px`);
  // 原生移动壳桥标记：部分 ArkWeb 不命中 (pointer: coarse)，供少量触控热区样式做显式桥能力兜底
  root.classList.toggle('native-system-bars', hasNativeSystemBars());
  // 软键盘弹起：底部固定元素（底部导航/状态胶囊/抽屉底栏）据此降级，别压住光标行
  root.classList.toggle('kb-open', next.imeBottom > 0);
  systemInsets.value = next;
  return next;
}

/** 把应用主题（浅色/深色）报给原生：系统栏图标明暗跟着页面走，并记下来供下次冷启动。 */
export function reportThemeToNative(dark: boolean): void {
  try {
    nativeBridge()?.setDark?.(dark);
  } catch {
    /* 没有原生桥：忽略 */
  }
}

let installed = false;
let pendingFrame = 0;
let queuedInsets: unknown;
let queuedFromNative = false;

function applyQueued(): void {
  if (queuedFromNative) {
    applySystemInsets(readNativeInsets());
  } else {
    // 推送载荷按字段合并到上次安全区：缺 top/bottom 的局部载荷不会把上下让位误清零
    applySystemInsets(mergeSystemInsets(systemInsets.value, queuedInsets));
  }
}

function scheduleSystemInsets(input?: unknown, fromNative = false): void {
  if (fromNative) {
    queuedFromNative = true;
    queuedInsets = undefined;
  } else {
    queuedFromNative = false;
    queuedInsets = input;
  }
  if (typeof requestAnimationFrame !== 'function') {
    applyQueued();
    return;
  }
  if (pendingFrame) return;
  pendingFrame = requestAnimationFrame(() => {
    pendingFrame = 0;
    const useNative = queuedFromNative;
    const payload = queuedInsets;
    queuedFromNative = false;
    queuedInsets = undefined;
    if (useNative) {
      applySystemInsets(readNativeInsets());
    } else {
      applySystemInsets(mergeSystemInsets(systemInsets.value, payload));
    }
  });
}

/** 应用启动时调用一次（main.ts）。桌面/网页端保持现状，不产生额外行为。 */
export function installSystemInsets(): void {
  if (installed) return;
  installed = true;
  (window as unknown as { __engramSystemBars?: (value: unknown) => void }).__engramSystemBars = (value) => {
    scheduleSystemInsets(value, false);
  };
  applySystemInsets(readNativeInsets());
  // 兜底：宿主没推变化时（老 WebView / 厂商 ROM），旋转或分屏后自己再读一次原生值
  const refresh = () => scheduleSystemInsets(undefined, true);
  window.addEventListener('resize', refresh, { passive: true });
  window.addEventListener('orientationchange', refresh, { passive: true });
}
