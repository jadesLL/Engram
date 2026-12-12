import { picker, fileIo as fs } from '@kit.CoreFileKit';
import { AppIcon } from '../components/AppIcon';
import { AppButton, Chip, LoadingRow, UI } from '../components/Ui';
import { MarkdownView } from '../components/MarkdownView';
import { Nav } from '../app/Nav';
import { Repo } from '../data/Repo';
import { RelatedPageItem } from '../data/HubClient';
import { Session } from '../data/Session';
import { PageDetail } from '../data/Models';
import { FS, R, S, T } from '../theme/Tokens';

@Component
export struct ReaderView {
  @Prop pageId: string = '';
  @StorageProp('dark') dark: boolean = false;
  @State detail: PageDetail | null = null;
  @State loading: boolean = true;
  @State error: string = '';
  @State related: RelatedPageItem[] = [];

  aboutToAppear(): void {
    void this.load();
  }

  async load(): Promise<void> {
    this.loading = true;
    this.error = '';
    try {
      this.detail = await Repo.page(this.pageId);
      if (!Session.instance.isLocal()) {
        try {
          const payload = await Repo.session.hub.related(this.pageId);
          this.related = payload.neighbors === undefined ? [] : payload.neighbors;
        } catch (e) {
          this.related = [];
        }
      }
    } catch (e) {
      this.error = e instanceof Error ? e.message : '页面加载失败';
    } finally {
      this.loading = false;
    }
  }

  build() {
    Scroll() {
      Column({ space: 16 }) {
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
          Row({ space: 8 }) {
            Chip({
              text: this.typeLabel(this.detail.meta.type),
              tone: this.detail.meta.type === 'concept' ? 'clay' : 'slate'
            })
            Text(this.detail.meta.path)
              .fontSize(FS.caption)
              .fontColor(T.ink3(this.dark))
              .layoutWeight(1)
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
            Text('导出')
              .fontSize(FS.caption)
              .fontWeight(600)
              .fontColor(T.clayDeep(this.dark))
              .padding({ left: 6, right: 6, top: 4, bottom: 4 })
              .onClick((): void => { void this.exportMarkdown(); })
            AppButton({
              label: '编辑',
              icon: 'edit',
              kind: 'secondary',
              onTap: (): void => Nav.go('editor', this.pageId)
            })
          }
          .width('100%')

          Text(this.detail.meta.title)
            .fontSize(29)
            .fontWeight(650)
            .fontColor(T.ink(this.dark))
            .letterSpacing(-0.5)
            .lineHeight(38)
            .width('100%')

          Row({ space: 12 }) {
            Text(this.relative(this.detail.meta.updated_at))
              .fontSize(FS.caption).fontColor(T.ink3(this.dark))
            Text(this.detail.meta.word_count.toString() + ' 字')
              .fontSize(FS.caption).fontColor(T.ink3(this.dark))
            if (this.detail.meta.tags.length > 0) {
              Text(this.detail.meta.tags.join(' · '))
                .fontSize(FS.caption).fontColor(T.clayDeep(this.dark))
                .layoutWeight(1)
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
            }
          }
          .width('100%')

          Divider().color(T.rule(this.dark)).strokeWidth(1)

          MarkdownView({ content: this.detail.content })

          if (this.related.length > 0) {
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
            .padding(10)
            .backgroundColor(T.track(this.dark))
            .borderRadius(R.card)
          }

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
          .margin({ top: 10 })
        }
        Column().height(30)
      }
      .width('100%')
      .constraintSize({ maxWidth: 760 })
      .padding({ left: S.xl, right: S.xl, top: S.xl })
    }
    .width('100%')
    .height('100%')
    .scrollBar(BarState.Off)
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
