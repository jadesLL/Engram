import { userAuth } from '@kit.UserAuthenticationKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { Prefs } from './Prefs';

const DOMAIN: number = 0x0001;
const TAG: string = 'EngramLock';

/**
 * 应用锁：开启后用系统 PIN / 指纹 / 人脸解锁 Engram。
 * 只做本地门禁，不改知识库与令牌；验证走系统组件，应用不接触生物特征。
 */
export class AppLock {
  private static enabled: boolean = false;
  private static instance: userAuth.UserAuthInstance | null = null;

  static async init(): Promise<void> {
    AppLock.enabled = await Prefs.getBool('appLock', false);
    AppStorage.setOrCreate('appLockEnabled', AppLock.enabled);
    AppStorage.setOrCreate('appLocked', false);
  }

  static isEnabled(): boolean {
    return AppLock.enabled;
  }

  /** 设备是否至少录入了一种系统凭证（PIN/指纹/人脸）。 */
  static async available(): Promise<boolean> {
    const types: userAuth.UserAuthType[] = [
      userAuth.UserAuthType.PIN, userAuth.UserAuthType.FACE, userAuth.UserAuthType.FINGERPRINT
    ];
    for (const type of types) {
      try {
        const state = userAuth.getEnrolledState(type);
        if (state.credentialCount > 0) return true;
      } catch (e) {
        // 该类型不支持时继续试下一种
      }
    }
    return false;
  }

  /** 设置页开启应用锁：先确认设备有可用凭证，再验证一次，避免把自己锁在外面。 */
  static async enable(): Promise<boolean> {
    if (!await AppLock.available()) return false;
    const ok = await AppLock.authenticate('开启应用锁');
    if (ok) {
      AppLock.enabled = true;
      await Prefs.put('appLock', true);
      AppStorage.setOrCreate('appLockEnabled', true);
      AppStorage.setOrCreate('appLocked', false);
    }
    return ok;
  }

  static async disable(): Promise<void> {
    AppLock.enabled = false;
    await Prefs.put('appLock', false);
    AppStorage.setOrCreate('appLockEnabled', false);
    AppStorage.setOrCreate('appLocked', false);
  }

  /** 冷启动/回前台锁定后调用；成功才放行。 */
  static async unlock(): Promise<boolean> {
    if (!AppLock.enabled) {
      AppStorage.setOrCreate('appLocked', false);
      return true;
    }
    const ok = await AppLock.authenticate('解锁 Engram');
    if (ok) AppStorage.setOrCreate('appLocked', false);
    return ok;
  }

  static lock(): void {
    if (AppLock.enabled) AppStorage.setOrCreate('appLocked', true);
  }

  private static authenticate(title: string): Promise<boolean> {
    return new Promise<boolean>((resolve: (value: boolean) => void): void => {
      try {
        const challenge = new Uint8Array(32);
        for (let i = 0; i < challenge.length; i++) challenge[i] = Math.floor(Math.random() * 256);
        const authParam: userAuth.AuthParam = {
          challenge: challenge,
          authType: [userAuth.UserAuthType.PIN, userAuth.UserAuthType.FACE, userAuth.UserAuthType.FINGERPRINT],
          authTrustLevel: userAuth.AuthTrustLevel.ATL2
        };
        const widgetParam: userAuth.WidgetParam = {
          title: title,
          navigationButtonText: '取消'
        };
        const instance = userAuth.getUserAuthInstance(authParam, widgetParam);
        AppLock.instance = instance;
        instance.on('result', {
          onResult: (result: userAuth.UserAuthResult): void => {
            AppLock.instance = null;
            resolve(result.result === userAuth.UserAuthResultCode.SUCCESS);
          }
        });
        instance.start();
      } catch (error) {
        AppLock.instance = null;
        hilog.warn(DOMAIN, TAG, 'authentication unavailable: %{public}s',
          error instanceof Error ? error.message : String(error));
        resolve(false);
      }
    });
  }
}
