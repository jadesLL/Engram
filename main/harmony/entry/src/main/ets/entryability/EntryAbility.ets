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
      const startedAt = Date.now();
      await LocalStore.instance.init(this.context);
      await Session.instance.init(this.context);
      const hasContent = await LocalStore.instance.hasIndexedContent();
      let scanned: Promise<void> = Promise.resolve();
      if (!hasContent) {
        // 首次启动没有索引可展示，先扫完再进应用；之后启动只做后台增量扫描。
        await LocalStore.instance.scanAll();
      } else {
        scanned = LocalStore.instance.scanAll()
          .then((): void => {
            AppStorage.setOrCreate('dataVersion', Date.now());
          })
          .catch((error: Error): void => {
            hilog.warn(DOMAIN, TAG, 'background scan failed: %{public}s', error.message);
          });
      }
      AppStorage.setOrCreate('bootReady', true);
      hilog.info(DOMAIN, TAG, 'boot ready in %{public}dms', Date.now() - startedAt);
      if (Session.instance.isMember()) {
        // 扫描与同步串行执行，避免两套磁盘/数据库读写同时抢资源。
        void scanned.then((): void => {
          void SyncService.syncNow(undefined, true).catch((error: Error): void => {
            hilog.warn(DOMAIN, TAG, 'foreground sync failed: %{public}s', error.message);
          });
        });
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
      // 回前台只做节流的增量对账；全量快照留给手动「立即同步」。
      void SyncService.syncNow(undefined, true);
    }
  }

  /** 系统返回：先退导航栈，根层交还系统（回桌面/上一个 Ability）。 */
  onBackPressed(): boolean {
    return Nav.handleBack();
  }
}
