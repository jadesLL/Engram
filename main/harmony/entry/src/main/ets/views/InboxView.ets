import { AppIcon } from '../components/AppIcon';
import { AppButton, Chip, EmptyState, LoadingRow, UI } from '../components/Ui';
import { Nav } from '../app/Nav';
import { Repo } from '../data/Repo';
import { InboxItem } from '../data/Models';
import { FS, R, S, T } from '../theme/Tokens';

interface FilterOption {
  key: string;
  label: string;
}

const FILTERS: FilterOption[] = [
  { key: 'all', label: '全部' },
  { key: 'pending', label: '待整理' },
  { key: 'converted', label: '已转换' },
  { key: 'adopted', label: '已入库' }
];

@Component
export struct InboxView {
  @StorageProp('dark') dark: boolean = false;
  @State items: InboxItem[] = [];
  @State filter: string = 'all';
  @State loading: boolean = true;
  @State error: string = '';
  @State capture: string = '';
  @State sending: boolean = false;

  aboutToAppear(): void {
    void this.load();
  }

  async load(): Promise<void> {
    this.loading = true;
    this.error = '';
    try {
      this.items = await Repo.inbox();
    } catch (e) {
      this.error = e instanceof Error ? e.message : '收集箱加载失败';
    } finally {
      this.loading = false;
    }
  }

  build() {
    Column() {
      Scroll() {
        Column({ space: 14 }) {
          Row() {
            Column({ space: 4 }) {
              Text('收集箱')
                .fontSize(25)
                .fontWeight(650)
                .fontColor(T.ink(this.dark))
              Text('先收下来，稍后再整理入库')
                .fontSize(FS.small)
                .fontColor(T.ink2(this.dark))
            }
            .alignItems(HorizontalAlign.Start)
            .layoutWeight(1)
            Text(this.items.length.toString() + ' 项')
              .fontSize(FS.caption)
              .fontColor(T.ink3(this.dark))
          }
          .width('100%')

          this.captureBar()

          Row({ space: 6 }) {
            ForEach(FILTERS, (opt: FilterOption) => {
              Text(opt.label)
                .fontSize(FS.small)
                .fontWeight(this.filter === opt.key ? 650 : 500)
                .fontColor(this.filter === opt.key ? T.ink(this.dark) : T.ink3(this.dark))
                .backgroundColor(this.filter === opt.key ? T.pane(this.dark) : T.track(this.dark))
                .borderRadius(R.pill)
                .padding({ left: 12, right: 12, top: 5, bottom: 5 })
                .onClick((): void => { this.filter = opt.key; })
            }, (opt: FilterOption): string => opt.key)
          }
          .width('100%')

          if (this.loading) {
            LoadingRow({ text: '正在读取收集箱…' })
          } else if (this.error !== '') {
            Text(this.error)
              .fontSize(FS.small)
              .fontColor(T.danger(this.dark))
              .backgroundColor(T.dangerSoft(this.dark))
              .borderRadius(R.control)
              .padding(S.sm)
              .width('100%')
          } else if (this.visibleItems().length === 0) {
            EmptyState({
              icon: 'inbox',
              title: this.filter === 'all' ? '收集箱是空的' : '这个分组还没有内容',
              detail: '在首页「记个想法」，或把文件拖进中枢的收集箱。'
            })
          } else {
            Column() {
              ForEach(this.visibleItems(), (item: InboxItem, index: number) => {
                Column() {
                  Row({ space: 10 }) {
                    AppIcon({
                      name: this.iconOf(item.kind),
                      iconSize: 19,
                      color: T.ink2(this.dark),
                      weight: 1.6
                    })
                    Column({ space: 3 }) {
                      Text(item.name)
                        .fontSize(FS.body)
                        .fontWeight(550)
                        .fontColor(T.ink(this.dark))
                        .maxLines(1)
                        .textOverflow({ overflow: TextOverflow.Ellipsis })
                        .width('100%')
                      Row({ space: 6 }) {
                        Text(this.statusLabel(item))
                          .fontSize(FS.caption)
                          .fontColor(this.statusColor(item))
                          .backgroundColor(this.statusSoft(item))
                          .borderRadius(R.pill)
                          .padding({ left: 6, right: 6, top: 1, bottom: 1 })
                        Text(this.formatSize(item.size) + '  ·  ' + this.relative(item.updated_at))
                          .fontSize(FS.caption)
                          .fontColor(T.ink3(this.dark))
                          .layoutWeight(1)
                          .maxLines(1)
                          .textOverflow({ overflow: TextOverflow.Ellipsis })
                      }
                      .width('100%')
                    }
                    .layoutWeight(1)
                    .alignItems(HorizontalAlign.Start)
                    AppIcon({ name: 'chevron-right', iconSize: 15, color: T.ink3(this.dark) })
                  }
                  .width('100%')
                  .padding({ left: 12, right: 10, top: 10, bottom: 10 })
                  .onClick((): void => this.open(item))
                  if (index < this.visibleItems().length - 1) {
                    Divider().color(T.rule(this.dark)).strokeWidth(1).margin({ left: 40 })
                  }
                }
              }, (item: InboxItem): string => item.path)
            }
            .backgroundColor(T.pane(this.dark))
            .borderRadius(R.card)
            .border({ width: 1, color: T.rule(this.dark) })
            .width('100%')
          }
          Column().height(24)
        }
        .width('100%')
        .padding({ left: S.lg, right: S.lg, top: S.lg })
      }
      .layoutWeight(1)
      .width('100%')
      .align(Alignment.Top)
      .scrollBar(BarState.Off)
    }
    .width('100%')
    .height('100%')
  }

