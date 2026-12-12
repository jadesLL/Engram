import { picker, fileIo as fs } from '@kit.CoreFileKit';
import { image } from '@kit.ImageKit';
import { AppIcon } from '../components/AppIcon';
import { AppButton, Chip, LoadingRow, UI } from '../components/Ui';
import { MarkdownView } from '../components/MarkdownView';
import { SheetOverlay } from '../components/SheetOverlay';
import { Nav } from '../app/Nav';
import { Repo } from '../data/Repo';
import { Prefs } from '../data/Prefs';
import { RelatedPageItem } from '../data/HubClient';
import { Session } from '../data/Session';
import { PageAsset, PageDetail } from '../data/Models';
import { FS, R, S, T } from '../theme/Tokens';

interface ReaderSection {
  title: string;
  level: number;
  text: string;
  index: number;
}

interface AssetItem {
  asset: PageAsset;
  uri: string;
  pixelMap: image.PixelMap | null;
  failed: boolean;
}

@Component
export struct ReaderView {
  @Prop pageId: string = '';
  @StorageProp('dark') dark: boolean = false;
  @State detail: PageDetail | null = null;
  @State loading: boolean = true;
  @State error: string = '';
  @State related: RelatedPageItem[] = [];
  @State showOutline: boolean = false;
  @State showStyle: boolean = false;
  @State showAssets: boolean = false;
  @State assetCount: number = 0;
  @State assetsLoading: boolean = false;
  @State assetError: string = '';
  @State assets: AssetItem[] = [];
  @State readScale: number = 1;
  @State readWidth: number = 760;
  private scroller: Scroller = new Scroller();

  aboutToAppear(): void {
    void this.load();
  }

  aboutToDisappear(): void {
    for (const item of this.assets) {
      if (item.pixelMap !== null) item.pixelMap.release();
    }
    this.assets = [];
  }

  async load(): Promise<void> {
    this.loading = true;
    this.error = '';
    try {
      this.detail = await Repo.page(this.pageId);
      this.readScale = await Prefs.getNumber('readScale', 1);
      this.readWidth = await Prefs.getNumber('readWidth', 760);
      if (this.readScale < 0.8 || this.readScale > 1.6) this.readScale = 1;
      if (!Session.instance.isLocal()) {
        try {
          const payload = await Repo.session.hub.related(this.pageId);
          this.related = payload.neighbors === undefined ? [] : payload.neighbors;
        } catch (e) {
          this.related = [];
        }
      }
      try {
        const payload = await Repo.pageAssets(this.pageId);
        this.assetCount = payload.assets.length;
      } catch (e) {
        this.assetCount = 0;
      }
    } catch (e) {
      this.error = e instanceof Error ? e.message : '页面加载失败';
    } finally {
      this.loading = false;
    }
  }

  build() {
    Stack({ alignContent: Alignment.Bottom }) {
      if (this.loading) {
        LoadingRow({ text: '正在打开页面…' })
      } else if (this.error !== '' || this.detail === null) {
        Column({ space: 10 }) {
          AppIcon({ name: 'warning', iconSize: 28, color: T.danger(this.dark) })
          Text(this.error === '' ? '页面不存在' : this.error)
            .fontSize(FS.body).fontColor(T.danger(this.dark))
        }
        .width('100%').padding(30).justifyContent(FlexAlign.Center)
      } else {
        this.readerList()
      }
      if (this.showOutline) {
        this.outlineSheet()
      }
      if (this.showStyle) {
        this.styleSheet()
      }
      if (this.showAssets) {
        this.assetSheet()
      }
    }
    .width('100%')
    .height('100%')
  }

  @Builder
  readerList(): void {
    List({ scroller: this.scroller, space: 14 }) {
      ListItem() {
        this.readerHeader()
      }
      ForEach(this.contentSections(), (section: ReaderSection) => {
        ListItem() {
          Row() {
            Column() {
              MarkdownView({ content: section.text, textScale: this.readScale })
            }
            .width('100%')
            .constraintSize({ maxWidth: this.readWidth })
          }
          .width('100%')
          .justifyContent(FlexAlign.Center)
          .padding({ left: S.xl, right: S.xl })
        }
      }, (section: ReaderSection): string => section.index.toString() + ':' + section.title)
      if (this.related.length > 0) {
        ListItem() {
          this.relatedCard()
        }
      }
      ListItem() {
        this.readerActions()
      }
      ListItem() {
        Column().height(30)
      }
    }
    .width('100%')
    .height('100%')
    .scrollBar(BarState.Off)
    .padding({ top: S.xl })
  }

