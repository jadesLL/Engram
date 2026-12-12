import { common, Want, wantConstant } from '@kit.AbilityKit';
import { fileIo as fs, fileUri } from '@kit.CoreFileKit';
import { image } from '@kit.ImageKit';
import { AppIcon } from '../components/AppIcon';
import { AppButton, LoadingRow, UI } from '../components/Ui';
import { MarkdownView } from '../components/MarkdownView';
import { Repo } from '../data/Repo';
import { FilePreviewPayload } from '../data/HubClient';
import { Session } from '../data/Session';
import { FS, S, T } from '../theme/Tokens';

@Component
export struct FileReaderView {
  @Prop path: string = '';
  @StorageProp('dark') dark: boolean = false;
  @State preview: FilePreviewPayload | null = null;
  @State loading: boolean = true;
  @State error: string = '';
  @State imageUri: string = '';
  @State pixelMap: image.PixelMap | null = null;

  aboutToAppear(): void {
    void this.load();
  }

  aboutToDisappear(): void {
    if (this.pixelMap !== null) {
      this.pixelMap.release();
      this.pixelMap = null;
    }
  }

  async load(): Promise<void> {
    this.loading = true;
    this.error = '';
    try {
      this.preview = await Repo.filePreview(this.path);
      if (this.preview.kind === 'image') {
        if (Session.instance.isLocal()) {
          this.imageUri = Repo.localImageUri(this.path);
        } else {
          // 中枢图片要带登录态取原件，再交给 ImageKit 解码。
          const data = await Repo.session.hub.binary(
            '/api/files/raw?path=' + encodeURIComponent(this.path));
          const source = image.createImageSource(data);
          this.pixelMap = await source.createPixelMap();
          source.release();
        }
      }
    } catch (e) {
      this.error = e instanceof Error ? e.message : '文件加载失败';
    } finally {
      this.loading = false;
    }
  }

  build() {
    Scroll() {
      Column({ space: 14 }) {
        if (this.loading) {
          LoadingRow({ text: '正在打开文件…' })
        } else if (this.error !== '' || this.preview === null) {
          Text(this.error === '' ? '文件不存在' : this.error)
            .fontSize(FS.body).fontColor(T.danger(this.dark)).padding(30)
        } else {
          Row({ space: 8 }) {
            AppIcon({ name: 'file', iconSize: 18, color: T.fileColor(this.preview.ext, this.dark), weight: 1.7 })
            Text(this.nameOf(this.path))
              .fontSize(FS.body)
              .fontWeight(600)
              .fontColor(T.ink(this.dark))
              .layoutWeight(1)
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
          }
          .width('100%')
          Text(this.path)
            .fontSize(FS.caption)
            .fontColor(T.ink3(this.dark))
            .width('100%')

          Divider().color(T.rule(this.dark)).strokeWidth(1)

          if (this.preview.kind === 'markdown') {
            MarkdownView({ content: this.preview.text ?? '' })
          } else if (this.preview.kind === 'text') {
            Text(this.preview.text ?? '')
              .fontSize(13)
              .fontColor(T.ink(this.dark))
              .fontFamily('monospace')
              .lineHeight(21)
              .width('100%')
          } else if (this.preview.kind === 'image') {
            if (this.imageUri !== '') {
              Image(this.imageUri)
                .width('100%')
                .constraintSize({ maxHeight: 460 })
                .objectFit(ImageFit.Contain)
                .borderRadius(10)
                .backgroundColor(T.track(this.dark))
            } else if (this.pixelMap !== null) {
              Image(this.pixelMap)
                .width('100%')
                .constraintSize({ maxHeight: 460 })
                .objectFit(ImageFit.Contain)
                .borderRadius(10)
                .backgroundColor(T.track(this.dark))
            } else {
              this.placeholder('图片预览', '正在从中枢读取图片…')
            }
          } else if (this.preview.kind === 'pdf') {
            this.placeholder('PDF 预览', '当前设备没有内嵌 PDF 预览服务；可交给系统 PDF 阅读器打开。')
            AppButton({
              label: '用系统应用打开',
              icon: 'external',
              kind: 'secondary',
              onTap: (): void => { void this.openExternally(); }
            })
          } else if (this.preview.kind === 'office') {
            this.placeholder('Office 预览', '鸿蒙端不内嵌 Office 渲染器；可下载后交给系统里已安装的 Office/WPS 打开。')
            AppButton({
              label: '用系统应用打开',
              icon: 'external',
              kind: 'secondary',
              onTap: (): void => { void this.openExternally(); }
            })
          } else {
            this.placeholder('暂不支持预览', '该类型文件可以在中枢下载后，用系统应用打开。')
          }
        }
        Column().height(30)
      }
      .width('100%')
      .constraintSize({ maxWidth: 800 })
      .padding({ left: S.xl, right: S.xl, top: S.xl })
    }
    .width('100%')
    .height('100%')
    .scrollBar(BarState.Off)
  }

  @Builder
  placeholder(title: string, detail: string): void {
    Column({ space: 8 }) {
      AppIcon({ name: 'file', iconSize: 28, color: T.ink3(this.dark), weight: 1.5 })
      Text(title).fontSize(FS.bodyLg).fontWeight(600).fontColor(T.ink(this.dark))
      Text(detail)
        .fontSize(FS.small).fontColor(T.ink3(this.dark)).textAlign(TextAlign.Center).lineHeight(20)
    }
    .width('100%')
    .padding({ top: 36, bottom: 36, left: 20, right: 20 })
  }

  /**
   * PDF / Office 交给系统里已安装的阅读器：先把中枢原件落到缓存目录，再用 fileUri 授权打开。
   * 没有可处理该类型的应用时 startAbility 会失败，这里只提示，不假装预览成功。
   */
  private async openExternally(): Promise<void> {
    if (this.preview === null) return;
    const context = getContext(this) as common.UIAbilityContext;
    try {
      let localPath = '';
      if (Session.instance.isLocal()) {
        localPath = Repo.local.filePath(this.path);
      } else {
        const data = await Repo.session.hub.binary(
          '/api/files/raw?path=' + encodeURIComponent(this.path));
        const name = this.nameOf(this.path).replace(/[\\/:*?"<>|]/g, '-');
        localPath = context.cacheDir + '/' + name;
        const file = fs.openSync(localPath, fs.OpenMode.WRITE_ONLY | fs.OpenMode.CREATE | fs.OpenMode.TRUNC);
        try {
          fs.writeSync(file.fd, data);
        } finally {
          fs.closeSync(file);
        }
      }
      const ext = this.path.substring(this.path.lastIndexOf('.') + 1).toLowerCase();
      const want: Want = {
        action: 'ohos.want.action.viewData',
        uri: fileUri.getUriFromPath(localPath),
        type: this.mimeOf(ext),
        flags: wantConstant.Flags.FLAG_AUTH_READ_URI_PERMISSION
      };
      await context.startAbility(want);
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '系统里没有能打开该文件的应用');
    }
  }

  private mimeOf(ext: string): string {
    if (ext === 'pdf') return 'application/pdf';
    if (ext === 'doc') return 'application/msword';
    if (ext === 'docx') return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    if (ext === 'xls') return 'application/vnd.ms-excel';
    if (ext === 'xlsx') return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    if (ext === 'ppt') return 'application/vnd.ms-powerpoint';
    if (ext === 'pptx') return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    return 'application/octet-stream';
  }

  private nameOf(path: string): string {
    return path.substring(path.lastIndexOf('/') + 1);
  }
}
