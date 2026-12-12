import { window } from '@kit.ArkUI';
import { T } from './Tokens';

/**
 * 系统栏与窗口底色。
 * HarmonyOS 7 默认给状态栏/导航栏白色底，暖纸页面上下会露出一圈白边；
 * 绑定主窗口后把两块系统栏色改成当前主题的画布色，页面看起来是整块铺满的。
 */
export class WindowChrome {
  private static win: window.Window | null = null;

  static bind(win: window.Window): void {
    WindowChrome.win = win;
    WindowChrome.apply(AppStorage.get<boolean>('dark') === true);
  }

  static apply(dark: boolean): void {
    const win = WindowChrome.win;
    if (win === null) return;
    const canvas = T.canvas(dark);
    const ink = T.ink(dark);
    try {
      win.setWindowBackgroundColor(canvas);
    } catch (e) {
      // 某些设备/窗口模式不支持改底色，不影响页面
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
