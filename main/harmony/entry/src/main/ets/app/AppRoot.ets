import { AppIcon } from '../components/AppIcon';
import { AppButton, LoadingRow } from '../components/Ui';
import { FS, S, T } from '../theme/Tokens';
import { ConnectView } from '../views/ConnectView';
import { ShellView } from '../views/ShellView';
import { WebAppView } from '../views/WebAppView';
import { AppLock } from '../data/AppLock';
import { LocalStore } from '../data/LocalStore';
import { SharedPayload } from '../data/AppLinks';

@Component
export struct AppRoot {
  @StorageProp('bootReady') bootReady: boolean = false;
  @StorageProp('bootError') bootError: string = '';
  @StorageProp('configured') configured: boolean = false;
  @StorageLink('arkWebContent') arkWebContent: boolean = true;
  @StorageProp('pendingShare') @Watch('onShare') pendingShare: string = '';
  @StorageProp('dark') dark: boolean = false;
  @StorageProp('toast') toast: string = '';
  @StorageProp('appLocked') @Watch('onLocked') appLocked: boolean = false;
  @State lockBusy: boolean = false;
  @State lockError: string = '';

  aboutToAppear(): void {
    if (this.appLocked) this.requestUnlock();
    if (this.arkWebContent) void this.consumeShareWeb();
  }

  onShare(): void {
    if (this.arkWebContent) void this.consumeShareWeb();
  }

  /** 整页网页模式下没有原生收集箱页消费系统分享：直接落进本机收集箱 */
  private async consumeShareWeb(): Promise<void> {
    const raw = this.pendingShare;
    if (raw === '') return;
    AppStorage.setOrCreate('pendingShare', '');
    try {
      const payload = JSON.parse(raw) as SharedPayload;
      const title = (payload.title === '' ? '分享内容' : payload.title)
        .replace(/[\/:*?"<>|]/g, '-').substring(0, 40);
      const content = payload.url === '' ? payload.text : payload.text + '\n\n' + payload.url;
      if (content.trim() === '') return;
      await LocalStore.instance.saveInboxText(title, content);
      AppStorage.setOrCreate('toast', '已保存到收集箱');
    } catch (e) {
      AppStorage.setOrCreate('toast', '分享内容保存失败');
    }
  }

  onLocked(): void {
    if (this.appLocked) this.requestUnlock();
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
        } else if (this.arkWebContent) {
          // 整页网页应用：与安卓同一份构建，底部导航/知识库/Agent/设置都由网页自己管
          WebAppView({ path: '/' })
        } else {
          ShellView()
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
