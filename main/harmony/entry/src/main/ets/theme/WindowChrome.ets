import { window } from '@kit.ArkUI';
import { T } from './Tokens';

/**
 * 系统栏与窗口底色。
 * 窗口全屏但保留系统状态栏（背景色与页面画布一致、图标明暗跟随应用主题），
 * 由 data/SystemBarsBridge 把系统栏/手势条/挖孔安全区经 EngramSystemBars 桥交给 ArkWeb 留白
 * （ArkWeb 里 env(safe-area-inset-*) 实测恒为 0；强行隐藏状态栏在折叠屏/平板上不可靠且行为不一致）。
 */
export class WindowChrome {
  private static win: window.Window | null = null;

  static bind(win: window.Window): void {
    WindowChrome.win = win;
    WindowChrome.apply(AppStorage.get<boolean>('dark') === true);
  }

  static getWindow(): window.Window | null {
    return WindowChrome.win;
  }

  static apply(dark: boolean): void {
    const win = WindowChrome.win;
    if (win === null) return;
    // 注意：切主题只改窗口底色和系统栏图标明暗，不动安全区——安全区由 SystemBarsBridge 统一计算推送。
    const canvas = T.canvas(dark);
    const ink = T.ink(dark);
    try {
      win.setWindowBackgroundColor(canvas);
      win.setWindowLayoutFullScreen(true).catch((): void => {});
      // 保留状态栏可见（底色与页面一致、图标随主题变色），不再调用 setWindowSystemBarEnable([])：
      // 折叠屏/平板常忽略隐藏状态栏，保留可见 + --inset-top 让位在所有设备形态上表现一致。
      win.setWindowSystemBarEnable(['status']).catch((): void => {});
    } catch (e) {
      // 自由窗口等不支持改系统栏时忽略，网页仍按 --inset-* 留白
    }
    const props: window.SystemBarProperties = {
      statusBarColor: canvas,
      navigationBarColor: canvas,
      statusBarContentColor: ink,
      navigationBarContentColor: ink
    };
    win.setWindowSystemBarProperties(props).catch((): void => {
      // 系统栏颜色失败时保留系统默认
    });
  }
}