  @Builder
  readerHeader(): void {
    Row() {
      Column({ space: 16 }) {
        Row({ space: 8 }) {
          Chip({
            text: this.typeLabel(this.detail === null ? 'note' : this.detail.meta.type),
            tone: this.detail !== null && this.detail.meta.type === 'concept' ? 'clay' : 'slate'
          })
          Text(this.detail === null ? '' : this.detail.meta.path)
            .fontSize(FS.caption)
            .fontColor(T.ink3(this.dark))
            .layoutWeight(1)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
          Text('目录')
            .fontSize(FS.caption)
            .fontWeight(600)
            .fontColor(T.clayDeep(this.dark))
            .padding({ left: 5, right: 5, top: 4, bottom: 4 })
            .onClick((): void => { this.showOutline = true; })
          Text('排版')
            .fontSize(FS.caption)
            .fontWeight(600)
            .fontColor(T.clayDeep(this.dark))
            .padding({ left: 5, right: 5, top: 4, bottom: 4 })
            .onClick((): void => { this.showStyle = true; })
          Text(this.assetCount > 0 ? '图片 ' + this.assetCount.toString() : '图片')
            .fontSize(FS.caption)
            .fontWeight(600)
            .fontColor(T.clayDeep(this.dark))
            .padding({ left: 5, right: 5, top: 4, bottom: 4 })
            .onClick((): void => { void this.openAssets(); })
          Text('导出')
            .fontSize(FS.caption)
            .fontWeight(600)
            .fontColor(T.clayDeep(this.dark))
            .padding({ left: 5, right: 5, top: 4, bottom: 4 })
            .onClick((): void => { void this.exportMarkdown(); })
          AppButton({
            label: '编辑',
            icon: 'edit',
            kind: 'secondary',
            onTap: (): void => Nav.go('editor', this.pageId)
          })
        }
        .width('100%')

        Text(this.detail === null ? '' : this.detail.meta.title)
          .fontSize(29)
          .fontWeight(650)
          .fontColor(T.ink(this.dark))
          .letterSpacing(-0.5)
          .lineHeight(38)
          .width('100%')

        Row({ space: 12 }) {
          Text(this.detail === null ? '' : this.relative(this.detail.meta.updated_at))
            .fontSize(FS.caption).fontColor(T.ink3(this.dark))
          Text(this.detail === null ? '' : this.detail.meta.word_count.toString() + ' 字')
            .fontSize(FS.caption).fontColor(T.ink3(this.dark))
          if (this.detail !== null && this.detail.meta.tags.length > 0) {
            Text(this.detail.meta.tags.join(' · '))
              .fontSize(FS.caption).fontColor(T.clayDeep(this.dark))
              .layoutWeight(1)
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
          }
        }
        .width('100%')

        Divider().color(T.rule(this.dark)).strokeWidth(1)
      }
      .width('100%')
      .constraintSize({ maxWidth: this.readWidth })
    }
    .width('100%')
    .justifyContent(FlexAlign.Center)
    .padding({ left: S.xl, right: S.xl })
  }

  @Builder
  relatedCard(): void {
    Row() {
      Column({ space: 8 }) {
        Row({ space: 6 }) {
          AppIcon({ name: 'graph', iconSize: 16, color: T.ink3(this.dark), weight: 1.7 })
          Text('相关页面')
            .fontSize(FS.caption)
            .fontWeight(650)
            .fontColor(T.ink3(this.dark))
            .layoutWeight(1)
          Text(this.related.length.toString())
            .fontSize(FS.caption)
            .fontColor(T.ink3(this.dark))
        }
        .width('100%')
        ForEach(this.related, (item: RelatedPageItem) => {
          Row({ space: 8 }) {
            AppIcon({
              name: item.type === 'entity' || item.type === 'person' || item.type === 'customer' ? 'user' : 'book',
              iconSize: 15,
              color: T.clay(this.dark),
              weight: 1.6
            })
            Column({ space: 2 }) {
              Text(item.title)
                .fontSize(FS.small)
                .fontWeight(550)
                .fontColor(T.ink(this.dark))
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
              Text(item.path)
                .fontSize(10)
                .fontColor(T.ink3(this.dark))
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
            }
            .alignItems(HorizontalAlign.Start)
            .layoutWeight(1)
            Text((item.direction === 'in' ? '提及本页' : '本页提及') +
              (item.rel === undefined || item.rel === '' ? '' : ' · ' + item.rel))
              .fontSize(10)
              .fontColor(T.ink3(this.dark))
          }
          .width('100%')
          .padding({ left: 8, right: 8, top: 7, bottom: 7 })
          .borderRadius(R.control)
          .onClick((): void => { Nav.openPage(item.id); })
        }, (item: RelatedPageItem): string => item.id + ':' + item.direction)
      }
      .width('100%')
      .constraintSize({ maxWidth: this.readWidth })
      .padding(10)
      .backgroundColor(T.track(this.dark))
      .borderRadius(R.card)
    }
    .width('100%')
    .justifyContent(FlexAlign.Center)
    .padding({ left: S.xl, right: S.xl })
  }

