import { display, window } from '@kit.ArkUI';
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
    WindowChrome.publishDisplayCutout();
  }

  /** display.getCutoutInfo 比 AvoidArea 更直接，HarmonyOS 7 的右侧前摄在这里有 boundingRects。 */
  private static async publishDisplayCutout(): Promise<void> {
    try {
      const info = await display.getDefaultDisplaySync().getCutoutInfo();
      const width = display.getDefaultDisplaySync().width;
      let left = 0;
      let right = 0;
      for (const rect of info.boundingRects) {
        if (rect.width <= 0 || rect.height <= 0) continue;
        const center = rect.left + rect.width / 2;
        if (center > width * 0.6) {
          right = Math.max(right, px2vp(width - rect.left));
        } else if (center < width * 0.4) {
          left = Math.max(left, px2vp(rect.left + rect.width));
        }
      }
      if (left > 0 || right > 0) {
        AppStorage.setOrCreate('cutoutLeft', left);
        AppStorage.setOrCreate('cutoutRight', right);
      }
    } catch (e) {
      // 没有挖孔信息时保留 AvoidArea 的结果
    }
  }

  static apply(dark: boolean): void {
    const win = WindowChrome.win;
    if (win === null) return;
    WindowChrome.publishCutout(win);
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

  /** 把摄像头挖孔的安全区发布给壳层，避免顶栏按钮被挖孔盖住。 */
  private static publishCutout(win: window.Window): void {
    try {
      const area = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_CUTOUT);
      if (!area.visible) {
        AppStorage.setOrCreate('cutoutLeft', 0);
        AppStorage.setOrCreate('cutoutRight', 0);
        return;
      }
      let left = px2vp(area.leftRect.width);
      let right = px2vp(area.rightRect.width);
      // 顶部挖孔（Mate X 系列常见右侧前摄）通常落在 topRect 里，
      // rightRect 是 0；按挖孔中心在屏幕的左右位置换成顶栏左/右让位。
      const top = area.topRect;
      if (top.width > 0 && top.height > 0) {
        const winWidth = win.getWindowProperties().windowRect.width;
        const center = top.left + top.width / 2;
        if (center > winWidth * 0.6) {
          right = Math.max(right, px2vp(winWidth - top.left));
        } else if (center < winWidth * 0.4) {
          left = Math.max(left, px2vp(top.left + top.width));
        }
      }
      AppStorage.setOrCreate('cutoutLeft', left);
      AppStorage.setOrCreate('cutoutRight', right);
    } catch (e) {
      AppStorage.setOrCreate('cutoutLeft', 0);
      AppStorage.setOrCreate('cutoutRight', 0);
    }
  }
}
