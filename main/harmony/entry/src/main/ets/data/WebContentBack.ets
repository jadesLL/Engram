import { webview } from '@kit.ArkWeb';

/**
 * ArkWeb 内容层的返回桥：系统返回键先交给页面历史，
 * 页面退无可退时再交回原生导航栈（Nav）。
 *
 * 只允许一个 Web 内容宿主注册；宿主销毁时注销，避免把返回键吃掉。
 */
export class WebContentBack {
  private static handler: (() => boolean) | null = null;
  private static controller: webview.WebviewController | null = null;

  static attach(controller: webview.WebviewController): void {
    WebContentBack.controller = controller;
    WebContentBack.handler = (): boolean => {
      const ctrl = WebContentBack.controller;
      if (ctrl === null) return false;
      try {
        if (ctrl.accessBackward()) {
          ctrl.backward();
          return true;
        }
      } catch (e) {
        // 控制器还没绑定 / 页面未就绪：交回原生
      }
      return false;
    };
  }

  static detach(controller: webview.WebviewController): void {
    if (WebContentBack.controller === controller) {
      WebContentBack.controller = null;
      WebContentBack.handler = null;
    }
  }

  /** true = 已消费（页面内后退），false = 交回原生导航 */
  static goBack(): boolean {
    return WebContentBack.handler === null ? false : WebContentBack.handler();
  }
}
