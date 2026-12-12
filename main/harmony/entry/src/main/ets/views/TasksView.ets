import { pasteboard } from '@kit.BasicServicesKit';
import { AppIcon } from '../components/AppIcon';
import { AppButton, EmptyState, LoadingRow, SectionLabel, UI } from '../components/Ui';
import { SegmentedTabs, SegmentOption, SheetOverlay } from '../components/SheetOverlay';
import { Nav } from '../app/Nav';
import { Repo } from '../data/Repo';
import { PageMeta, TaskBoardAnswer, TaskBoardState, TaskCard, TaskGroup } from '../data/Models';
import { FS, R, S, T } from '../theme/Tokens';

interface TaskFilter {
  key: string;
  label: string;
}

interface RawTaskCard {
  text?: string;
  task?: string;
  title?: string;
  owner?: string;
  when?: string;
  time?: string;
  source?: string;
  from?: string;
  date?: string;
  kind?: string;
  repeat?: string;
  customer?: string;
  team?: string;
}

interface RawTaskGroup {
  title?: string;
  name?: string;
  cards?: RawTaskCard[];
}

interface RawTaskAnswer {
  version?: number;
  summary?: string;
  groups?: RawTaskGroup[];
  gaps?: string[];
}

interface MonthCell {
  date: string;
  day: number;
  inMonth: boolean;
  weekend: boolean;
}

interface FacetOption {
  key: string;
  label: string;
}

interface WeekBuckets {
  overdue: TaskCard[];
  periodic: TaskCard[];
  later: TaskCard[];
}

const VIEW_OPTIONS: SegmentOption[] = [
  { key: 'list', label: '列表' },
  { key: 'week', label: '周' },
  { key: 'month', label: '月' }
];

const FILTERS: TaskFilter[] = [
  { key: 'all', label: '全部' },
  { key: '客户与项目', label: '客户与项目' },
  { key: '团队与例行', label: '团队与例行' },
  { key: '时间待定或逾期', label: '待定/逾期' }
];

@Component
export struct TasksView {
  @StorageProp('dark') dark: boolean = false;
  @StorageProp('authMode') mode: string = 'local';
  @State loading: boolean = true;
  @State error: string = '';
  @State answer: string = '';
  @State completedKeys: string[] = [];
  @State board: TaskBoardAnswer | null = null;
  @State stale: boolean = false;
  @State running: boolean = false;
  @State updatedAt: string = '';
  @State filter: string = 'all';
  @State showCompleted: boolean = false;
  @State busyKey: string = '';
  @State viewMode: string = 'list';
  @State weekAnchor: string = '';
  @State monthKey: string = '';
  @State selectedDate: string = '';
  @State ownerFilter: string = '';
  @State customerFilter: string = '';
  @State teamFilter: string = '';
  @State showFilters: boolean = false;
  private timer: number = -1;

  aboutToAppear(): void {
    this.weekAnchor = this.today();
    this.monthKey = this.today().substring(0, 7);
    this.selectedDate = this.today();
    void this.load();
  }

  aboutToDisappear(): void {
    this.stopPoll();
  }

  async load(): Promise<void> {
    if (this.mode === 'local') {
      this.loading = false;
      return;
    }
    this.loading = true;
    this.error = '';
    try {
      const state: TaskBoardState = await Repo.session.hub.tasksBoard();
      this.applyState(state);
    } catch (e) {
      this.error = e instanceof Error ? e.message : '任务看板加载失败';
    } finally {
      this.loading = false;
    }
  }

  private applyState(state: TaskBoardState): void {
    this.answer = state.answer;
    this.completedKeys = state.completedTaskKeys;
    this.stale = state.stale;
    this.updatedAt = state.updatedAt;
    this.running = state.runStatus === 'running' || state.runStatus === 'queued' ||
      state.status === 'running' || state.status === 'queued';
    this.board = this.parseBoard(state.answer);
    if (this.running) this.startPoll();
    else this.stopPoll();
  }

  private startPoll(): void {
    if (this.timer >= 0) return;
    this.timer = setInterval((): void => {
      void this.poll();
    }, 3000);
  }

  private stopPoll(): void {
    if (this.timer >= 0) {
      clearInterval(this.timer);
      this.timer = -1;
    }
  }

  private async poll(): Promise<void> {
    try {
      const state = await Repo.session.hub.tasksBoard();
      this.applyState(state);
    } catch (e) {
      // 轮询失败保留现有看板
    }
  }

