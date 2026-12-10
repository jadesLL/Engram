import { AppIcon } from '../components/AppIcon';
import { AppButton, AppInput, LoadingRow, EngramPanel, SectionLabel, UI } from '../components/Ui';
import { Nav } from '../app/Nav';
import { Repo } from '../data/Repo';
import { LocalStats, PageMeta } from '../data/Models';
import { Session } from '../data/Session';
import { FS, R, S, T } from '../theme/Tokens';

@Component
export struct HomeView {
  @Prop @Watch('onRefreshKey') refreshKey: string = '';
  @StorageProp('dark') dark: boolean = false;
  @StorageProp('syncState') @Watch('onSyncState') syncState: string = 'idle';
  @StorageProp('dataVersion') @Watch('onDataVersion') dataVersion: number = 0;
  @StorageProp('syncDetail') syncDetail: string = '';
  @State loading: boolean = true;
  @State pages: PageMeta[] = [];
  @StorageProp('statPages') statPages: number = 0;
  @StorageProp('statInbox') statInbox: number = 0;
  @StorageProp('statWords') statWords: number = 0;
  @State capture: string = '';
  @State sending: boolean = false;
  @State error: string = '';

  aboutToAppear(): void {
    void this.load();
  }

  onRefreshKey(): void {
    void this.load();
  }

  onSyncState(): void {
    void this.load();
  }

  onDataVersion(): void {
    void this.load();
  }

  async load(): Promise<void> {
    this.error = '';
    try {
      const pages = await Repo.listPages('');
      this.pages = pages.slice(0, 8);
      const stats = await Repo.stats();
      AppStorage.setOrCreate('statPages', stats.pages);
      AppStorage.setOrCreate('statInbox', stats.inbox);
      AppStorage.setOrCreate('statWords', stats.words);
    } catch (e) {
      this.error = e instanceof Error ? e.message : '加载失败';
    } finally {
      this.loading = false;
    }
  }

  build() {
    Scroll() {
      Column({ space: 18 }) {
        this.greeting()

        if (this.loading) {
          LoadingRow({ text: '正在读取知识库…' })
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
          this.statsRow(this.statPages, this.statInbox, this.statWords)
          this.captureBar()
          this.recentPages()
          this.quickLinks()
        }
        Column().height(20)
      }
      .width('100%')
      .padding({ left: S.lg, right: S.lg, top: S.lg })
    }
    .width('100%')
    .height('100%')
    .scrollBar(BarState.Off)
  }

