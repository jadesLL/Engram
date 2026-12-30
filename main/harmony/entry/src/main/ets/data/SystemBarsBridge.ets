import { display, window } from '@kit.ArkUI';
import { webview } from '@kit.ArkWeb';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { WindowChrome } from '../theme/WindowChrome';

interface CutoutRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface SystemInsetsPayload {
  top: number;
  right: number;
  bottom: number;
  left: number;
  imeBottom: number;
  dark: boolean;
}

/**
 * 鸿蒙 ArkWeb 的系统栏/挖孔安全区桥（与 Android SystemBars.java 同一套网页契约）。
 *
 * 背景：鸿蒙壳把窗口设为全屏（setWindowLayoutFullScreen(true)），而 ArkWeb 里
 * `env(safe-area-inset-*)` 实测恒为 0（即使 viewport-fit=cover），且折叠屏/平板上
 * 状态栏不一定能被隐藏、折叠/展开/旋转后挖孔与手势条位置还会变化。没有原生桥时，
 * 左轨 Logo 与侧栏标题栏会从 y=0 开始画，直接压进状态栏或前摄挖孔，表现为「左侧边栏上边不完整」。
 *
 * 契约（网页侧 main/web/src/lib/systemInsets.ts 已实现同步读取 + 推送接收 + 无桥归零降级）：
 *   window.EngramSystemBars.insets(cssViewportWidth?)  同步读当前安全区（CSS px JSON）
 *   window.__engramSystemBars(json)                    折叠/旋转/避让区变化时原生主动推送
 *   window.EngramSystemBars.setDark(dark)              网页主题切换时同步系统栏图标明暗
 *
 * 换算说明：AvoidArea 与 getCutoutInfo 返回物理 px；按窗口物理宽度 / 网页 innerWidth
 * 折算为 ArkWeb CSS px（鸿蒙 ArkWeb 的 dpr 由系统显示缩放决定，实测 Mate X8 内屏为 1.5，
 * 与 px2vp 的运行时 densityPixels 一致；优先用网页传入的 innerWidth 自适应缩放/多窗口）。
 */
export class SystemBarsBridge {
  private win: window.Window | null = null;
  private controller: webview.WebviewController | null = null;
  private cutoutRects: CutoutRect[] = [];
  private lastCssWidth: number = 0;
  private dark: boolean = false;
  private pushTimer: number = -1;

  private onAvoidAreaChange = (_options: window.AvoidAreaOptions): void => {
    void this.refreshCutoutRects(true);
    this.schedulePush();
  };

  private onWindowSizeChange = (_size: Size): void => {
    void this.refreshCutoutRects(true);
    this.schedulePush();
  };

  attach(controller: webview.WebviewController, win: window.Window | null): void {
    this.detach();
    this.controller = controller;
    this.win = win;
    this.dark = AppStorage.get<boolean>('dark') === true;
    if (win !== null) {
      try {
        win.on('avoidAreaChange', this.onAvoidAreaChange);
      } catch (e) {
        // 个别窗口模式不支持订阅时，网页 resize/orientationchange 仍会兜底重读 insets()
      }
      try {
        win.on('windowSizeChange', this.onWindowSizeChange);
      } catch (e) {
        // 同上
      }
    }
    void this.refreshCutoutRects(true);
    this.push();
  }

  detach(): void {
    this.clearTimer();
    const win = this.win;
    if (win !== null) {
      try {
        win.off('avoidAreaChange', this.onAvoidAreaChange);
      } catch (e) {
        // 窗口已销毁时忽略
      }
      try {
        win.off('windowSizeChange', this.onWindowSizeChange);
      } catch (e) {
        // 窗口已销毁时忽略
      }
    }
    this.win = null;
    this.controller = null;
  }

  /** 网页同步调用（可选传入 window.innerWidth 用于精确换算 CSS px）。 */
  insets(cssViewportWidth: number): string {
    if (cssViewportWidth > 0) {
      this.lastCssWidth = cssViewportWidth;
    }
    return JSON.stringify(this.computeInsets());
  }

  /** 网页报告应用主题：只改系统栏图标明暗并回推安全区，不清零挖孔让位。 */
  setDark(dark: boolean): void {
    this.dark = dark;
    WindowChrome.apply(dark);
    this.push();
  }

  push(): void {
    const controller = this.controller;
    if (controller === null) return;
    const json = JSON.stringify(this.computeInsets());
    try {
      controller.runJavaScript('window.__engramSystemBars && window.__engramSystemBars(' + json + ');')
        .catch((): void => {
          // 页面未就绪时忽略：网页启动会同步调 insets() 读取一次
        });
    } catch (e) {
      // 控制器已释放时忽略
    }
  }

  private schedulePush(): void {
    this.clearTimer();
    this.pushTimer = setTimeout((): void => {
      this.pushTimer = -1;
      this.push();
    }, 50);
  }

