import { AppIcon } from './AppIcon';
import { AppButton, LoadingRow } from './Ui';
import { Nav } from '../app/Nav';
import { Repo } from '../data/Repo';
import { TreeNode } from '../data/Models';
import { FS, R, S, T } from '../theme/Tokens';

@Component
export struct LibrarySidebar {
  @Prop @Watch('onRefreshKey') refreshKey: string = '';
  @Prop paneWidth: number = 280;
  @StorageProp('dark') dark: boolean = false;
  @StorageProp('dataVersion') @Watch('onDataVersion') dataVersion: number = 0;
  @State tree: TreeNode[] = [];
  @State loading: boolean = true;
  @State error: string = '';
  onNewPage: () => void = (): void => {};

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
    } catch (e) {
      this.error = e instanceof Error ? e.message : '目录加载失败';
    } finally {
      this.loading = false;
    }
  }

  build() {
    Column() {
      Row({ space: 6 }) {
        Text('知识库')
          .fontSize(FS.bodyLg)
          .fontWeight(650)
          .fontColor(T.ink(this.dark))
          .layoutWeight(1)
        Row() {
          AppIcon({ name: 'plus', iconSize: 17, color: T.ink3(this.dark) })
        }
        .width(30).height(30)
        .justifyContent(FlexAlign.Center)
        .borderRadius(6)
        .onClick((): void => this.onNewPage())
      }
      .width('100%')
      .padding({ left: S.md, right: S.sm, top: S.md, bottom: S.sm })

      Divider().color(T.rule(this.dark)).strokeWidth(1)

      if (this.loading) {
        LoadingRow({ text: '正在读取目录…' })
      } else if (this.error !== '') {
        Column({ space: 8 }) {
          Text(this.error)
            .fontSize(FS.small).fontColor(T.danger(this.dark)).textAlign(TextAlign.Center)
          AppButton({ label: '重试', kind: 'secondary', onTap: (): void => { void this.load(); } })
        }
        .width('100%').padding(S.lg)
      } else {
        Scroll() {
          Column({ space: 2 }) {
            ForEach(this.tree, (node: TreeNode) => {
              TreeBranch({
                node: node,
                depth: 0,
                dark: this.dark,
                onOpenPage: (id: string): void => Nav.openPage(id),
                onOpenFile: (path: string): void => {
                  Nav.go('reader-file', path);
                }
              })
            }, (node: TreeNode): string => node.path)
            Column().height(40)
          }
          .padding({ left: 6, right: 6, top: 6 })
          .width('100%')
        }
        .layoutWeight(1)
        .width('100%')
        .scrollBar(BarState.Off)
      }
    }
    .width(this.paneWidth)
    .height('100%')
    .backgroundColor(T.pane(this.dark))
    .border({ width: { right: 1 }, color: T.rule(this.dark) })
  }
}

@Component
struct TreeBranch {
  @Prop node: TreeNode = {
    name: '', path: '', kind: 'dir', count: 0, id: '', ext: '', children: []
  };
  @Prop depth: number = 0;
  @Prop dark: boolean = false;
  @State collapsed: boolean = false;
  onOpenPage: (id: string) => void = (): void => {};
  onOpenFile: (path: string) => void = (): void => {};

  aboutToAppear(): void {
    if (this.node.name === 'AIWorks' || this.node.name === '收集箱') this.collapsed = true;
  }

  build() {
    Column({ space: 1 }) {
      if (this.node.kind === 'dir') {
        Row({ space: 6 }) {
          AppIcon({
            name: this.collapsed ? 'chevron-right' : 'chevron-down',
            iconSize: 13,
            color: T.ink3(this.dark),
            weight: 1.8
          })
          Text(this.node.name)
            .fontSize(this.depth === 0 ? 13.5 : 13)
            .fontWeight(this.depth === 0 ? 650 : 550)
            .fontColor(this.depth === 0 ? T.ink(this.dark) : T.ink2(this.dark))
            .layoutWeight(1)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
          if (this.node.count > 0) {
            Text(this.node.count.toString())
              .fontSize(FS.caption)
              .fontColor(T.ink3(this.dark))
          }
        }
        .height(this.depth === 0 ? 32 : 30)
        .width('100%')
        .padding({ left: 6 + this.depth * 12, right: 8 })
        .borderRadius(6)
        .onClick((): void => { this.collapsed = !this.collapsed; })

        if (!this.collapsed) {
          ForEach(this.node.children, (child: TreeNode) => {
            if (child.kind === 'dir') {
              TreeBranch({
                node: child,
                depth: this.depth + 1,
                dark: this.dark,
                onOpenPage: this.onOpenPage,
                onOpenFile: this.onOpenFile
              })
            } else {
              Row({ space: 7 }) {
                if (child.kind === 'page') {
                  Column()
                    .width(5).height(5)
                    .borderRadius(3)
                    .backgroundColor(T.clay(this.dark))
                    .margin({ left: 5 })
                } else {
                  AppIcon({ name: 'file', iconSize: 14, color: T.ink3(this.dark), weight: 1.6 })
                }
                Text(child.name)
                  .fontSize(13)
                  .fontColor(T.ink(this.dark))
                  .layoutWeight(1)
                  .maxLines(1)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
              }
              .height(30)
              .width('100%')
              .padding({ left: 8 + (this.depth + 1) * 12, right: 8 })
              .borderRadius(6)
              .onClick((): void => {
                if (child.kind === 'page') this.onOpenPage(child.id);
                else this.onOpenFile(child.path);
              })
            }
          }, (child: TreeNode): string => child.path)
        }
      }
    }
    .width('100%')
  }
}
