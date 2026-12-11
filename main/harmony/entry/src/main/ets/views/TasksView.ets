import { AppIcon } from '../components/AppIcon';
import { AppButton, EmptyState, LoadingRow, SectionLabel, UI } from '../components/Ui';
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
  private timer: number = -1;

  aboutToAppear(): void {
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
    }
    .width('100%')
    .height('100%')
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