  build() {
    Stack({ alignContent: Alignment.TopStart }) {
    if (this.mode === 'local') {
      Column() {
        EmptyState({
          icon: 'list',
          title: '任务看板由中枢生成',
          detail: '绑定中枢后，内置 Agent 会从原始资料里整理出可勾选的任务清单。'
        })
        Row() {
          AppButton({
            label: '前往设置绑定中枢',
            kind: 'secondary',
            onTap: (): void => Nav.tab('settings')
          })
        }
        .width('100%')
        .justifyContent(FlexAlign.Center)
      }
      .width('100%')
      .height('100%')
      .justifyContent(FlexAlign.Center)
    } else {
    Column() {
      Scroll() {
        Column({ space: 14 }) {
          Row() {
            Column({ space: 4 }) {
              Text('任务看板')
                .fontSize(25)
                .fontWeight(650)
                .fontColor(T.ink(this.dark))
              Text(this.subtitle())
                .fontSize(FS.small)
                .fontColor(T.ink2(this.dark))
            }
            .alignItems(HorizontalAlign.Start)
            .layoutWeight(1)
            AppButton({
              label: this.running ? '生成中…' : '刷新',
              icon: 'refresh',
              kind: 'secondary',
              disabled: this.running,
              onTap: (): void => { void this.refresh(); }
            })
          }
          .width('100%')

          if (this.loading) {
            LoadingRow({ text: '正在读取任务看板…' })
          } else if (this.error !== '') {
            Text(this.error)
              .fontSize(FS.small)
              .fontColor(T.danger(this.dark))
              .backgroundColor(T.dangerSoft(this.dark))
              .borderRadius(R.control)
              .padding(S.sm)
              .width('100%')
          } else if (this.board === null) {
            EmptyState({
              icon: 'list',
              title: '还没有任务清单',
              detail: '点「刷新」让 Agent 从最近的原始资料里整理一版。'
            })
          } else {
            if (this.running) {
              Row({ space: 8 }) {
                LoadingProgress().width(16).height(16).color(T.clay(this.dark))
                Text('Agent 正在整理最新资料，完成后自动更新')
                  .fontSize(FS.caption)
                  .fontColor(T.clayDeep(this.dark))
                  .layoutWeight(1)
              }
              .width('100%')
              .padding(S.sm)
              .backgroundColor(T.claySoft(this.dark))
              .borderRadius(R.control)
            }
            if (this.board.summary !== '') {
              Text(this.board.summary)
                .fontSize(FS.body)
                .fontColor(T.ink2(this.dark))
                .lineHeight(21)
                .width('100%')
                .padding(12)
                .backgroundColor(T.pane(this.dark))
                .borderRadius(R.card)
                .border({ width: 1, color: T.rule(this.dark) })
            }

            this.viewBar()

            if (this.viewMode === 'list') {
            Row({ space: 6 }) {
              ForEach(FILTERS, (opt: TaskFilter) => {
                Text(opt.label)
                  .fontSize(FS.small)
                  .fontWeight(this.filter === opt.key ? 650 : 500)
                  .fontColor(this.filter === opt.key ? T.ink(this.dark) : T.ink3(this.dark))
                  .backgroundColor(this.filter === opt.key ? T.pane(this.dark) : T.track(this.dark))
                  .borderRadius(R.pill)
                  .padding({ left: 10, right: 10, top: 5, bottom: 5 })
                  .onClick((): void => { this.filter = opt.key; })
              }, (opt: TaskFilter): string => opt.key)
            }
            .width('100%')

            ForEach(this.visibleGroups(), (group: TaskGroup) => {
              Column({ space: 8 }) {
                Row({ space: 6 }) {
                  SectionLabel({ text: group.title })
                  Text(this.groupCount(group).toString())
                    .fontSize(FS.caption)
                    .fontColor(T.ink3(this.dark))
                    .fontFamily('monospace')
                }
                .width('100%')
                Column() {
                  ForEach(this.visibleCards(group), (card: TaskCard, index: number) => {
                    this.cardRow(card, index, this.visibleCards(group).length)
                  }, (card: TaskCard): string => this.keyOf(card) + ':' + this.completedOf(card).toString())
                }
                .backgroundColor(T.pane(this.dark))
                .borderRadius(R.card)
                .border({ width: 1, color: T.rule(this.dark) })
                .width('100%')
              }
              .alignItems(HorizontalAlign.Start)
              .width('100%')
            }, (group: TaskGroup): string => group.title)

            if (this.board.gaps.length > 0) {
              Column({ space: 6 }) {
                SectionLabel({ text: '资料缺口' })
                Column({ space: 5 }) {
                  ForEach(this.board.gaps, (gap: string) => {
                    Row({ space: 6 }) {
                      Text('·').fontSize(FS.small).fontColor(T.warn(this.dark))
                      Text(gap)
                        .fontSize(FS.small)
                        .fontColor(T.ink2(this.dark))
                        .lineHeight(19)
                        .layoutWeight(1)
                    }
                    .alignItems(VerticalAlign.Top)
                    .width('100%')
                  }, (gap: string): string => gap)
                }
                .width('100%')
                .padding(12)
                .backgroundColor(T.warnSoft(this.dark))
                .borderRadius(R.card)
              }
              .alignItems(HorizontalAlign.Start)
              .width('100%')
            }

            Row({ space: 8 }) {
              Text(this.showCompleted ? '隐藏已完成' : '显示已完成')
                .fontSize(FS.small)
                .fontWeight(600)
                .fontColor(T.clayDeep(this.dark))
                .onClick((): void => { this.showCompleted = !this.showCompleted; })
              Blank()
              if (this.updatedAt !== '') {
                Text('更新于 ' + this.relative(this.updatedAt))
                  .fontSize(FS.caption)
                  .fontColor(T.ink3(this.dark))
              }
            }
            .width('100%')
            .padding({ top: 2 })
            } else if (this.viewMode === 'week') {
              this.weekView()
            } else {
              this.monthView()
            }
          }
          Column().height(8)
        }
        .width('100%')
        .padding({ left: S.lg, right: S.lg, top: S.sm })
      }
      .layoutWeight(1)
      .width('100%')
      .align(Alignment.Top)
      .scrollBar(BarState.Off)
    }
    .width('100%')
    .height('100%')
    }
    if (this.showFilters) {
      this.filterSheet()
    }
    }
    .width('100%')
    .height('100%')
  }

