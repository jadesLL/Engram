import { common } from '@kit.AbilityKit';
import { promptAction } from '@kit.ArkUI';
import { webview } from '@kit.ArkWeb';
import { scanBarcode, scanCore } from '@kit.ScanKit';

/**
 * 网页「扫码绑定中枢」的原生扫码桥。
 *
 * ArkWeb 跑在自定义 scheme `engram://app/` 下，不是安全上下文，`navigator.mediaDevices`
 * 不存在——网页自己的摄像头扫码必然提示「浏览器只允许 https / localhost」。
 * 这里把扫码交给系统 ScanKit（与原生连接页同一套），扫完把原文回传给网页：
 *   window.__engramScanResult(raw)  /  window.__engramScanCancel()
 */
export class ScanBridge {
  private context: common.UIAbilityContext;
  private controller: webview.WebviewController | null = null;
  private busy: boolean = false;

  constructor(context: common.UIAbilityContext) {
    this.context = context;
  }

  attach(controller: webview.WebviewController): void {
    this.controller = controller;
  }

  /** 网页同步调用：立即返回已受理，系统扫码面板异步打开。 */
  start(): boolean {
    if (this.busy) return true;
    this.busy = true;
    void this.run();
    return true;
  }

  private async run(): Promise<void> {
    try {
      const result = await scanBarcode.startScanForResult(this.context, {
        scanTypes: [scanCore.ScanType.QR_CODE]
      });
      this.deliver('window.__engramScanResult && window.__engramScanResult(' +
        JSON.stringify(result.originalValue === undefined ? '' : result.originalValue) + ');');
    } catch (e) {
      const message = e instanceof Error ? e.message : '';
      if (message.toLowerCase().indexOf('cancel') < 0 && message !== '') {
        promptAction.showToast({ message: '扫码失败：' + message });
      }
      // 取消和失败都收回网页浮层；失败原因已用系统 toast 提示
      this.deliver('window.__engramScanCancel && window.__engramScanCancel();');
    } finally {
      this.busy = false;
    }
  }

  private deliver(script: string): void {
    if (this.controller === null) return;
    try {
      this.controller.runJavaScript(script).catch((): void => {
        // 网页已经切走时忽略
      });
    } catch (e) {
      // 控制器未就绪：系统扫码结果只能丢弃，用户可再点一次
    }
  }
}
