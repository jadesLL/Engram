import {
  ConfigurationConstant,
  ShareExtensionAbility,
  UIExtensionContentSession,
  Want
} from '@kit.AbilityKit';
import { hilog } from '@kit.PerformanceAnalysisKit';

const DOMAIN: number = 0x0001;
const TAG: string = 'EngramShareExt';

/** 把 ShareExtensionAbility 的 Want 与 Session 绑定到会话 ID，安全传递给 SharePage。 */
export interface ShareSessionBinding {
  want: Want;
  session: UIExtensionContentSession;
  dark: boolean;
}

export class ShareExtensionStore {
  private static bindings: Map<string, ShareSessionBinding> = new Map<string, ShareSessionBinding>();
  private static seq: number = 0;

  static put(want: Want, session: UIExtensionContentSession, dark: boolean): string {
    ShareExtensionStore.seq += 1;
    const id = 'share-' + Date.now().toString() + '-' + ShareExtensionStore.seq.toString();
    ShareExtensionStore.bindings.set(id, { want: want, session: session, dark: dark });
    return id;
  }

  static get(id: string): ShareSessionBinding | null {
    const found = ShareExtensionStore.bindings.get(id);
    return found === undefined ? null : found;
  }

  static remove(id: string): void {
    ShareExtensionStore.bindings.delete(id);
  }
}

/**
 * 鸿蒙 Share Kit 标准分享接收入口：
 * 在微信、浏览器、抖音、B 站、小红书、相册、文件管理等应用的系统分享面板里展示「保存到 Engram 收集箱」，
 * 弹出轻量化暖纸收件页，无需切走原应用即可完成链接抓取与图片/文件落袋。
 */
export default class EngramShareExtensionAbility extends ShareExtensionAbility {
  private activeSessionIds: Map<UIExtensionContentSession, string> = new Map<UIExtensionContentSession, string>();

  onSessionCreate(want: Want, session: UIExtensionContentSession): void {
    const dark = this.context.config.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
    const sessionId = ShareExtensionStore.put(want, session, dark);
    this.activeSessionIds.set(session, sessionId);
    const props: Record<string, Object> = {
      'shareSessionId': sessionId
    };
    const storage = new LocalStorage(props);
    try {
      session.loadContent('pages/SharePage', storage);
      hilog.info(DOMAIN, TAG, 'SharePage loaded for session %{public}s', sessionId);
    } catch (e) {
      hilog.error(DOMAIN, TAG, 'SharePage loadContent failed: %{public}s',
        e instanceof Error ? e.message : String(e));
    }
  }

  onSessionDestroy(session: UIExtensionContentSession): void {
    const id = this.activeSessionIds.get(session);
    if (id !== undefined) {
      ShareExtensionStore.remove(id);
      this.activeSessionIds.delete(session);
    }
  }
}