  @Builder
  viewBar(): void {
    Column({ space: 6 }) {
      Row({ space: 8 }) {
        Column() {
          SegmentedTabs({
            options: VIEW_OPTIONS,
            active: this.viewMode,
            onSelect: (key: string): void => { this.viewMode = key; }
          })
        }
        .layoutWeight(1)
        Text(this.activeFacetCount() > 0 ? '筛选 ' + this.activeFacetCount().toString() : '筛选')
          .fontSize(FS.caption)
          .fontColor(this.activeFacetCount() > 0 ? T.clayDeep(this.dark) : T.ink3(this.dark))
          .onClick((): void => { this.showFilters = true; })
        Text('复制')
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
          .onClick((): void => { void this.copyBoard(); })
      }
      .width('100%')

      if (this.viewMode === 'week') {
        Row({ space: 8 }) {
          this.navButton('‹', (): void => this.shiftWeek(-1))
          Text(this.weekLabel())
            .fontSize(FS.small)
            .fontWeight(600)
            .fontColor(T.ink(this.dark))
            .layoutWeight(1)
            .textAlign(TextAlign.Center)
          this.navButton('›', (): void => this.shiftWeek(1))
          Text('本周')
            .fontSize(FS.caption)
            .fontColor(T.clayDeep(this.dark))
            .onClick((): void => {
              this.weekAnchor = this.today();
            })
        }
        .width('100%')
      } else if (this.viewMode === 'month') {
        Row({ space: 8 }) {
          this.navButton('‹', (): void => this.shiftMonth(-1))
          Text(this.monthLabel())
            .fontSize(FS.small)
            .fontWeight(600)
            .fontColor(T.ink(this.dark))
            .layoutWeight(1)
            .textAlign(TextAlign.Center)
          this.navButton('›', (): void => this.shiftMonth(1))
          Text('本月')
            .fontSize(FS.caption)
            .fontColor(T.clayDeep(this.dark))
            .onClick((): void => {
              const now = this.today();
              this.monthKey = now.substring(0, 7);
              this.selectedDate = now;
            })
        }
        .width('100%')
      }

      if (this.activeFacetCount() > 0) {
        Row({ space: 6 }) {
          if (this.ownerFilter !== '') {
            this.facetChip('负责人：' + this.ownerFilter, (): void => { this.ownerFilter = ''; })
          }
          if (this.customerFilter !== '') {
            this.facetChip('客户：' + this.customerFilter, (): void => { this.customerFilter = ''; })
          }
          if (this.teamFilter !== '') {
            this.facetChip('团队：' + this.teamFilter, (): void => { this.teamFilter = ''; })
          }
        }
        .width('100%')
      }
    }
    .width('100%')
  }

  @Builder
  navButton(label: string, action: () => void): void {
    Text(label)
      .fontSize(18)
      .fontColor(T.ink2(this.dark))
      .width(28).height(28)
      .textAlign(TextAlign.Center)
      .backgroundColor(T.track(this.dark))
      .borderRadius(7)
      .onClick((): void => action())
  }

  @Builder
  facetChip(label: string, clear: () => void): void {
    Row({ space: 4 }) {
      Text(label).fontSize(10).fontColor(T.clayDeep(this.dark)).maxLines(1)
      Text('×').fontSize(11).fontColor(T.ink3(this.dark))
    }
    .padding({ left: 7, right: 5, top: 3, bottom: 3 })
    .backgroundColor(T.claySoft(this.dark))
    .borderRadius(R.pill)
    .onClick((): void => clear())
  }

  @Builder
  weekView(): void {
    Scroll() {
      Row({ space: 10 }) {
        ForEach(this.weekDates(), (date: string) => {
          this.weekColumn(date)
        }, (date: string): string => date)
        this.bucketColumn('已逾期', this.weekBuckets().overdue, true)
        this.bucketColumn('周期 · 例行', this.weekBuckets().periodic, false)
        this.bucketColumn('其他时间', this.weekBuckets().later, false)
        Column().width(4)
      }
      .alignItems(VerticalAlign.Top)
      .padding({ bottom: 6 })
    }
    .scrollable(ScrollDirection.Horizontal)
    .scrollBar(BarState.Off)
    .width('100%')
  }

  @Builder
  weekColumn(date: string): void {
    Column({ space: 6 }) {
      Row({ space: 6 }) {
        Text(this.dayLabel(date))
          .fontSize(FS.caption)
          .fontWeight(650)
          .fontColor(date === this.today() ? T.clayDeep(this.dark) : T.ink2(this.dark))
          .layoutWeight(1)
        Text(this.cardsForDate(date).length.toString())
          .fontSize(10)
          .fontColor(T.ink3(this.dark))
      }
      .width('100%')
      if (this.cardsForDate(date).length === 0) {
        Text('本日暂无')
          .fontSize(10)
          .fontColor(T.ink3(this.dark))
          .padding({ top: 6, bottom: 6 })
      }
      ForEach(this.cardsForDate(date), (card: TaskCard) => {
        this.compactTaskCard(card)
      }, (card: TaskCard): string => this.keyOf(card) + ':' + this.completedOf(card).toString())
    }
    .width(216)
    .padding(8)
    .backgroundColor(date === this.today() ? T.claySoft(this.dark) : T.pane(this.dark))
    .borderRadius(R.card)
    .border({ width: 1, color: date === this.today() ? T.clay(this.dark) : T.rule(this.dark) })
  }

  @Builder
  bucketColumn(title: string, cards: TaskCard[], danger: boolean): void {
    Column({ space: 6 }) {
      Row({ space: 6 }) {
        Text(title)
          .fontSize(FS.caption)
          .fontWeight(650)
          .fontColor(danger ? T.danger(this.dark) : T.ink2(this.dark))
          .layoutWeight(1)
        Text(cards.length.toString())
          .fontSize(10)
          .fontColor(T.ink3(this.dark))
      }
      .width('100%')
      if (cards.length === 0) {
        Text('暂无')
          .fontSize(10)
          .fontColor(T.ink3(this.dark))
          .padding({ top: 6, bottom: 6 })
      }
      ForEach(cards, (card: TaskCard) => {
        this.compactTaskCard(card)
      }, (card: TaskCard): string => this.keyOf(card) + ':' + this.completedOf(card).toString())
    }
    .width(216)
    .padding(8)
    .backgroundColor(T.pane(this.dark))
    .borderRadius(R.card)
    .border({ width: 1, color: T.rule(this.dark) })
  }