  @Builder
  captureBar(): void {
    Row({ space: 8 }) {
      Text('>').fontSize(15).fontWeight(700).fontColor(T.clay(this.dark)).fontFamily('monospace')
      TextInput({ placeholder: '记下一条…', text: this.capture })
        .fontSize(FS.body)
        .fontColor(T.ink(this.dark))
        .placeholderColor(T.ink3(this.dark))
        .caretColor(T.clay(this.dark))
        .backgroundColor('rgba(0,0,0,0)')
        .padding(0)
        .layoutWeight(1)
        .height(38)
        .enterKeyType(EnterKeyType.Send)
        .onChange((value: string): void => { this.capture = value; })
        .onSubmit((): void => { void this.saveCapture(); })
      if (this.sending) {
        LoadingProgress().width(18).height(18).color(T.clay(this.dark))
      } else {
        AppIcon({ name: 'send', iconSize: 18, color: T.clayDeep(this.dark) })
          .onClick((): void => { void this.saveCapture(); })
      }
    }
    .padding({ left: 12, right: 12 })
    .backgroundColor(T.composer(this.dark))
    .borderRadius(R.card)
    .border({ width: 1, color: T.rule(this.dark) })
    .width('100%')
  }

  private async saveCapture(): Promise<void> {
    const text = this.capture.trim();
    if (text === '' || this.sending) return;
    this.sending = true;
    try {
      const d = new Date();
      const name = '想法-' + d.getFullYear().toString() + this.pad(d.getMonth() + 1) +
        this.pad(d.getDate()) + '-' + this.pad(d.getHours()) + this.pad(d.getMinutes());
      await Repo.saveInboxText(name, text);
      this.capture = '';
      UI.toast('已记到收集箱');
      await this.load();
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '保存失败');
    } finally {
      this.sending = false;
    }
  }

  private visibleItems(): InboxItem[] {
    if (this.filter === 'all') return this.items;
    return this.items.filter((item: InboxItem): boolean => this.statusOf(item) === this.filter);
  }

  private statusOf(item: InboxItem): string {
    const status = item.status;
    if (status === undefined || status === '') return 'pending';
    return status;
  }

  private statusLabel(item: InboxItem): string {
    const status = this.statusOf(item);
    if (status === 'converted') return '已转换';
    if (status === 'adopted') return '已入库';
    if (status === 'converting') return '转换中';
    if (status === 'failed') return '失败';
    return '待整理';
  }

  private statusColor(item: InboxItem): string {
    const status = this.statusOf(item);
    if (status === 'converted') return T.pine(this.dark);
    if (status === 'failed') return T.danger(this.dark);
    if (status === 'adopted') return T.slate(this.dark);
    return T.clayDeep(this.dark);
  }

  private statusSoft(item: InboxItem): string {
    const status = this.statusOf(item);
    if (status === 'converted') return T.pineSoft(this.dark);
    if (status === 'failed') return T.dangerSoft(this.dark);
    if (status === 'adopted') return T.slateSoft(this.dark);
    return T.claySoft(this.dark);
  }

  private open(item: InboxItem): void {
    if (item.ext === 'md' || item.ext === 'markdown' || item.ext === 'txt' ||
      item.ext === 'png' || item.ext === 'jpg' || item.ext === 'jpeg' || item.ext === 'gif' ||
      item.ext === 'webp' || item.ext === 'svg' || item.ext === 'pdf') {
      Nav.go('reader-file', item.path);
    } else {
      UI.toast(item.name + ' · ' + this.statusLabel(item) + (item.hint === undefined ? '' : ' · ' + item.hint));
    }
  }

  private iconOf(kind: string): string {
    if (kind === 'image') return 'eye';
    if (kind === 'media') return 'star';
    if (kind === 'office') return 'doc';
    if (kind === 'pdf') return 'file';
    if (kind === 'markdown' || kind === 'text') return 'note';
    return 'file';
  }

  private pad(n: number): string {
    return n < 10 ? '0' + n.toString() : n.toString();
  }

  private formatSize(size: number): string {
    if (size < 1024) return size.toString() + ' B';
    if (size < 1024 * 1024) return (size / 1024).toFixed(1) + ' KB';
    return (size / 1024 / 1024).toFixed(1) + ' MB';
  }

  private relative(iso: string): string {
    const time = Date.parse(iso);
    if (Number.isNaN(time)) return iso;
    const diff = Date.now() - time;
    if (diff < 60000) return '刚刚';
    if (diff < 3600000) return Math.floor(diff / 60000).toString() + ' 分钟前';
    if (diff < 86400000) return Math.floor(diff / 3600000).toString() + ' 小时前';
    return iso.substring(0, 10);
  }
}