  @Builder
  readerActions(): void {
    Row() {
      Row({ space: 8 }) {
        AppButton({
          label: '编辑正文',
          icon: 'edit',
          kind: 'primary',
          onTap: (): void => Nav.go('editor', this.pageId)
        })
        AppButton({
          label: this.isArchived() ? '取消归档' : '归档',
          icon: 'bookmark',
          kind: 'secondary',
          onTap: (): void => { void this.toggleArchive(); }
        })
        AppButton({
          label: '删除',
          icon: 'trash',
          kind: 'danger',
          onTap: (): void => { this.confirmDelete(); }
        })
      }
      .width('100%')
      .constraintSize({ maxWidth: this.readWidth })
    }
    .width('100%')
    .justifyContent(FlexAlign.Center)
    .padding({ left: S.xl, right: S.xl, top: 8 })
  }

  @Builder
  outlineSheet(): void {
    SheetOverlay({
      title: '目录',
      onClose: (): void => { this.showOutline = false; }
    }) {
      Column({ space: 2 }) {
        if (this.contentSections().length <= 1) {
          Text('正文没有可跳转的标题')
            .fontSize(FS.small)
            .fontColor(T.ink3(this.dark))
            .padding({ top: 12, bottom: 12 })
            .width('100%')
        } else {
          ForEach(this.contentSections(), (section: ReaderSection) => {
            Text(section.title)
              .fontSize(section.level <= 1 ? FS.body : FS.small)
              .fontWeight(section.level <= 1 ? 650 : 500)
              .fontColor(T.ink(this.dark))
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
              .width('100%')
              .padding({
                left: 6 + (section.level - 1) * 12,
                right: 6,
                top: 8,
                bottom: 8
              })
              .borderRadius(R.control)
              .onClick((): void => { this.jumpTo(section); })
          }, (section: ReaderSection): string => section.index.toString())
        }
        Column().height(8)
      }
      .width('100%')
    }
  }

  @Builder
  styleSheet(): void {
    SheetOverlay({
      title: '阅读排版',
      onClose: (): void => { this.showStyle = false; }
    }) {
      Column({ space: 12 }) {
        Text('字号')
          .fontSize(FS.caption)
          .fontWeight(650)
          .fontColor(T.ink3(this.dark))
          .width('100%')
        Row({ space: 6 }) {
          this.styleChip('小', this.readScale === 0.9, (): void => { void this.applyReadScale(0.9); })
          this.styleChip('标准', this.readScale === 1, (): void => { void this.applyReadScale(1); })
          this.styleChip('大', this.readScale === 1.12, (): void => { void this.applyReadScale(1.12); })
          this.styleChip('特大', this.readScale === 1.25, (): void => { void this.applyReadScale(1.25); })
        }
        .width('100%')
        Text('内容宽度')
          .fontSize(FS.caption)
          .fontWeight(650)
          .fontColor(T.ink3(this.dark))
          .width('100%')
        Row({ space: 6 }) {
          this.styleChip('窄', this.readWidth === 640, (): void => { void this.applyReadWidth(640); })
          this.styleChip('标准', this.readWidth === 760, (): void => { void this.applyReadWidth(760); })
          this.styleChip('宽', this.readWidth === 920, (): void => { void this.applyReadWidth(920); })
          this.styleChip('满宽', this.readWidth === 2000, (): void => { void this.applyReadWidth(2000); })
        }
        .width('100%')
        Text('字号与宽度会按设备记住，阅读页和知识库文件预览共用。')
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
          .lineHeight(18)
          .width('100%')
        Column().height(8)
      }
      .width('100%')
    }
  }