  @Builder
  compactTaskCard(card: TaskCard): void {
    Column({ space: 4 }) {
      Row({ space: 6 }) {
        Row() {
          if (this.completedOf(card)) {
            AppIcon({ name: 'check', iconSize: 10, color: T.pine(this.dark), weight: 2.2 })
          }
        }
        .width(16).height(16)
        .borderRadius(8)
        .justifyContent(FlexAlign.Center)
        .border({ width: 1.2, color: this.completedOf(card) ? T.pine(this.dark) : T.rule2(this.dark) })
        .backgroundColor(this.completedOf(card) ? T.pineSoft(this.dark) : 'rgba(0,0,0,0)')
        .onClick((): void => { void this.toggle(card); })
        Text(card.text)
          .fontSize(FS.small)
          .fontColor(this.completedOf(card) ? T.ink3(this.dark) : T.ink(this.dark))
          .decoration({ type: this.completedOf(card) ? TextDecorationType.LineThrough : TextDecorationType.None })
          .lineHeight(18)
          .maxLines(4)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .layoutWeight(1)
      }
      .alignItems(VerticalAlign.Top)
      .width('100%')
      if (card.owner !== '' || card.when !== '') {
        Row({ space: 4 }) {
          if (card.owner !== '') {
            Text(card.owner)
              .fontSize(9)
              .fontColor(T.ink2(this.dark))
              .backgroundColor(T.track(this.dark))
              .borderRadius(R.pill)
              .padding({ left: 4, right: 4, top: 1, bottom: 1 })
          }
          if (card.when !== '') {
            Text(card.when)
              .fontSize(9)
              .fontColor(this.overdue(card) ? T.danger(this.dark) : T.ink3(this.dark))
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
          }
        }
        .width('100%')
      }
    }
    .width('100%')
    .padding(6)
    .backgroundColor(this.completedOf(card) ? 'rgba(0,0,0,0)' : T.track(this.dark))
    .borderRadius(R.control)
    .onClick((): void => { void this.openSource(card); })
  }

  @Builder
  monthView(): void {
    Column({ space: 8 }) {
      Row() {
        ForEach(['一', '二', '三', '四', '五', '六', '日'], (label: string) => {
          Text(label)
            .fontSize(10)
            .fontColor(T.ink3(this.dark))
            .layoutWeight(1)
            .textAlign(TextAlign.Center)
        }, (label: string): string => label)
      }
      .width('100%')

      Grid() {
        ForEach(this.monthCells(), (cell: MonthCell) => {
          GridItem() {
            Column({ space: 2 }) {
              Text(cell.day.toString())
                .fontSize(FS.caption)
                .fontWeight(cell.date === this.today() ? 700 : 500)
                .fontColor(cell.inMonth ? (cell.weekend ? T.ink2(this.dark) : T.ink(this.dark)) : T.ink3(this.dark))
              if (this.cardsForDate(cell.date).length > 0) {
                Text(this.firstTaskLabel(cell.date))
                  .fontSize(8)
                  .fontColor(this.hasOverdueOn(cell.date) ? T.danger(this.dark) : T.clayDeep(this.dark))
                  .maxLines(1)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
                  .width('100%')
                  .textAlign(TextAlign.Center)
                Text(this.cardsForDate(cell.date).length.toString() + ' 项')
                  .fontSize(8)
                  .fontColor(T.ink3(this.dark))
              }
            }
            .width('100%')
            .height(58)
            .justifyContent(FlexAlign.Center)
            .backgroundColor(this.selectedDate === cell.date ? T.claySoft(this.dark) : 'rgba(0,0,0,0)')
            .borderRadius(7)
            .border({
              width: cell.date === this.today() || this.selectedDate === cell.date ? 1 : 0,
              color: this.selectedDate === cell.date ? T.clay(this.dark) : T.rule2(this.dark)
            })
            .onClick((): void => {
              this.selectedDate = cell.date;
              if (!cell.inMonth) this.monthKey = cell.date.substring(0, 7);
            })
          }
        }, (cell: MonthCell): string => cell.date)
      }
      .columnsTemplate('1fr 1fr 1fr 1fr 1fr 1fr 1fr')
      .columnsGap(3)
      .rowsGap(3)
      .height(6 * 58 + 5 * 3)
      .width('100%')

      Row({ space: 6 }) {
        Text(this.dayLabel(this.selectedDate))
          .fontSize(FS.small)
          .fontWeight(650)
          .fontColor(T.ink(this.dark))
          .layoutWeight(1)
        Text(this.cardsForDate(this.selectedDate).length.toString() + ' 项')
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
      }
      .width('100%')
      .padding({ top: 4 })
      if (this.cardsForDate(this.selectedDate).length === 0) {
        Text('这天没有安排')
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
          .width('100%')
          .padding({ top: 4, bottom: 4 })
      } else {
        Column() {
          ForEach(this.cardsForDate(this.selectedDate), (card: TaskCard, index: number) => {
            this.cardRow(card, index, this.cardsForDate(this.selectedDate).length)
          }, (card: TaskCard): string => this.keyOf(card) + ':' + this.completedOf(card).toString())
        }
        .backgroundColor(T.pane(this.dark))
        .borderRadius(R.card)
        .border({ width: 1, color: T.rule(this.dark) })
        .width('100%')
      }

      if (this.monthBuckets().overdue.length > 0) {
        this.bucketList('月外逾期', this.monthBuckets().overdue, true)
      }
      if (this.monthBuckets().periodic.length > 0) {
        this.bucketList('周期 · 例行', this.monthBuckets().periodic, false)
      }
      if (this.monthBuckets().later.length > 0) {
        this.bucketList('其他时间', this.monthBuckets().later, false)
      }
    }
    .width('100%')
  }

  @Builder
  bucketList(title: string, cards: TaskCard[], danger: boolean): void {
    Column({ space: 6 }) {
      Row({ space: 6 }) {
        SectionLabel({ text: title })
        Text(cards.length.toString())
          .fontSize(FS.caption)
          .fontColor(danger ? T.danger(this.dark) : T.ink3(this.dark))
      }
      .width('100%')
      Column() {
        ForEach(cards, (card: TaskCard, index: number) => {
          this.cardRow(card, index, cards.length)
        }, (card: TaskCard): string => this.keyOf(card) + ':' + this.completedOf(card).toString())
      }
      .backgroundColor(T.pane(this.dark))
      .borderRadius(R.card)
      .border({ width: 1, color: T.rule(this.dark) })
      .width('100%')
    }
    .width('100%')
  }

