import { AbilityConstant, ConfigurationConstant, UIAbility, Want } from '@kit.AbilityKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { window } from '@kit.ArkUI';
import { LocalStore } from '../data/LocalStore';
import { Session } from '../data/Session';
import { Nav } from '../app/Nav';
import { SyncService } from '../data/SyncService';
import { WindowChrome } from '../theme/WindowChrome';

const DOMAIN: number = 0x0001;
const TAG: string = 'Engram';

export default class EntryAbility extends UIAbility {
  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    AppStorage.setOrCreate('bootReady', false);
    AppStorage.setOrCreate('bootError', '');
    AppStorage.setOrCreate('navStack', '[{"route":"home","param":""}]');
    const dark = this.context.config.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
    AppStorage.setOrCreate('systemDark', dark);
    this.boot();
  }

  private async boot(): Promise<void> {
    try {
      await LocalStore.instance.init(this.context);
      await Session.instance.init(this.context);
      AppStorage.setOrCreate('bootReady', true);
      if (Session.instance.isMember()) {
        // 成员端启动即对账；失败只更新顶栏状态，不阻塞进入应用
        void SyncService.syncNow();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : '初始化失败';
      AppStorage.setOrCreate('bootError', message);
      AppStorage.setOrCreate('bootReady', true);
      hilog.error(DOMAIN, TAG, 'boot failed: %{public}s', message);
    }
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    // 手机/平板窗口默认带一条系统装饰标题栏，会和自绘顶栏叠成两条；应用自己管理顶栏。
    try {
      windowStage.getMainWindowSync().setWindowDecorVisible(false);
    } catch (e) {
      hilog.warn(DOMAIN, TAG, 'setWindowDecorVisible failed');
    }
    windowStage.loadContent('pages/Index', (err) => {
      if (err.code) {
        hilog.error(DOMAIN, TAG, 'loadContent failed: %{public}s', JSON.stringify(err));
        return;
      }
      // 系统栏属性要等页面加载完成后再设，过早调用会被窗口忽略。
      try {
        WindowChrome.bind(windowStage.getMainWindowSync());
      } catch (e) {
        hilog.warn(DOMAIN, TAG, 'window chrome setup failed');
      }
    });
  }

  onForeground(): void {
    if (Session.instance.isMember()) {
      void SyncService.syncNow();
    }
  }

  /** 系统返回：先退导航栈，根层交还系统（回桌面/上一个 Ability）。 */
  onBackPressed(): boolean {
    return Nav.handleBack();
  }
}