  @Builder
  assetSheet(): void {
    SheetOverlay({
      title: '页面图片',
      onClose: (): void => { this.showAssets = false; }
    }) {
      Column({ space: 10 }) {
        Text(this.assetCount === 0 ? '这页还没有引用图片。在编辑页粘贴或拖入图片后会出现在这里。' :
          this.assetCount.toString() + ' 张图片 · 与正文里的 /media 引用同一份资产')
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
          .lineHeight(18)
          .width('100%')
        if (this.assetsLoading) {
          LoadingRow({ text: '正在从中枢取图…' })
        }
        if (this.assetError !== '') {
          Text(this.assetError).fontSize(FS.small).fontColor(T.danger(this.dark)).width('100%')
        }
        ForEach(this.assets, (item: AssetItem) => {
          Column({ space: 7 }) {
            if (item.pixelMap !== null) {
              Image(item.pixelMap)
                .width('100%')
                .constraintSize({ maxHeight: 300 })
                .objectFit(ImageFit.Contain)
                .borderRadius(8)
                .backgroundColor(T.track(this.dark))
            } else if (item.uri !== '') {
              Image(item.uri)
                .width('100%')
                .constraintSize({ maxHeight: 300 })
                .objectFit(ImageFit.Contain)
                .borderRadius(8)
                .backgroundColor(T.track(this.dark))
            } else {
              Row({ space: 6 }) {
                AppIcon({ name: 'file', iconSize: 16, color: T.ink3(this.dark) })
                Text(item.failed ? '这张图暂时取不到（可能是 SVG 或已从磁盘删除）' : '图片加载中…')
                  .fontSize(FS.caption).fontColor(T.ink3(this.dark))
              }
              .width('100%').height(74).justifyContent(FlexAlign.Center)
              .backgroundColor(T.track(this.dark)).borderRadius(8)
            }
            Row({ space: 8 }) {
              Text(item.asset.name)
                .fontSize(FS.caption)
                .fontColor(T.ink2(this.dark))
                .layoutWeight(1)
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
              Text(this.sizeLabel(item.asset.size))
                .fontSize(10).fontColor(T.ink3(this.dark))
              if (!item.asset.referenced) {
                Text('未引用').fontSize(10).fontColor(T.clayDeep(this.dark))
              }
            }
            .width('100%')
          }
          .padding(8)
          .backgroundColor(T.composer(this.dark))
          .borderRadius(R.card)
          .border({ width: 1, color: T.rule(this.dark) })
          .width('100%')
        }, (item: AssetItem): string => item.asset.name)
        if (this.assetCount > 0 && !this.assetsLoading && this.assets.length === 0) {
          Text('没有可显示的图片文件')
            .fontSize(FS.small).fontColor(T.ink3(this.dark)).width('100%')
        }
        Column().height(8)
      }
      .width('100%')
    }
  }

  private async openAssets(): Promise<void> {
    this.showAssets = true;
    if (this.assetsLoading || this.assets.length > 0) return;
    this.assetsLoading = true;
    this.assetError = '';
    try {
      const payload = await Repo.pageAssets(this.pageId);
      this.assetCount = payload.assets.length;
      const items: AssetItem[] = [];
      for (const asset of payload.assets) {
        const item: AssetItem = { asset: asset, uri: '', pixelMap: null, failed: false };
        if (Session.instance.isLocal()) {
          item.uri = asset.url;
        } else if (!asset.name.toLowerCase().endsWith('.svg') && asset.size <= 12 * 1024 * 1024) {
          try {
            const data = await Repo.session.hub.binary(asset.url);
            const source = image.createImageSource(data);
            item.pixelMap = await source.createPixelMap();
            source.release();
          } catch (e) {
            item.failed = true;
          }
        } else {
          item.failed = true;
        }
        items.push(item);
        this.assets = items.slice(0);
      }
    } catch (e) {
      this.assetError = e instanceof Error ? e.message : '图片资产加载失败';
    } finally {
      this.assetsLoading = false;
    }
  }

  private sizeLabel(size: number): string {
    if (size >= 1024 * 1024) return (size / (1024 * 1024)).toFixed(1) + ' MB';
    if (size >= 1024) return (size / 1024).toFixed(0) + ' KB';
    return size.toString() + ' B';
  }

  @Builder
  styleChip(label: string, selected: boolean, action: () => void): void {
    Text(label)
      .fontSize(FS.caption)
      .fontWeight(selected ? 650 : 500)
      .fontColor(selected ? T.onAction(this.dark) : T.ink2(this.dark))
      .backgroundColor(selected ? T.action(this.dark) : T.track(this.dark))
      .borderRadius(R.pill)
      .padding({ left: 10, right: 10, top: 5, bottom: 5 })
      .onClick((): void => action())
  }