  @Builder
  filterSheet(): void {
    SheetOverlay({
      title: '筛选任务',
      onClose: (): void => { this.showFilters = false; }
    }) {
      Column({ space: 12 }) {
        Text('负责人')
          .fontSize(FS.caption)
          .fontWeight(650)
          .fontColor(T.ink3(this.dark))
          .width('100%')
        Column({ space: 2 }) {
          ForEach(this.owners(), (option: FacetOption) => {
            this.filterRow(option.label, this.ownerFilter === option.key, (): void => {
              this.ownerFilter = option.key;
            })
          }, (option: FacetOption): string => 'owner:' + option.key)
        }
        .width('100%')

        Text('客户')
          .fontSize(FS.caption)
          .fontWeight(650)
          .fontColor(T.ink3(this.dark))
          .width('100%')
        Column({ space: 2 }) {
          ForEach(this.customers(), (option: FacetOption) => {
            this.filterRow(option.label, this.customerFilter === option.key, (): void => {
              this.customerFilter = option.key;
            })
          }, (option: FacetOption): string => 'customer:' + option.key)
        }
        .width('100%')

        Text('团队')
          .fontSize(FS.caption)
          .fontWeight(650)
          .fontColor(T.ink3(this.dark))
          .width('100%')
        Column({ space: 2 }) {
          ForEach(this.teams(), (option: FacetOption) => {
            this.filterRow(option.label, this.teamFilter === option.key, (): void => {
              this.teamFilter = option.key;
            })
          }, (option: FacetOption): string => 'team:' + option.key)
        }
        .width('100%')

        Row({ space: 8 }) {
          AppButton({
            label: '清除筛选',
            kind: 'secondary',
            onTap: (): void => {
              this.ownerFilter = '';
              this.customerFilter = '';
              this.teamFilter = '';
            }
          })
          AppButton({
            label: '完成',
            kind: 'primary',
            onTap: (): void => { this.showFilters = false; }
          })
        }
        .width('100%')
        .justifyContent(FlexAlign.End)
        Column().height(6)
      }
      .width('100%')
    }
  }

  @Builder
  filterRow(label: string, selected: boolean, action: () => void): void {
    Row({ space: 8 }) {
      Row() {
        if (selected) {
          AppIcon({ name: 'check', iconSize: 12, color: T.onAction(this.dark), weight: 2.2 })
        }
      }
      .width(20).height(20)
      .borderRadius(10)
      .justifyContent(FlexAlign.Center)
      .border({ width: 1.5, color: selected ? T.action(this.dark) : T.rule2(this.dark) })
      .backgroundColor(selected ? T.action(this.dark) : 'rgba(0,0,0,0)')
      Text(label)
        .fontSize(FS.body)
        .fontColor(T.ink(this.dark))
        .layoutWeight(1)
    }
    .width('100%')
    .padding({ left: 6, right: 6, top: 8, bottom: 8 })
    .borderRadius(R.control)
    .backgroundColor(selected ? T.track(this.dark) : 'rgba(0,0,0,0)')
    .onClick((): void => action())
  }

  private firstTaskLabel(date: string): string {
    const cards = this.cardsForDate(date);
    return cards.length === 0 ? '' : cards[0].text;
  }

  private hasOverdueOn(date: string): boolean {
    return this.cardsForDate(date).some((card: TaskCard): boolean => this.overdue(card));
  }

  @Builder
  cardRow(card: TaskCard, index: number, total: number): void {
    Column() {
      Row({ space: 10 }) {
        Row() {
          if (this.completedOf(card)) {
            AppIcon({ name: 'check', iconSize: 14, color: T.pine(this.dark), weight: 2.1 })
          }
        }
        .width(22)
        .height(22)
        .borderRadius(11)
        .justifyContent(FlexAlign.Center)
        .border({ width: 1.5, color: this.completedOf(card) ? T.pine(this.dark) : T.rule2(this.dark) })
        .backgroundColor(this.completedOf(card) ? T.pineSoft(this.dark) : 'rgba(0,0,0,0)')
        .margin({ top: 1 })
        .onClick((): void => { void this.toggle(card); })

        Column({ space: 4 }) {
          Text(card.text)
            .fontSize(FS.body)
            .fontColor(this.completedOf(card) ? T.ink3(this.dark) : T.ink(this.dark))
            .decoration({ type: this.completedOf(card) ? TextDecorationType.LineThrough : TextDecorationType.None })
            .lineHeight(21)
            .width('100%')

          Row({ space: 6 }) {
            if (card.owner !== '') {
              Text(card.owner)
                .fontSize(FS.caption)
                .fontColor(T.ink2(this.dark))
                .backgroundColor(T.track(this.dark))
                .borderRadius(R.pill)
                .padding({ left: 6, right: 6, top: 1, bottom: 1 })
            }
            if (card.when !== '') {
              Text(card.when)
                .fontSize(FS.caption)
                .fontColor(this.overdue(card) ? T.danger(this.dark) : T.ink3(this.dark))
                .backgroundColor(this.overdue(card) ? T.dangerSoft(this.dark) : 'rgba(0,0,0,0)')
                .borderRadius(R.pill)
                .padding({ left: this.overdue(card) ? 6 : 0, right: this.overdue(card) ? 6 : 0, top: 1, bottom: 1 })
            }
            if (card.customer !== '') {
              Text(card.customer)
                .fontSize(FS.caption)
                .fontColor(T.clayDeep(this.dark))
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
            } else if (card.team !== '') {
              Text(card.team)
                .fontSize(FS.caption)
                .fontColor(T.ink3(this.dark))
            }
          }
          .width('100%')

          if (card.source !== '') {
            Row({ space: 4 }) {
              AppIcon({ name: 'link', iconSize: 12, color: T.ink3(this.dark), weight: 1.6 })
              Text(this.sourceLabel(card))
                .fontSize(FS.caption)
                .fontColor(T.ink3(this.dark))
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
                .layoutWeight(1)
            }
            .width('100%')
            .padding({ top: 1 })
            .onClick((): void => { void this.openSource(card); })
          }
        }
        .layoutWeight(1)
        .alignItems(HorizontalAlign.Start)
      }
      .width('100%')
      .alignItems(VerticalAlign.Top)
      .padding({ left: 12, right: 12, top: 11, bottom: 11 })
      if (index < total - 1) {
        Divider().color(T.rule(this.dark)).strokeWidth(1).margin({ left: 44 })
      }
    }
  }