  @Builder
  greeting(): void {
    Column({ space: 6 }) {
      Text(this.todayLabel())
        .fontSize(FS.caption)
        .fontWeight(650)
        .letterSpacing(1.6)
        .fontColor(T.ink3(this.dark))
      Text(this.greetingText())
        .fontSize(25)
        .fontWeight(650)
        .fontColor(T.ink(this.dark))
        .letterSpacing(-0.4)
      Text(this.subline())
        .fontSize(FS.small)
        .fontColor(T.ink2(this.dark))
        .lineHeight(19)
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
  }

  @Builder
  statsRow(pages: number, inbox: number, words: number): void {
    Row({ space: 8 }) {
      this.statCard('页面', pages.toString(), 'book')
      this.statCard('收集箱', inbox.toString(), 'inbox')
      this.statCard('字数', this.formatCount(words), 'note')
    }
    .width('100%')
  }

  @Builder
  statCard(label: string, value: string, icon: string): void {
    Column({ space: 6 }) {
      Row({ space: 5 }) {
        AppIcon({ name: icon, iconSize: 14, color: T.ink3(this.dark), weight: 1.6 })
        Text(label)
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
      }
      .width('100%')
      Text(value)
        .fontSize(23)
        .fontWeight(650)
        .fontColor(T.ink(this.dark))
        .fontFamily('monospace')
    }
    .alignItems(HorizontalAlign.Start)
    .layoutWeight(1)
    .padding({ left: 12, right: 12, top: 10, bottom: 12 })
    .backgroundColor(T.pane(this.dark))
    .borderRadius(R.card)
    .border({ width: 1, color: T.rule(this.dark) })
  }

  @Builder
  captureBar(): void {
    Column({ space: 8 }) {
      Row({ space: 8 }) {
        Text('>')
          .fontSize(15)
          .fontWeight(700)
          .fontColor(T.clay(this.dark))
          .fontFamily('monospace')
        TextInput({ placeholder: '记个想法…', text: this.capture })
          .fontSize(FS.body)
          .fontColor(T.ink(this.dark))
          .placeholderColor(T.ink3(this.dark))
          .caretColor(T.clay(this.dark))
          .backgroundColor('rgba(0,0,0,0)')
          .borderRadius(0)
          .padding(0)
          .layoutWeight(1)
          .height(36)
          .enterKeyType(EnterKeyType.Send)
          .onChange((value: string): void => { this.capture = value; })
          .onSubmit((): void => { void this.send(); })
        Row() {
          if (this.sending) {
            LoadingProgress().width(18).height(18).color(T.clay(this.dark))
          } else {
            AppIcon({ name: 'send', iconSize: 18, color: this.capture.trim() === '' ? T.ink3(this.dark) : T.clayDeep(this.dark) })
          }
        }
        .width(34).height(32)
        .justifyContent(FlexAlign.Center)
        .borderRadius(7)
        .onClick((): void => { void this.send(); })
      }
      .width('100%')

      Row({ space: 8 }) {
        Text('保存到收集箱，稍后再整理')
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
        Blank()
        Text('Enter 发送')
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
      }
      .width('100%')
    }
    .padding({ left: 12, right: 8, top: 8, bottom: 8 })
    .backgroundColor(T.composer(this.dark))
    .borderRadius(R.card)
    .border({ width: 1, color: T.rule(this.dark) })
    .width('100%')
  }

  @Builder
  recentPages(): void {
    Column({ space: 6 }) {
      Row() {
        SectionLabel({ text: '最近更新' })
        Blank()
        Text('全部')
          .fontSize(FS.small)
          .fontColor(T.ink3(this.dark))
          .onClick((): void => Nav.tab('library'))
      }
      .width('100%')
      if (this.pages.length === 0) {
        EngramPanel({ pad: 18 }) {
          Column({ space: 6 }) {
            Text('还没有页面')
              .fontSize(FS.body)
              .fontWeight(600)
              .fontColor(T.ink(this.dark))
            Text('在知识库新建一页，或到收集箱记下第一个想法。')
              .fontSize(FS.small)
              .fontColor(T.ink3(this.dark))
          }
          .alignItems(HorizontalAlign.Start)
          .width('100%')
        }
      } else {
        Column() {
          ForEach(this.pages, (page: PageMeta, index: number) => {
            Column() {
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
                  Text(page.path + '  ·  ' + this.relative(page.updated_at))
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
              .padding({ left: 12, right: 10, top: 9, bottom: 9 })
              .onClick((): void => Nav.openPage(page.id))
              if (index < this.pages.length - 1) {
                Divider().color(T.rule(this.dark)).strokeWidth(1).margin({ left: 28 })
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
  quickLinks(): void {
    Column({ space: 6 }) {
      SectionLabel({ text: '去往' })
      Row({ space: 8 }) {
        this.quickCard('搜索', '全库检索', 'search', (): void => Nav.tab('search'))
        this.quickCard('图谱', '关系网络', 'graph', (): void => Nav.tab('graph'))
        this.quickCard('Agent', '对话与自动化', 'agent', (): void => Nav.tab('agent'))
      }
      .width('100%')
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
  }

  @Builder
  quickCard(title: string, detail: string, icon: string, action: () => void): void {
    Column({ space: 5 }) {
      AppIcon({ name: icon, iconSize: 19, color: T.ink2(this.dark) })
      Text(title)
        .fontSize(FS.body)
        .fontWeight(600)
        .fontColor(T.ink(this.dark))
      Text(detail)
        .fontSize(FS.caption)
        .fontColor(T.ink3(this.dark))
    }
    .alignItems(HorizontalAlign.Start)
    .layoutWeight(1)
    .padding(12)
    .backgroundColor(T.pane(this.dark))
    .borderRadius(R.card)
    .border({ width: 1, color: T.rule(this.dark) })
    .onClick(action)
  }

  private async send(): Promise<void> {
    const text = this.capture.trim();
    if (text === '' || this.sending) return;
    this.sending = true;
    try {
      const stamp = new Date();
      const name = '想法-' + stamp.getFullYear().toString() +
        this.pad(stamp.getMonth() + 1) + this.pad(stamp.getDate()) + '-' +
        this.pad(stamp.getHours()) + this.pad(stamp.getMinutes());
      await Repo.saveInboxText(name, text);
      this.capture = '';
      UI.toast('已记到收集箱');
      void this.load();
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '保存失败');
    } finally {
      this.sending = false;
    }
  }

  private pad(n: number): string {
    return n < 10 ? '0' + n.toString() : n.toString();
  }

  private greetingText(): string {
    const hour = new Date().getHours();
    if (hour < 6) return '夜深了';
    if (hour < 12) return '早上好';
    if (hour < 18) return '下午好';
    return '晚上好';
  }

  private subline(): string {
    if (Session.instance.isLocal()) return '本机知识库 · 离线可用';
    if (Session.instance.isMember()) return '成员端 · 与中枢同步';
    return '已连接 ' + Session.instance.hubName;
  }

  private todayLabel(): string {
    const d = new Date();
    const week = ['日', '一', '二', '三', '四', '五', '六'];
    return d.getFullYear().toString() + '年' + (d.getMonth() + 1).toString() + '月' +
      d.getDate().toString() + '日 · 星期' + week[d.getDay()];
  }

  private relative(iso: string): string {
    const time = Date.parse(iso);
    if (Number.isNaN(time)) return iso;
    const diff = Date.now() - time;
    if (diff < 60000) return '刚刚';
    if (diff < 3600000) return Math.floor(diff / 60000).toString() + ' 分钟前';
    if (diff < 86400000) return Math.floor(diff / 3600000).toString() + ' 小时前';
    if (diff < 86400000 * 7) return Math.floor(diff / 86400000).toString() + ' 天前';
    return iso.substring(0, 10);
  }

  private formatCount(n: number): string {
    if (n >= 10000) return (n / 10000).toFixed(1) + '万';
    return n.toString();
  }
}