  private contentSections(): ReaderSection[] {
    if (this.detail === null) return [];
    const lines = this.detail.content.split('\n');
    const sections: ReaderSection[] = [];
    let title = '正文';
    let level = 0;
    let buffer: string[] = [];
    let inFence = false;
    let index = 0;
    for (const line of lines) {
      if (line.trim().startsWith('```')) inFence = !inFence;
      const heading = !inFence ? line.match(/^(#{1,6})\s+(.+)$/) : null;
      if (heading !== null && buffer.length > 0) {
        sections.push({ title: title, level: level, text: buffer.join('\n'), index: index });
        index += 1;
        buffer = [];
      }
      if (heading !== null) {
        title = heading[2].trim();
        level = heading[1].length;
      }
      buffer.push(line);
    }
    if (buffer.length > 0) {
      sections.push({ title: title, level: level, text: buffer.join('\n'), index: index });
    }
    return sections;
  }

  private jumpTo(section: ReaderSection): void {
    this.showOutline = false;
    this.scroller.scrollToIndex(section.index + 1, true);
  }

  private async applyReadScale(value: number): Promise<void> {
    this.readScale = value;
    await Prefs.put('readScale', value);
  }

  private async applyReadWidth(value: number): Promise<void> {
    this.readWidth = value;
    await Prefs.put('readWidth', value);
  }

  private confirmDelete(): void {
    if (this.detail === null) return;
    AlertDialog.show({
      title: '删除页面',
      message: '「' + this.detail.meta.title + '」会移到回收目录，并从列表中移除。',
      primaryButton: {
        value: '取消',
        action: (): void => {}
      },
      secondaryButton: {
        value: '删除',
        fontColor: T.danger(this.dark),
        action: (): void => { void this.remove(); }
      }
    });
  }

  private async remove(): Promise<void> {
    try {
      await Repo.deletePage(this.pageId);
      UI.toast('已删除');
      Nav.back();
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '删除失败');
    }
  }

  private isArchived(): boolean {
    return this.detail !== null && this.detail.meta.path.startsWith('Wiki/归档/');
  }

  private async toggleArchive(): Promise<void> {
    const archive = !this.isArchived();
    try {
      await Repo.archivePage(this.pageId, archive);
      UI.toast(archive ? '已归档' : '已取消归档');
      await this.load();
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '归档失败');
    }
  }

  private buildMarkdown(): string {
    if (this.detail === null) return '';
    const meta = this.detail.meta;
    const lines: string[] = [
      '---',
      'id: ' + meta.id,
      '标题: "' + meta.title.replace(/"/g, '\\"') + '"',
      '类型: ' + meta.type,
      '标签: ' + JSON.stringify(meta.tags),
      '创建日期: ' + meta.created_at,
      '更新日期: ' + meta.updated_at,
      '摘要: "' + meta.summary.replace(/"/g, '\\"') + '"',
      '---',
      '',
      this.detail.content,
      ''
    ];
    return lines.join('\n');
  }

  private async exportMarkdown(): Promise<void> {
    if (this.detail === null) return;
    const safe = this.detail.meta.title.replace(/[\\/:*?"<>|]/g, '-').trim();
    const name = (safe === '' ? '页面' : safe) + '.md';
    try {
      const documentPicker = new picker.DocumentViewPicker(getContext(this));
      const uris = await documentPicker.save({
        newFileNames: [name],
        fileSuffixChoices: ['Markdown|.md']
      });
      if (uris.length === 0) return;
      const file = fs.openSync(uris[0], fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC);
      try {
        fs.writeSync(file.fd, this.buildMarkdown());
      } finally {
        fs.closeSync(file);
      }
      UI.toast('已导出 ' + name);
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '导出失败');
    }
  }

  private typeLabel(type: string): string {
    if (type === 'concept') return '概念';
    if (type === 'person') return '人物';
    if (type === 'customer') return '客户';
    if (type === 'org') return '组织';
    if (type === 'project') return '项目';
    if (type === 'entity') return '实体';
    if (type === 'doc') return '文档';
    return '笔记';
  }

  private relative(iso: string): string {
    const time = Date.parse(iso);
    if (Number.isNaN(time)) return iso;
    const diff = Date.now() - time;
    if (diff < 60000) return '刚刚更新';
    if (diff < 3600000) return Math.floor(diff / 60000).toString() + ' 分钟前更新';
    if (diff < 86400000) return Math.floor(diff / 3600000).toString() + ' 小时前更新';
    return iso.substring(0, 10) + ' 更新';
  }
}