  private subtitle(): string {
    if (this.loading) return '正在读取…';
    if (this.board === null) return '从原始资料里整理出的待办';
    let count = 0;
    for (const group of this.board.groups) count += group.cards.length;
    const done = this.completedKeys.length;
    return count.toString() + ' 条事项' + (done > 0 ? ' · 已完成 ' + done.toString() : '');
  }

  private visibleGroups(): TaskGroup[] {
    if (this.board === null) return [];
    const out: TaskGroup[] = [];
    for (const group of this.board.groups) {
      if (this.filter !== 'all' && !group.title.includes(this.filter)) continue;
      out.push(group);
    }
    return out;
  }

  private visibleCards(group: TaskGroup): TaskCard[] {
    const out: TaskCard[] = [];
    for (const card of group.cards) {
      if (!this.showCompleted && this.completedOf(card)) continue;
      out.push(card);
    }
    return out;
  }

  private groupCount(group: TaskGroup): number {
    return this.visibleCards(group).length;
  }

  private completedOf(card: TaskCard): boolean {
    return this.completedKeys.indexOf(this.keyOf(card)) >= 0;
  }

  private overdue(card: TaskCard): boolean {
    if (card.date === '') return false;
    return card.date < this.today();
  }

  private today(): string {
    const d = new Date();
    return d.getFullYear().toString() + '-' + this.pad(d.getMonth() + 1) + '-' + this.pad(d.getDate());
  }

  private pad(n: number): string {
    return n < 10 ? '0' + n.toString() : n.toString();
  }

  private allCards(): TaskCard[] {
    if (this.board === null) return [];
    const out: TaskCard[] = [];
    for (const group of this.board.groups) {
      for (const card of group.cards) out.push(card);
    }
    return out;
  }

  private passesFacets(card: TaskCard): boolean {
    if (this.ownerFilter !== '' && card.owner !== this.ownerFilter) return false;
    if (this.customerFilter !== '' && card.customer !== this.customerFilter) return false;
    if (this.teamFilter !== '' && card.team !== this.teamFilter) return false;
    return true;
  }

  private managedCards(): TaskCard[] {
    return this.allCards().filter((card: TaskCard): boolean => {
      if (!this.showCompleted && this.completedOf(card)) return false;
      return this.passesFacets(card);
    });
  }

  private isPeriodic(card: TaskCard): boolean {
    if (card.repeat !== '') return true;
    return /每日|每天|每周|每月|每季度|按周|按月/.test(card.when + card.text);
  }

  private cardsForDate(date: string): TaskCard[] {
    const out = this.managedCards().filter((card: TaskCard): boolean => card.date === date);
    out.sort((a: TaskCard, b: TaskCard): number => a.text.localeCompare(b.text, 'zh-Hans-CN'));
    return out;
  }

  private weekDates(): string[] {
    const monday = this.mondayOf(this.weekAnchor === '' ? this.today() : this.weekAnchor);
    const out: string[] = [];
    for (let i = 0; i < 7; i++) out.push(this.addDays(monday, i));
    return out;
  }

  private weekLabel(): string {
    const dates = this.weekDates();
    if (dates.length === 0) return '';
    return this.shortDate(dates[0]) + ' – ' + this.shortDate(dates[6]);
  }

  private weekBuckets(): WeekBuckets {
    const dates = this.weekDates();
    const overdue: TaskCard[] = [];
    const periodic: TaskCard[] = [];
    const later: TaskCard[] = [];
    for (const card of this.managedCards()) {
      if (this.isPeriodic(card)) {
        periodic.push(card);
        continue;
      }
      const inWeek = card.date !== '' && dates.indexOf(card.date) >= 0;
      if (inWeek) continue;
      if (this.overdue(card)) overdue.push(card);
      else later.push(card);
    }
    return { overdue: overdue, periodic: periodic, later: later };
  }

  private shiftWeek(delta: number): void {
    this.weekAnchor = this.addDays(this.weekAnchor === '' ? this.today() : this.weekAnchor, delta * 7);
  }

  private monthCells(): MonthCell[] {
    if (this.monthKey === '') return [];
    const first = this.monthKey + '-01';
    const start = this.mondayOf(first);
    const cells: MonthCell[] = [];
    for (let i = 0; i < 42; i++) {
      const date = this.addDays(start, i);
      const at = new Date(date + 'T00:00:00');
      const weekday = at.getDay();
      cells.push({
        date: date,
        day: Number(date.substring(8, 10)),
        inMonth: date.substring(0, 7) === this.monthKey,
        weekend: weekday === 0 || weekday === 6
      });
    }
    return cells;
  }

  private monthLabel(): string {
    if (this.monthKey === '') return '';
    return this.monthKey.substring(0, 4) + ' 年 ' + this.monthKey.substring(5, 7) + ' 月';
  }

  private shiftMonth(delta: number): void {
    const parts = this.monthKey.split('-');
    if (parts.length !== 2) return;
    const at = new Date(Number(parts[0]), Number(parts[1]) - 1 + delta, 1);
    this.monthKey = this.isoDate(at).substring(0, 7);
    if (!this.selectedDate.startsWith(this.monthKey)) {
      this.selectedDate = this.monthKey + '-01';
    }
  }

  private monthBuckets(): WeekBuckets {
    const overdue: TaskCard[] = [];
    const periodic: TaskCard[] = [];
    const later: TaskCard[] = [];
    for (const card of this.managedCards()) {
      if (this.isPeriodic(card)) {
        periodic.push(card);
        continue;
      }
      if (card.date.startsWith(this.monthKey)) continue;
      if (this.overdue(card)) overdue.push(card);
      else later.push(card);
    }
    return { overdue: overdue, periodic: periodic, later: later };
  }

  private shortDate(date: string): string {
    if (date.length < 10) return date;
    return Number(date.substring(5, 7)).toString() + '/' + Number(date.substring(8, 10)).toString();
  }

  private dayLabel(date: string): string {
    const at = new Date(date + 'T00:00:00');
    if (Number.isNaN(at.getTime())) return date;
    const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    return this.shortDate(date) + ' ' + weekdays[at.getDay()];
  }

