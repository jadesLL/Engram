import { AppIcon } from '../components/AppIcon';
import { AppButton, AppInput, LoadingRow, SectionLabel } from '../components/Ui';
import { NewPageOverlay } from '../components/NewPageOverlay';
import { Nav } from '../app/Nav';
import { Repo } from '../data/Repo';
import { FileMeta, PageMeta, TreeNode } from '../data/Models';
import { FS, R, S, T } from '../theme/Tokens';

@Component
export struct LibraryView {
  @Prop @Watch('onRefreshKey') refreshKey: string = '';
  @StorageProp('dark') dark: boolean = false;
  @StorageProp('dataVersion') @Watch('onDataVersion') dataVersion: number = 0;
  @State tree: TreeNode[] = [];
  @State pages: PageMeta[] = [];
  @State files: FileMeta[] = [];
  @State loading: boolean = true;
  @State error: string = '';
  @State query: string = '';
  @State showNew: boolean = false;

  aboutToAppear(): void {
    void this.load();
  }

  onRefreshKey(): void {
    void this.load();
  }

  onDataVersion(): void {
    void this.load();
  }

  async load(): Promise<void> {
    this.loading = true;
    this.error = '';
    try {
      this.tree = await Repo.tree();
      this.pages = await Repo.listPages('');
      this.files = await Repo.files('', '');
    } catch (e) {
      this.error = e instanceof Error ? e.message : '加载失败';
    } finally {
      this.loading = false;
    }
  }

  build() {
    Stack({ alignContent: Alignment.Bottom }) {
      Scroll() {
        Column({ space: 18 }) {
          Row() {
            Column({ space: 4 }) {
              Text('知识库')
                .fontSize(25)
                .fontWeight(650)
                .fontColor(T.ink(this.dark))
              Text('页面与原始资料，一处统一浏览')
                .fontSize(FS.small)
                .fontColor(T.ink2(this.dark))
            }
            .alignItems(HorizontalAlign.Start)
            .layoutWeight(1)
            AppButton({
              label: '新建',
              icon: 'plus',
              kind: 'primary',
              onTap: (): void => { this.showNew = true; }
            })
          }
          .width('100%')

          Row({ space: 8 }) {
            AppIcon({ name: 'search', iconSize: 18, color: T.ink3(this.dark) })
            TextInput({ placeholder: '搜索页面与资料…', text: this.query })
              .fontSize(FS.body)
              .fontColor(T.ink(this.dark))
              .placeholderColor(T.ink3(this.dark))
              .backgroundColor('rgba(0,0,0,0)')
              .padding(0)
              .layoutWeight(1)
              .height(38)
              .enterKeyType(EnterKeyType.Search)
              .onChange((value: string): void => { this.query = value; })
              .onSubmit((): void => {
                AppStorage.setOrCreate('searchQuery', this.query.trim());
                Nav.tab('search');
              })
          }
          .padding({ left: 12, right: 12 })
          .backgroundColor(T.composer(this.dark))
          .borderRadius(R.card)
          .border({ width: 1, color: T.rule(this.dark) })
          .width('100%')

          if (this.loading) {
            LoadingRow({ text: '正在读取目录…' })
          } else {
            if (this.error !== '') {
              Text(this.error)
                .fontSize(FS.small)
                .fontColor(T.danger(this.dark))
                .backgroundColor(T.dangerSoft(this.dark))
                .borderRadius(R.control)
                .padding(S.sm)
                .width('100%')
            }
            this.sectionCards()
            this.pageList()
            this.fileList()
          }
          Column().height(30)
        }
        .width('100%')
        .padding({ left: S.lg, right: S.lg, top: S.sm })
      }
      .width('100%')
      .height('100%')
      .scrollBar(BarState.Off)

      if (this.showNew) {
        NewPageOverlay({
          onClose: (): void => { this.showNew = false; },
          onCreated: (meta: PageMeta): void => {
            this.showNew = false;
            Nav.openPage(meta.id);
          }
        })
      }
    }
    .width('100%')
    .height('100%')
  }

