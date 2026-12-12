import { window } from '@kit.ArkUI';
import { T } from './Tokens';

/**
 * 系统栏与窗口底色。
 * HarmonyOS 7 默认给状态栏/导航栏白色底，暖纸页面上下会露出一圈白边；
 * 绑定主窗口后把窗口设为全屏并隐藏两块系统栏，让页面真正铺到屏幕上下边缘。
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
      // 真正把上下两端让给页面：内容铺到屏幕边缘，而不是只把系统栏涂成同色。
      win.setWindowLayoutFullScreen(true).catch((): void => {});
      win.setWindowSystemBarEnable([]).catch((): void => {});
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
