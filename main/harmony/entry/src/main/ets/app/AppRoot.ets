import { AppIcon } from '../components/AppIcon';
import { LoadingRow } from '../components/Ui';
import { FS, S, T } from '../theme/Tokens';
import { ConnectView } from '../views/ConnectView';
import { ShellView } from '../views/ShellView';

@Component
export struct AppRoot {
  @StorageProp('bootReady') bootReady: boolean = false;
  @StorageProp('bootError') bootError: string = '';
  @StorageProp('configured') configured: boolean = false;
  @StorageProp('dark') dark: boolean = false;
  @StorageProp('toast') toast: string = '';

  build() {
    Stack({ alignContent: Alignment.Bottom }) {
      Column() {
        if (!this.bootReady) {
          this.splash()
        } else if (this.bootError !== '') {
          this.errorView()
        } else if (!this.configured) {
          ConnectView()
        } else {
          ShellView()
        }
      }
      .width('100%')
      .height('100%')
      .backgroundColor(T.canvas(this.dark))

      if (this.toast !== '') {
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
