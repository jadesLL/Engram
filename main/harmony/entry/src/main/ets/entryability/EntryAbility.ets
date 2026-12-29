import { AbilityConstant, bundleManager, ConfigurationConstant, UIAbility, Want } from '@kit.AbilityKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { window } from '@kit.ArkUI';
import { webview } from '@kit.ArkWeb';
import { LocalStore } from '../data/LocalStore';
import { Session } from '../data/Session';
import { Nav } from '../app/Nav';
import { SyncService } from '../data/SyncService';
import { WindowChrome } from '../theme/WindowChrome';
import { Notify } from '../data/Notify';
import { AppLock } from '../data/AppLock';
import { handleIncomingWant } from '../data/AppLinks';

const DOMAIN: number = 0x0001;
const TAG: string = 'Engram';

export default class EntryAbility extends UIAbility {
  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    AppStorage.setOrCreate('bootReady', false);
    AppStorage.setOrCreate('bootError', '');
    AppStorage.setOrCreate('navStack', '[{"route":"home","param":""}]');
    AppStorage.setOrCreate('appForeground', true);
    AppStorage.setOrCreate('pendingJoin', '');
    AppStorage.setOrCreate('pendingInboxRefresh', 0);
    AppStorage.setOrCreate('pendingShareTick', 0);
    const dark = this.context.config.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
    AppStorage.setOrCreate('systemDark', dark);
    // 仅调试包打开 ArkWeb 远程调试（CDP），正式包不暴露调试端口
    try {
      const info = bundleManager.getBundleInfoForSelfSync(
        bundleManager.BundleFlag.GET_BUNDLE_INFO_DEFAULT |
        bundleManager.BundleFlag.GET_BUNDLE_INFO_WITH_APPLICATION);
      const debugBuild = info.appInfo !== undefined && info.appInfo.debug;
      if (debugBuild) {
        webview.WebviewController.setWebDebuggingAccess(true);
        hilog.info(DOMAIN, TAG, 'ArkWeb CDP enabled (debug build)');
      } else {
        hilog.info(DOMAIN, TAG, 'ArkWeb CDP skipped (release build)');
      }
    } catch (e) {
      hilog.warn(DOMAIN, TAG, 'setWebDebuggingAccess failed: %{public}s',
        e instanceof Error ? e.message : String(e));
    }
    Notify.init(this.context);
    handleIncomingWant(want);
    this.boot();
  }

  /** 应用已在运行时点通知、扫码/邀请链接或系统分享进来，走增量处理而不是重开进程。 */
  onNewWant(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    handleIncomingWant(want);
    AppStorage.setOrCreate('pendingVersion', Date.now());
    if (want.parameters !== undefined && want.parameters['engramOpenInbox'] === '1' &&
      LocalStore.instance.isReady()) {
      // ShareExtensionAbility 写完本地文件后点「打开收集箱」：做一次轻量增量扫描并触发同步
      void LocalStore.instance.scanAll().then((): void => {
        AppStorage.setOrCreate('dataVersion', Date.now());
        if (Session.instance.isMember()) {
          void SyncService.syncNow(undefined, true).catch((err: Error): void => {
            hilog.warn(DOMAIN, TAG, 'share-open sync failed: %{public}s', err.message);
          });
        }
      }).catch((err: Error): void => {
        hilog.warn(DOMAIN, TAG, 'share-open scan failed: %{public}s', err.message);
      });
    }
    void Notify.clear();
  }

  private async boot(): Promise<void> {
    try {
      const startedAt = Date.now();
      await LocalStore.instance.init(this.context);
      await Session.instance.init(this.context);
      await AppLock.init();
      if (AppLock.isEnabled() && Session.instance.configured) {
        // 冷启动先上锁；凭证不可用时锁屏上仍有系统验证入口和关闭说明。
        AppStorage.setOrCreate('appLocked', true);
      }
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
    SyncService.onForeground();
    void Notify.clear();
    if (AppLock.isEnabled() && Session.instance.configured) {
      const last = AppStorage.get<number>('lastBackgroundAt');
      if (last !== undefined && Date.now() - last > 60000) {
        // 后台超过 1 分钟回前台重新验证，避免切走一下就被锁。
        AppLock.lock();
      }
    }
    if (Session.instance.isMember()) {
      // 回前台只做节流的增量对账；全量快照留给手动「立即同步」。
      void SyncService.syncNow(undefined, true);
    }
  }

  onBackground(): void {
    AppStorage.setOrCreate('lastBackgroundAt', Date.now());
    // 退后台：先置为后台并给仍有工作的同步开 10 分钟宽限（dataTransfer 长时任务保活），
    // 已有的在途请求与待推队列继续收尾；窗口结束、完成或回前台立即收掉。
    void SyncService.onBackground(this.context).catch((error: Error): void => {
      hilog.warn(DOMAIN, TAG, 'background sync failed: %{public}s', error.message);
    });
  }

  /** 系统返回：先退导航栈，根层交还系统（回桌面/上一个 Ability）。 */
  onBackPressed(): boolean {
    return Nav.handleBack();
  }
}