  private mondayOf(date: string): string {
    const at = new Date(date + 'T00:00:00');
    if (Number.isNaN(at.getTime())) return date;
    const offset = (at.getDay() + 6) % 7;
    at.setDate(at.getDate() - offset);
    return this.isoDate(at);
  }

  private addDays(date: string, days: number): string {
    const at = new Date(date + 'T00:00:00');
    if (Number.isNaN(at.getTime())) return date;
    at.setDate(at.getDate() + days);
    return this.isoDate(at);
  }

  private isoDate(at: Date): string {
    return at.getFullYear().toString() + '-' + this.pad(at.getMonth() + 1) + '-' + this.pad(at.getDate());
  }

  private facetOptions(values: string[]): FacetOption[] {
    const out: FacetOption[] = [{ key: '', label: '全部' }];
    const seen: string[] = [];
    for (const value of values) {
      if (value === '' || seen.indexOf(value) >= 0) continue;
      seen.push(value);
      out.push({ key: value, label: value });
    }
    return out;
  }

  private owners(): FacetOption[] {
    return this.facetOptions(this.allCards().map((card: TaskCard): string => card.owner));
  }

  private customers(): FacetOption[] {
    return this.facetOptions(this.allCards().map((card: TaskCard): string => card.customer));
  }

  private teams(): FacetOption[] {
    return this.facetOptions(this.allCards().map((card: TaskCard): string => card.team));
  }

  private activeFacetCount(): number {
    let count = 0;
    if (this.ownerFilter !== '') count += 1;
    if (this.customerFilter !== '') count += 1;
    if (this.teamFilter !== '') count += 1;
    return count;
  }