  @Builder
  sectionCards(): void {
    Column({ space: 8 }) {
      SectionLabel({ text: '分区' })
      ForEach(this.tree, (node: TreeNode) => {
        Column({ space: 8 }) {
          Row({ space: 8 }) {
            AppIcon({ name: this.sectionIcon(node.name), iconSize: 18, color: T.ink2(this.dark), weight: 1.6 })
            Text(node.name)
              .fontSize(FS.body)
              .fontWeight(650)
              .fontColor(T.ink(this.dark))
              .layoutWeight(1)
            Text(node.count.toString() + ' 项')
              .fontSize(FS.caption)
              .fontColor(T.ink3(this.dark))
          }
          .width('100%')
          Row({ space: 6 }) {
            ForEach(node.children.filter((child: TreeNode): boolean => child.kind === 'dir').slice(0, 4),
              (child: TreeNode) => {
                Row({ space: 4 }) {
                  Text(child.name)
                    .fontSize(FS.small)
                    .fontColor(T.ink2(this.dark))
                  Text(child.count.toString())
                    .fontSize(FS.caption)
                    .fontColor(T.ink3(this.dark))
                }
                .padding({ left: 9, right: 9, top: 4, bottom: 4 })
                .backgroundColor(T.track(this.dark))
                .borderRadius(R.pill)
                .onClick((): void => {
                  const first = child.children.find((c: TreeNode): boolean => c.kind === 'page');
                  if (first !== undefined) Nav.openPage(first.id);
                })
              }, (child: TreeNode): string => child.path)
          }
          .width('100%')
        }
        .alignItems(HorizontalAlign.Start)
        .padding(12)
        .backgroundColor(T.pane(this.dark))
        .borderRadius(R.card)
        .border({ width: 1, color: T.rule(this.dark) })
        .width('100%')
      }, (node: TreeNode): string => node.path)
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
  }

  @Builder
  pageList(): void {
    Column({ space: 6 }) {
      Row() {
        SectionLabel({ text: '页面' })
        Blank()
        Text(this.pages.length.toString() + ' 页')
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
      }
      .width('100%')
      if (this.pages.length === 0) {
        Text('还没有页面')
          .fontSize(FS.small)
          .fontColor(T.ink3(this.dark))
          .padding(16)
          .width('100%')
          .backgroundColor(T.pane(this.dark))
          .borderRadius(R.card)
          .border({ width: 1, color: T.rule(this.dark) })
      } else {
        Column() {
          ForEach(this.pages.slice(0, 20), (page: PageMeta, index: number) => {
            Column() {
              this.pageRow(page)
              if (index < Math.min(20, this.pages.length) - 1) {
                Divider().color(T.rule(this.dark)).strokeWidth(1).margin({ left: 30 })
              }
            }
          }, (page: PageMeta): string => page.id)
        }
        .backgroundColor(T.pane(this.dark))
        .borderRadius(R.card)
        .border({ width: 1, color: T.rule(this.dark) })
        .width('100%')
      }
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
  }

  @Builder
  pageRow(page: PageMeta): void {
    Row({ space: 10 }) {
      Column()
        .width(6).height(6)
        .borderRadius(3)
        .backgroundColor(T.badgeColor(page.type, this.dark))
      Column({ space: 2 }) {
        Text(page.title)
          .fontSize(FS.body)
          .fontWeight(550)
          .fontColor(T.ink(this.dark))
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .width('100%')
        Text(page.path)
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .width('100%')
      }
      .layoutWeight(1)
      .alignItems(HorizontalAlign.Start)
      AppIcon({ name: 'chevron-right', iconSize: 15, color: T.ink3(this.dark) })
    }
    .width('100%')
    .padding({ left: 12, right: 10, top: 10, bottom: 10 })
    .onClick((): void => Nav.openPage(page.id))
  }

  @Builder
  fileList(): void {
    if (this.files.length > 0) {
      Column({ space: 6 }) {
        SectionLabel({ text: '原始资料' })
        Column() {
          ForEach(this.files.slice(0, 12), (file: FileMeta, index: number) => {
            Column() {
              Row({ space: 10 }) {
                AppIcon({ name: 'file', iconSize: 17, color: T.fileColor(file.ext, this.dark), weight: 1.6 })
                Column({ space: 2 }) {
                  Text(file.name)
                    .fontSize(FS.body)
                    .fontColor(T.ink(this.dark))
                    .maxLines(1)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                    .width('100%')
                  Text(file.path + '  ·  ' + this.formatSize(file.size))
                    .fontSize(FS.caption)
                    .fontColor(T.ink3(this.dark))
                    .maxLines(1)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                    .width('100%')
                }
                .layoutWeight(1)
                .alignItems(HorizontalAlign.Start)
              }
              .width('100%')
              .padding({ left: 12, right: 10, top: 9, bottom: 9 })
              .onClick((): void => Nav.go('reader-file', file.path))
              if (index < Math.min(12, this.files.length) - 1) {
                Divider().color(T.rule(this.dark)).strokeWidth(1).margin({ left: 30 })
              }
            }
          }, (file: FileMeta): string => file.path)
        }
        .backgroundColor(T.pane(this.dark))
        .borderRadius(R.card)
        .border({ width: 1, color: T.rule(this.dark) })
        .width('100%')
      }
      .alignItems(HorizontalAlign.Start)
      .width('100%')
    }
  }

  private sectionIcon(name: string): string {
    if (name === '原始资料') return 'doc';
    if (name === 'Wiki') return 'book';
    if (name === 'AIWorks') return 'agent';
    if (name === '收集箱') return 'inbox';
    return 'folder';
  }

  private formatSize(size: number): string {
    if (size < 1024) return size.toString() + ' B';
    if (size < 1024 * 1024) return (size / 1024).toFixed(1) + ' KB';
    return (size / 1024 / 1024).toFixed(1) + ' MB';
  }
}
