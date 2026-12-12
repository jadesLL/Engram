import { image } from '@kit.ImageKit';
import { AppIcon } from '../components/AppIcon';
import { LoadingRow } from '../components/Ui';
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
            this.placeholder('PDF 预览', '当前设备没有系统 PDF 预览服务；可先在中枢或桌面端查看，后续按真机能力接入。')
          } else if (this.preview.kind === 'office') {
            this.placeholder('Office 预览', 'Office 文档可在中枢或桌面端查看，鸿蒙端暂不内嵌 Office 渲染器。')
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

  private nameOf(path: string): string {
    return path.substring(path.lastIndexOf('/') + 1);
  }
}
