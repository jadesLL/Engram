import { AppIcon } from '../components/AppIcon';
import { AppButton, LoadingRow, UI } from '../components/Ui';
import { FS, S, T } from '../theme/Tokens';
import { ConnectView } from '../views/ConnectView';
import { WebAppView } from '../views/WebAppView';
import { AppLock } from '../data/AppLock';
import { ShareIntake } from '../data/ShareIntake';

@Component
export struct AppRoot {
  @StorageLink('bootReady') @Watch('onShareReady') bootReady: boolean = false;
  @StorageProp('bootError') bootError: string = '';
  @StorageProp('configured') configured: boolean = false;
  @StorageLink('pendingShareTick') @Watch('onShareReady') pendingShareTick: number = 0;
  @StorageProp('dark') dark: boolean = false;
  @StorageProp('toast') toast: string = '';
  @StorageLink('appLocked') @Watch('onLocked') appLocked: boolean = false;
  @State lockBusy: boolean = false;
  @State lockError: string = '';
  private shareBusy: boolean = false;

  aboutToAppear(): void {
    if (this.appLocked) this.requestUnlock();
    void this.consumePendingShares();
  }

  onShareReady(): void {
    void this.consumePendingShares();
  }

  /**
   * 兜底消费直接发往 EntryAbility 的系统分享 Want：
   * 必须等到 bootReady 且未锁屏再落袋，避免冷启动 LocalStore 尚未初始化时报错丢内容；
   * 落袋后用 UI.toast 自动消失提示，并通知 ArkWeb 跳到收集箱刷新列表。
   */
  private async consumePendingShares(): Promise<void> {
    if (!this.bootReady || this.appLocked || this.shareBusy) return;
    if (!ShareIntake.hasPendingWants()) return;
    this.shareBusy = true;
    try {
      while (ShareIntake.hasPendingWants()) {
        const wants = ShareIntake.takePendingWants();
        let anySaved = false;
        let lastSummary = '';
        for (const want of wants) {
          try {
            const res = await ShareIntake.ingestWant(want);
            if (res.okCount > 0) anySaved = true;
            if (res.summary !== '') lastSummary = res.summary;
          } catch (e) {
            lastSummary = '分享内容保存失败：' + (e instanceof Error ? e.message : String(e));
          }
        }
        if (lastSummary !== '') UI.toast(lastSummary);
        if (anySaved) {
          AppStorage.setOrCreate('pendingInboxRefresh', Date.now());
        }
      }
    } finally {
      this.shareBusy = false;
    }
  }

  onLocked(): void {
    if (this.appLocked) {
      this.requestUnlock();
    } else {
      void this.consumePendingShares();
    }
  }

  private requestUnlock(): void {
    if (this.lockBusy) return;
    this.lockBusy = true;
    this.lockError = '';
    AppLock.unlock().then((ok: boolean): void => {
      this.lockBusy = false;
      if (!ok) this.lockError = '未通过系统验证，Engram 仍处于锁定状态。';
    }).catch((): void => {
      this.lockBusy = false;
      this.lockError = '系统验证不可用，请稍后重试。';
    });
  }

  build() {
    Stack({ alignContent: Alignment.Bottom }) {
      Column() {
        if (!this.bootReady) {
          this.splash()
        } else if (this.bootError !== '') {
          this.errorView()
        } else if (this.appLocked) {
          this.lockView()
        } else if (!this.configured) {
          ConnectView()
        } else {
          // 固定使用整页网页应用：与安卓同一份构建，底部导航/知识库/Agent/设置都由网页自己管。
          // 旧版原生界面与界面回退开关已经删除，升级保留的旧偏好不会影响启动。
          WebAppView({ path: '/' })
        }
      }
      .width('100%')
      .height('100%')
      .backgroundColor(T.canvas(this.dark))

      if (this.toast !== '' && !this.appLocked) {
        Text(this.toast)
          .fontSize(FS.small)
          .fontColor(this.dark ? '#141413' : '#FFFDF8')
          .backgroundColor(this.dark ? '#E9E5DA' : '#1F1E1B')
          .borderRadius(10)
          .padding({ left: 14, right: 14, top: 9, bottom: 9 })
          .margin({ bottom: 84 })
          .maxLines(3)
      }
    }
    .width('100%')
    .height('100%')
  }

  @Builder
  lockView(): void {
    Column({ space: 14 }) {
      AppIcon({ name: 'lock', iconSize: 42, color: T.ink(this.dark), weight: 1.5 })
      Text('Engram 已锁定')
        .fontSize(22)
        .fontWeight(650)
        .fontColor(T.ink(this.dark))
      Text('用系统的 PIN、指纹或人脸解锁。应用不会读取生物特征，只接收系统验证结果。')
        .fontSize(FS.small)
        .fontColor(T.ink3(this.dark))
        .textAlign(TextAlign.Center)
        .lineHeight(20)
        .padding({ left: S.xl, right: S.xl })
      if (this.lockError !== '') {
        Text(this.lockError)
          .fontSize(FS.caption)
          .fontColor(T.danger(this.dark))
          .textAlign(TextAlign.Center)
          .padding({ left: S.xl, right: S.xl })
      }
      AppButton({
        label: this.lockBusy ? '等待系统验证…' : '解锁',
        kind: 'primary',
        disabled: this.lockBusy,
        onTap: (): void => { this.requestUnlock(); }
      })
    }
    .width('100%')
    .height('100%')
    .justifyContent(FlexAlign.Center)
  }

  @Builder
  splash(): void {
    Column({ space: 14 }) {
      AppIcon({ name: 'agent', iconSize: 46, color: T.clay(this.dark), weight: 1.5 })
      Text('Engram')
        .fontSize(22)
        .fontWeight(650)
        .fontColor(T.ink(this.dark))
        .letterSpacing(0.3)
      Text('正在打开本地知识库…')
        .fontSize(FS.small)
        .fontColor(T.ink3(this.dark))
      LoadingRow({ text: '' })
    }
    .width('100%')
    .height('100%')
    .justifyContent(FlexAlign.Center)
  }

  @Builder
  errorView(): void {
    Column({ space: 12 }) {
      AppIcon({ name: 'warning', iconSize: 36, color: T.danger(this.dark) })
      Text('本地知识库初始化失败')
        .fontSize(FS.title)
        .fontWeight(600)
        .fontColor(T.ink(this.dark))
      Text(this.bootError)
        .fontSize(FS.small)
        .fontColor(T.ink3(this.dark))
        .textAlign(TextAlign.Center)
        .padding({ left: S.xl, right: S.xl })
    }
    .width('100%')
    .height('100%')
    .justifyContent(FlexAlign.Center)
  }
}