  private async copyBoard(): Promise<void> {
    if (this.board === null) return;
    const lines: string[] = [];
    if (this.board.summary !== '') lines.push(this.board.summary, '');
    for (const group of this.board.groups) {
      lines.push('## ' + group.title);
      for (const card of group.cards) {
        if (!this.showCompleted && this.completedOf(card)) continue;
        let line = '- [ ] ' + card.text;
        if (card.owner !== '') line += ' @' + card.owner;
        if (card.when !== '') line += ' · ' + card.when;
        lines.push(line);
      }
      lines.push('');
    }
    try {
      const data = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, lines.join('\n'));
      await pasteboard.getSystemPasteboard().setData(data);
      UI.toast('已复制任务清单');
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '复制失败');
    }
  }

  private async toggle(card: TaskCard): Promise<void> {
    const key = this.keyOf(card);
    if (this.busyKey !== '') return;
    this.busyKey = key;
    try {
      let tz = 'Asia/Shanghai';
      try {
        tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      } catch (e) {
        tz = 'Asia/Shanghai';
      }
      await Repo.session.hub.tasksComplete(key, tz);
      if (this.completedOf(card)) {
        this.completedKeys = this.completedKeys.filter((item: string): boolean => item !== key);
      } else {
        this.completedKeys = this.completedKeys.concat([key]);
      }
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '更新失败');
    } finally {
      this.busyKey = '';
    }
  }

  private async refresh(): Promise<void> {
    try {
      await Repo.session.hub.tasksRefresh();
      this.running = true;
      UI.toast('已开始整理任务');
      this.startPoll();
      await this.load();
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '刷新失败');
    }
  }

  private async openSource(card: TaskCard): Promise<void> {
    const target = this.targetOf(card);
    if (target !== '') {
      Nav.go('reader-file', target);
      return;
    }
    const title = this.pageTitleOf(card);
    if (title === '') {
      UI.toast(card.source);
      return;
    }
    try {
      const pages: PageMeta[] = await Repo.listPages('');
      const found = pages.find((page: PageMeta): boolean => page.title === title);
      if (found === undefined) {
        UI.toast('没有找到《' + title + '》');
      } else {
        Nav.openPage(found.id);
      }
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '打开失败');
    }
  }

  private sourceLabel(card: TaskCard): string {
    const target = this.targetOf(card);
    if (target !== '') {
      const parts = target.split('/');
      return parts[parts.length - 1];
    }
    const title = this.pageTitleOf(card);
    return title === '' ? card.source : '《' + title + '》';
  }

  private targetOf(card: TaskCard): string {
    const match = card.source.match(/(?:原始资料|Wiki|收集箱)\/[^\s，。；、《]+?\.(?:md|markdown|txt|xlsx|docx|pdf)/i);
    if (match !== null && match.length > 0) return match[0];
    return '';
  }

  private pageTitleOf(card: TaskCard): string {
    const match = card.source.match(/《([^》]+)》/);
    if (match !== null && match.length > 1) return match[1].trim();
    return '';
  }

  /** 与服务端 taskCardKey 同口径：同一事项跨刷新保持身份。 */
  private keyOf(card: TaskCard): string {
    return JSON.stringify([card.text, card.owner, card.date, this.targetOf(card) || card.source]);
  }

  private parseBoard(answer: string): TaskBoardAnswer | null {
    if (answer.trim() === '') return null;
    const pattern = /```json\s*([\s\S]*?)```/gi;
    let match = pattern.exec(answer);
    const blocks: string[] = [];
    while (match !== null) {
      blocks.push(match[1]);
      match = pattern.exec(answer);
    }
    for (let i = blocks.length - 1; i >= 0; i--) {
      const parsed = this.boardFromJson(blocks[i]);
      if (parsed !== null) return parsed;
    }
    return this.boardFromMarkdown(answer);
  }

  private boardFromJson(raw: string): TaskBoardAnswer | null {
    let parsed: RawTaskAnswer;
    try {
      parsed = JSON.parse(raw) as RawTaskAnswer;
    } catch (e) {
      return null;
    }
    if (parsed.groups === undefined || parsed.groups === null) return null;
    const groups: TaskGroup[] = [];
    for (const rawGroup of parsed.groups) {
      const title = this.textOf(rawGroup.title !== undefined ? rawGroup.title : rawGroup.name);
      if (title === '') continue;
      const cards: TaskCard[] = [];
      if (rawGroup.cards !== undefined) {
        for (const rawCard of rawGroup.cards) {
          const card = this.cardFromRaw(rawCard, title);
          if (card !== null) cards.push(card);
        }
      }
      if (cards.length > 0) groups.push({ title: title, cards: cards });
    }
    if (groups.length === 0) return null;
    const gaps: string[] = [];
    if (parsed.gaps !== undefined) {
      for (const gap of parsed.gaps) {
        if (gap.trim() !== '') gaps.push(gap.trim());
      }
    }
    let version = 1;
    if (parsed.version !== undefined && parsed.version > 0) version = parsed.version;
    return {
      version: version,
      summary: this.textOf(parsed.summary),
      groups: groups,
      gaps: gaps
    };
  }

  private cardFromRaw(raw: RawTaskCard, section: string): TaskCard | null {
    const text = this.textOf(raw.text !== undefined ? raw.text : (raw.task !== undefined ? raw.task : raw.title));
    if (text === '') return null;
    const when = this.textOf(raw.when !== undefined ? raw.when : raw.time);
    const rawDate = this.textOf(raw.date);
    let date = '';
    if (this.isIsoDate(rawDate)) date = rawDate;
    let kind = this.textOf(raw.kind);
    if (kind !== 'fixed' && kind !== 'periodic' && kind !== 'undated') kind = date !== '' ? 'fixed' : '';
    return {
      text: text,
      owner: this.textOf(raw.owner),
      when: when,
      source: this.textOf(raw.source !== undefined ? raw.source : raw.from),
      date: date,
      kind: kind,
      repeat: this.textOf(raw.repeat),
      customer: this.textOf(raw.customer),
      team: this.textOf(raw.team) === '' ? '大区' : this.textOf(raw.team),
      section: section
    };
  }

  private boardFromMarkdown(answer: string): TaskBoardAnswer | null {
    const lines = answer.replace(/\r\n/g, '\n').split('\n');
    const groups: TaskGroup[] = [];
    let current: TaskGroup | null = null;
    const gaps: string[] = [];
    let inGap = false;
    let summary = '';
    for (const raw of lines) {
      const line = raw.trim();
      if (line === '') continue;
      const heading = line.match(/^#{1,6}\s+(.*)$/);
      const bold = line.match(/^\*\*(.+?)\*\*[：:]?$/);
      const plain = heading === null && bold === null && !/^(?:[-*+]|\d+[.)])\s/.test(line) &&
        line.length <= 12 && line.indexOf('：') < 0 && line.indexOf(':') < 0;
      if (heading !== null || bold !== null || plain) {
        const title = heading !== null ? heading[1].trim() : (bold !== null ? bold[1].trim() : line.replace(/[：:]$/, '').trim());
        if (title.indexOf('资料缺口') >= 0) {
          current = null;
          inGap = true;
          continue;
        }
        if (title.indexOf('概览') >= 0 || title.indexOf('总览') >= 0 || title.indexOf('结论') >= 0) {
          current = null;
          inGap = false;
          continue;
        }
        const clean = title.replace(/^[（(]?[一二三四五六七八九十\d]+[）)、.．:：]\s*/, '');
        current = { title: clean, cards: [] };
        groups.push(current);
        inGap = false;
        continue;
      }
      const item = line.match(/^(?:[-*+]|\d+[.)])\s+(.*)$/);
      if (item === null) {
        if (summary === '' && groups.length === 0) summary = line;
        continue;
      }
      const body = item[1].replace(/^\[[ xX]\]\s*/, '').trim();
      if (body === '') continue;
      if (inGap) {
        gaps.push(body);
        continue;
      }
      if (current === null) continue;
      const card = this.cardFromLine(body, current.title);
      current.cards.push(card);
    }
    const kept: TaskGroup[] = [];
    for (const group of groups) {
      if (group.cards.length > 0) kept.push(group);
    }
    if (kept.length === 0) return null;
    return { version: 2, summary: summary, groups: kept, gaps: gaps };
  }

  private cardFromLine(body: string, section: string): TaskCard {
    let text = body;
    let owner = '';
    let when = '';
    let source = '';
    const split = body.split(/\s*[—–]{2,}\s*/);
    if (split.length > 1) {
      text = split[0].trim();
      const meta = split.slice(1).join(' ').trim();
      const name = meta.match(/^([^/\s]+)/);
      if (name !== null) owner = name[1];
      const time = meta.match(/(\d{1,2}\s*[/月-]\s*\d{1,2}\s*日?|\d{4}-\d{2}-\d{2}|下周[一二三四五六日天]?|每日|每周[一二三四五六日天]?|每月)/);
      if (time !== null) when = time[0];
    }
    const from = body.match(/（依据[：:]\s*([^）]+)）/);
    if (from !== null) {
      source = from[1].trim();
      text = text.replace(from[0], '').trim();
    }
    let date = '';
    const iso = when.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (iso !== null) {
      date = when;
    } else {
      const md = when.match(/(\d{1,2})\s*[/月-]\s*(\d{1,2})/);
      if (md !== null) {
        const now = new Date();
        const month = Number(md[1]);
        const day = Number(md[2]);
        if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
          date = now.getFullYear().toString() + '-' + this.pad(month) + '-' + this.pad(day);
        }
      }
    }
    const repeat = /每日|每天|每周|每月|每季度|按周|按月/.test(when + text) ? when : '';
    return {
      text: text.replace(/[；;，,]\s*$/, '').trim(),
      owner: owner,
      when: when,
      source: source,
      date: date,
      kind: repeat !== '' ? 'periodic' : (date !== '' ? 'fixed' : 'undated'),
      repeat: repeat,
      customer: '',
      team: /天津/.test(text) ? '天津组' : (/北京/.test(text) ? '北京组' : '大区'),
      section: section
    };
  }

  private textOf(value: string | undefined): string {
    if (value === undefined || value === null) return '';
    return value.replace(/\s+/g, ' ').trim();
  }

  private isIsoDate(value: string): boolean {
    const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (match === null) return false;
    const month = Number(match[2]);
    const day = Number(match[3]);
    return month >= 1 && month <= 12 && day >= 1 && day <= 31;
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