  private clearTimer(): void {
    if (this.pushTimer >= 0) {
      clearTimeout(this.pushTimer);
      this.pushTimer = -1;
    }
  }

  private async refreshCutoutRects(pushAfter: boolean): Promise<void> {
    try {
      const info = await display.getDefaultDisplaySync().getCutoutInfo();
      const next: CutoutRect[] = [];
      for (const r of info.boundingRects) {
        next.push({ left: r.left, top: r.top, width: r.width, height: r.height });
      }
      this.cutoutRects = next;
    } catch (e) {
      // 拿不到挖孔信息时保留原缓存，不清零
    }
    if (pushAfter) {
      this.push();
    }
  }

  /** 物理 px 安全区 = systemBars ∪ navigationIndicator ∪ cutout ∪ getCutoutInfo 缓存，再换算成 CSS px。 */
  private computeInsets(): SystemInsetsPayload {
    const win = this.win;
    if (win === null) {
      return { top: 0, right: 0, bottom: 0, left: 0, imeBottom: 0, dark: this.dark };
    }
    try {
      const winRect = win.getWindowProperties().windowRect;
      if (winRect.width <= 0 || winRect.height <= 0) {
        return { top: 0, right: 0, bottom: 0, left: 0, imeBottom: 0, dark: this.dark };
      }
      let density = 1;
      try {
        const d = display.getDefaultDisplaySync().densityPixels;
        if (d > 0) density = d;
      } catch (e) {
        // 用 1 兜底
      }
      // pxPerCss：一个 CSS px 对应多少物理 px
      const pxPerCss = this.lastCssWidth > 0
        ? Math.max(0.5, winRect.width / this.lastCssWidth)
        : Math.max(0.5, density);
      const toCss = (px: number): number => Math.max(0, Math.round(px / pxPerCss));

      let topPx = 0;
      let rightPx = 0;
      let bottomPx = 0;
      let leftPx = 0;

      // 状态栏/系统导航栏：折叠屏即使 setWindowSystemBarEnable([]) 也可能保留状态栏与 topRect
      const sys = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_SYSTEM);
      if (sys.topRect.height > 0) topPx = Math.max(topPx, sys.topRect.top + sys.topRect.height);
      if (sys.bottomRect.height > 0) bottomPx = Math.max(bottomPx, sys.bottomRect.height);
      if (sys.leftRect.width > 0) leftPx = Math.max(leftPx, sys.leftRect.width);
      if (sys.rightRect.width > 0) rightPx = Math.max(rightPx, sys.rightRect.width);

      // 系统上报的挖孔避让区
      const cut = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_CUTOUT);
      if (cut.topRect.height > 0) topPx = Math.max(topPx, cut.topRect.top + cut.topRect.height);
      if (cut.leftRect.width > 0) leftPx = Math.max(leftPx, cut.leftRect.width);
      if (cut.rightRect.width > 0) rightPx = Math.max(rightPx, cut.rightRect.width);
      if (cut.bottomRect.height > 0) bottomPx = Math.max(bottomPx, cut.bottomRect.height);

      // 底部手势导航条
      const navInd = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR);
      if (navInd.bottomRect.height > 0) bottomPx = Math.max(bottomPx, navInd.bottomRect.height);

      // display.getCutoutInfo 的具体挖孔矩形（部分机型 AvoidArea 为空、这里有值）：
      // 靠近上边缘的孔把顶部让位抬到孔底（保证侧栏/左轨顶边是一条完整直线，不被孔咬掉一角）；
      // 横屏左右侧边的孔只横向让位，不额外抬高整条顶部。
      for (const r of this.cutoutRects) {
        if (r.width <= 0 || r.height <= 0) continue;
        const relLeft = r.left - winRect.left;
        const relTop = r.top - winRect.top;
        if (relTop < winRect.height * 0.2 && relTop + r.height > 0) {
          topPx = Math.max(topPx, relTop + r.height);
        }
        if (relLeft >= 0 && relLeft < winRect.width * 0.15) {
          leftPx = Math.max(leftPx, relLeft + r.width);
        }
        if (relLeft + r.width > winRect.width * 0.85 && relLeft < winRect.width) {
          rightPx = Math.max(rightPx, winRect.width - relLeft);
        }
      }

      // 软键盘不并入 bottom：网页 viewport 已带 interactive-widget=resizes-content，
      // 键盘弹起时布局视口本身会收缩，再把键盘高度当 bottom inset 会把底栏顶到屏幕中间。
      return {
        top: toCss(topPx),
        right: toCss(rightPx),
        bottom: toCss(bottomPx),
        left: toCss(leftPx),
        imeBottom: 0,
        dark: this.dark
      };
    } catch (e) {
      hilog.warn(0x0001, 'Engram', 'SystemBarsBridge computeInsets failed: %{public}s',
        e instanceof Error ? e.message : String(e));
      return { top: 0, right: 0, bottom: 0, left: 0, imeBottom: 0, dark: this.dark };
    }
  }
}
