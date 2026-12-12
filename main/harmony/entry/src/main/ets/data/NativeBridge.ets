import { common } from '@kit.AbilityKit';
import { picker, fileIo as fs } from '@kit.CoreFileKit';
import { promptAction } from '@kit.ArkUI';
import { util } from '@kit.ArkTS';
import { Prefs } from './Prefs';

/**
 * 暴露给网页的原生桥。
 *
 * - `EngramPageExport` 与安卓同名同签名：web 的导出模块不用改就能把长图交给
 *   系统「另存为」面板；PDF 在鸿蒙没有可用打印/生成 API，明确提示改导出长图。
 * - `__engramNative`：壳级动作（切回原生界面）。
 */

function toast(message: string): void {
  try {
    promptAction.showToast({ message: message });
  } catch (e) {
    // 提示失败不影响主流程
  }
}

export class PageExportBridge {
  private context: common.UIAbilityContext;

  constructor(context: common.UIAbilityContext) {
    this.context = context;
  }

  /** Web 端同步调用，期望立即拿到是否已受理；真正的选择器异步弹出。 */
  saveImage(dataUrl: string, name: string): boolean {
    void this.save(dataUrl, name);
    return true;
  }

  /** HarmonyOS 当前没有可用的 HTML→PDF 打印通道：返回 false，web 会给出错误提示。 */
  printPage(name: string): boolean {
    toast('鸿蒙端暂不支持 PDF 导出，请改用「导出长图」');
    return false;
  }

  private async save(dataUrl: string, name: string): Promise<void> {
    try {
      const comma = dataUrl.indexOf(',');
      const base64 = comma >= 0 ? dataUrl.substring(comma + 1) : dataUrl;
      const bytes = new util.Base64Helper().decodeSync(base64);
      const copy = new Uint8Array(bytes.length);
      copy.set(bytes);
      const pickerInstance = new picker.DocumentViewPicker(this.context);
      const uris = await pickerInstance.save({ newFileNames: [name] });
      if (uris.length === 0) {
        toast('已取消导出');
        return;
      }
      const file = fs.openSync(uris[0], fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC);
      try {
        fs.writeSync(file.fd, copy.buffer as ArrayBuffer);
      } finally {
        fs.closeSync(file);
      }
      toast('长图已保存');
    } catch (e) {
      toast('保存失败：' + (e instanceof Error ? e.message : String(e)));
    }
  }
}

/** 壳级动作：网页设置里「切换到原生界面」的落点 */
export class NativeShellBridge {
  useNativeShell(): boolean {
    AppStorage.setOrCreate('arkWebContent', false);
    void Prefs.put('arkWebContent', false);
    toast('已切换回原生界面');
    return true;
  }

  env(): string {
    return 'harmony';
  }
}
