import { AppIcon } from '../components/AppIcon';
import { EngramPanel, LoadingRow, SectionLabel } from '../components/Ui';
import { Nav } from '../app/Nav';
import { Repo } from '../data/Repo';
import { PageMeta } from '../data/Models';
import { FS, R, S, T } from '../theme/Tokens';

interface TypeCount {
  type: string;
  label: string;
  count: number;
}

@Component
export struct GraphView {
  @StorageProp('dark') dark: boolean = false;
  @State loading: boolean = true;
  @State pages: PageMeta[] = [];
  @State error: string = '';

  aboutToAppear(): void {
    void this.load();
  }

  async load(): Promise<void> {
    this.loading = true;
    try {
      this.pages = await Repo.listPages('');
    } catch (e) {
      this.error = e instanceof Error ? e.message : '图谱数据加载失败';
    } finally {
      this.loading = false;
    }
  }

  build() {
    Scroll() {
      Column({ space: 16 }) {
        Column({ space: 4 }) {
          Text('关系图谱')
            .fontSize(25)
            .fontWeight(650)
            .fontColor(T.ink(this.dark))
          Text('概念、实体与引用关系')
            .fontSize(FS.small)
            .fontColor(T.ink2(this.dark))
        }
        .alignItems(HorizontalAlign.Start)
        .width('100%')

        if (this.loading) {
          LoadingRow({ text: '正在整理关系…' })
        } else if (this.error !== '') {
          Text(this.error)
            .fontSize(FS.small).fontColor(T.danger(this.dark)).padding(S.lg)
        } else {
          Row({ space: 8 }) {
            this.summary('页面', this.pages.length.toString(), 'book')
            this.summary('类型', this.typeCounts().length.toString(), 'tag')
            this.summary('引用', this.linkCount().toString(), 'link')
          }
          .width('100%')

          EngramPanel({ pad: 18 }) {
            Column({ space: 12 }) {
              Row({ space: 8 }) {
                AppIcon({ name: 'graph', iconSize: 20, color: T.clay(this.dark), weight: 1.6 })
                Text('图谱视图正在接入')
                  .fontSize(FS.bodyLg)
                  .fontWeight(600)
                  .fontColor(T.ink(this.dark))
              }
              Text('当前版本先提供类型分布与引用统计；力导向画布和页面间跳转会在后续迭代补上。')
                .fontSize(FS.small)
                .fontColor(T.ink3(this.dark))
                .lineHeight(20)
            }
            .alignItems(HorizontalAlign.Start)
            .width('100%')
          }

          Column({ space: 6 }) {
            SectionLabel({ text: '类型分布' })
            Column() {
              ForEach(this.typeCounts(), (item: TypeCount, index: number) => {
                Column() {
                  Row({ space: 10 }) {
                    Column()
                      .width(7).height(7).borderRadius(4)
                      .backgroundColor(T.badgeColor(item.type, this.dark))
                    Text(item.label)
                      .fontSize(FS.body)
                      .fontColor(T.ink(this.dark))
                      .layoutWeight(1)
                    Text(item.count.toString())
                      .fontSize(FS.small)
                      .fontColor(T.ink3(this.dark))
                      .fontFamily('monospace')
                  }
                  .width('100%')
                  .padding({ left: 12, right: 12, top: 10, bottom: 10 })
                  if (index < this.typeCounts().length - 1) {
                    Divider().color(T.rule(this.dark)).strokeWidth(1).margin({ left: 30 })
                  }
                }
              }, (item: TypeCount): string => item.type)
            }
            .backgroundColor(T.pane(this.dark))
            .borderRadius(R.card)
            .border({ width: 1, color: T.rule(this.dark) })
            .width('100%')
          }
          .alignItems(HorizontalAlign.Start)
          .width('100%')

          Text('去知识库浏览页面')
            .fontSize(FS.body)
            .fontWeight(600)
            .fontColor(T.clayDeep(this.dark))
            .padding({ top: 4 })
            .onClick((): void => Nav.tab('library'))
        }
        Column().height(24)
      }
      .width('100%')
      .padding({ left: S.lg, right: S.lg, top: S.lg })
    }
    .width('100%')
    .height('100%')
    .scrollBar(BarState.Off)
  }

  @Builder
  summary(label: string, value: string, icon: string): void {
    Column({ space: 5 }) {
      Row({ space: 5 }) {
        AppIcon({ name: icon, iconSize: 14, color: T.ink3(this.dark), weight: 1.6 })
        Text(label).fontSize(FS.caption).fontColor(T.ink3(this.dark))
      }
      Text(value)
        .fontSize(22).fontWeight(650).fontColor(T.ink(this.dark)).fontFamily('monospace')
    }
    .alignItems(HorizontalAlign.Start)
    .layoutWeight(1)
    .padding(11)
    .backgroundColor(T.pane(this.dark))
    .borderRadius(R.card)
    .border({ width: 1, color: T.rule(this.dark) })
  }

  private typeCounts(): TypeCount[] {
    const map = new Map<string, number>();
    for (const page of this.pages) {
      const key = page.type === '' ? 'note' : page.type;
      const prev = map.get(key);
      map.set(key, prev === undefined ? 1 : prev + 1);
    }
    const out: TypeCount[] = [];
    map.forEach((count: number, type: string): void => {
      out.push({ type: type, label: this.typeLabel(type), count: count });
    });
    out.sort((a: TypeCount, b: TypeCount): number => b.count - a.count);
    return out;
  }

  private linkCount(): number {
    let n = 0;
    for (const page of this.pages) {
      const matches = page.summary.match(/\[\[/g);
      if (matches !== null) n += matches.length;
    }
    return n;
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
}
