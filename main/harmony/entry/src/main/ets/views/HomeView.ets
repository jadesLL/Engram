import { http } from '@kit.NetworkKit';
import { AppIcon } from '../components/AppIcon';
import { AppButton, AppInput, LoadingRow, SectionLabel, UI } from '../components/Ui';
import { SegmentedTabs, SheetOverlay, SegmentOption } from '../components/SheetOverlay';
import { Nav } from '../app/Nav';
import { Repo } from '../data/Repo';
import { Prefs } from '../data/Prefs';
import { AgentModelRoute, ChatModelOption, ChatSession, PageMeta } from '../data/Models';
import { Session } from '../data/Session';
import { FS, R, S, T } from '../theme/Tokens';

interface AiPrompt {
  text: string;
  kind: string;
}

interface HomeRunBody {
  message: string;
}

interface AiTool {
  icon: string;
  label: string;
  meta: string;
  route: string;
  note: boolean;
}

const BASE_PROMPTS: AiPrompt[] = [
  { text: '下周的工作任务有哪些', kind: '计划' },
  { text: '列出还没有提炼的原始资料', kind: '资料' },
  { text: '这个知识库现在有哪些实体页？', kind: '资料' },
  { text: '搜索「同步」相关的页面并总结要点', kind: '搜索' },
  { text: '总结最近改动最多的 3 个页面', kind: '总结' },
  { text: '客户访谈里反复提到的顾虑是什么？', kind: '客户' },
  { text: '把最近一次周会纪要整理成决议和待办', kind: '执行' },
  { text: '把最近的待办按投入产出排个序', kind: '计划' }
];

const MODE_OPTIONS: SegmentOption[] = [
  { key: 'ai', label: 'AI 首页' },
  { key: 'overview', label: '概览' }
];

interface HomeModuleDef {
  key: string;
  label: string;
}

const HOME_MODULES: HomeModuleDef[] = [
  { key: 'ask', label: '提问' },
  { key: 'capture', label: '记想法' },
  { key: 'stats', label: '统计' },
  { key: 'inbox', label: '收集箱' },
  { key: 'weekly', label: '本周新增' },
  { key: 'tasks', label: '任务看板' },
  { key: 'heat', label: '近 7 天更新' },
  { key: 'tags', label: '标签' },
  { key: 'recent', label: '最近更新' },
  { key: 'shortcuts', label: '快捷入口' }
];

const DEFAULT_HOME_MODULES: string[] = [
  'ask', 'capture', 'stats', 'inbox', 'weekly', 'tasks', 'heat', 'tags', 'recent', 'shortcuts'
];

@Component
export struct HomeView {
  @Prop @Watch('onRefreshKey') refreshKey: string = '';
  @StorageProp('dark') dark: boolean = false;
  @StorageProp('dataVersion') @Watch('onDataVersion') dataVersion: number = 0;
  @StorageProp('statPages') statPages: number = 0;
  @StorageProp('statFiles') statFiles: number = 0;
  @StorageProp('statInbox') statInbox: number = 0;
  @StorageProp('statWords') statWords: number = 0;
  @StorageLink('homeMode') homeMode: string = 'ai';
  @State pages: PageMeta[] = [];
  @State topTags: string[] = [];
  @State weekCounts: number[] = [0, 0, 0, 0, 0, 0, 0];
  @State weekLabels: string[] = ['', '', '', '', '', '', ''];
  @State loading: boolean = true;
  @State error: string = '';
  @State weekly: number = 0;
  @State promptBatch: number = 0;
  @State draft: string = '';
  @State sending: boolean = false;
  @State aiError: string = '';
  @State models: ChatModelOption[] = [];
  @State selectedProvider: string = '';
  @State selectedModelName: string = '';
  @State showModelSheet: boolean = false;
  @State showNoteSheet: boolean = false;
  @State noteText: string = '';
  @State savingNote: boolean = false;
  @State lastSession: ChatSession | null = null;
  @State capture: string = '';
  @State captureSending: boolean = false;
  @State boardModules: string[] = DEFAULT_HOME_MODULES;
  @State showModuleSheet: boolean = false;
  @State boardEdit: boolean = false;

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
    this.error = '';
    try {
      const pages = await Repo.listPages('');
      this.pages = pages.slice(0, 8);
      const stats = await Repo.stats();
      AppStorage.setOrCreate('statPages', stats.pages);
      AppStorage.setOrCreate('statFiles', stats.files);
      AppStorage.setOrCreate('statInbox', stats.inbox);
      AppStorage.setOrCreate('statWords', stats.words);
      const weekAgo = Date.now() - 7 * 86400000;
      let weekly = 0;
      for (const page of pages) {
        if (Date.parse(page.updated_at) >= weekAgo) weekly += 1;
      }
      this.weekly = weekly;
      this.computeTags(pages);
      this.computeWeekHeat(pages);
      const modulesRaw = await Prefs.get('homeModules', '');
      if (modulesRaw !== '') {
        try {
          const saved = JSON.parse(modulesRaw) as string[];
          if (Array.isArray(saved)) {
            const known: string[] = [];
            for (const key of saved) {
              if (this.moduleLabel(key) !== '' && known.indexOf(key) < 0) known.push(key);
            }
            if (known.length > 0) this.boardModules = known;
          }
        } catch (e) {
          // 损坏的偏好按默认布局
        }
      }
    } catch (e) {
      this.error = e instanceof Error ? e.message : '加载失败';
    } finally {
      // 本机数据先出；会话/模型元数据走网络，放到首屏之后再补，别让离线时卡住首页。
      this.loading = false;
    }
    if (Session.instance.isHub() || Session.instance.isMember()) {
      void this.loadAgentMeta();
    }
  }

  private computeTags(pages: PageMeta[]): void {
    const counts = new Map<string, number>();
    for (const page of pages) {
      for (const tag of page.tags) {
        if (tag.trim() === '') continue;
        counts.set(tag, (counts.get(tag) || 0) + 1);
      }
    }
    const names: string[] = [];
    counts.forEach((count: number, tag: string): void => {
      names.push(tag);
    });
    names.sort((a: string, b: string): number => {
      const diff = (counts.get(b) || 0) - (counts.get(a) || 0);
      return diff !== 0 ? diff : a.localeCompare(b, 'zh-Hans-CN');
    });
    this.topTags = names.slice(0, 12);
  }

  private computeWeekHeat(pages: PageMeta[]): void {
    const counts: number[] = [0, 0, 0, 0, 0, 0, 0];
    const labels: string[] = ['', '', '', '', '', '', ''];
    const dayStart = new Date();
    dayStart.setHours(0, 0, 0, 0);
    const weekdays = ['日', '一', '二', '三', '四', '五', '六'];
    for (let i = 0; i < 7; i++) {
      const at = new Date(dayStart.getTime());
      at.setDate(at.getDate() - (6 - i));
      labels[i] = weekdays[at.getDay()];
    }
    for (const page of pages) {
      const time = Date.parse(page.updated_at);
      if (Number.isNaN(time)) continue;
      const diff = Math.floor((dayStart.getTime() - new Date(time).setHours(0, 0, 0, 0)) / 86400000);
      if (diff >= 0 && diff < 7) counts[6 - diff] += 1;
    }
    this.weekCounts = counts;
    this.weekLabels = labels;
  }

  async loadAgentMeta(): Promise<void> {    try {
      const sessions = await Repo.session.hub.assistantSessions();
      const visible = sessions
        .filter((session: ChatSession): boolean =>
          (session.systemKey === undefined || session.systemKey === null || session.systemKey === '') &&
          session.archived !== true)
        .sort((a: ChatSession, b: ChatSession): number => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
      this.lastSession = visible.length > 0 ? visible[0] : null;
    } catch (e) {
      this.lastSession = null;
    }
    try {
      const payload = await Repo.session.hub.assistantModels();
      this.models = payload.options;
    } catch (e) {
      this.models = [];
    }
  }

  build() {
    Stack({ alignContent: Alignment.Bottom }) {
      Scroll() {
        Column({ space: 16 }) {
          if (this.homeMode === 'ai') {
            this.aiHome()
          } else {
            this.overview()
          }
          Column().height(8)
        }
        .width('100%')
        .padding({ left: S.lg, right: S.lg, top: S.sm })
      }
      .width('100%')
      .height('100%')
      .scrollBar(BarState.Off)

      if (this.showModelSheet) {
        SheetOverlay({
          title: '本对话模型',
          onClose: (): void => { this.showModelSheet = false; }
        }) {
          this.modelSheet()
        }
      }
      if (this.showNoteSheet) {
        SheetOverlay({
          title: '记个想法',
          onClose: (): void => { this.showNoteSheet = false; }
        }) {
          this.noteSheet()
        }
      }
      if (this.showModuleSheet) {
        this.moduleSheet()
      }
    }
    .width('100%')
    .height('100%')
  }

  @Builder
  aiHome(): void {
    Column({ space: 16 }) {
      Row() {
        Column({ space: 4 }) {
          Text("AI 首页")
            .fontSize(FS.caption).fontWeight(650).letterSpacing(1.6).fontColor(T.ink3(this.dark))
          Text(this.greetingText())
            .fontSize(28).fontWeight(650).fontColor(T.ink(this.dark)).letterSpacing(-0.3)
          Text('库里有 ' + this.statPages.toString() + ' 个页面、' + this.statFiles.toString() +
            ' 份原始资料 · 本周新增 ' + this.weekly.toString())
            .fontSize(FS.small).fontColor(T.ink2(this.dark)).lineHeight(19)
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)
        SegmentedTabs({
          options: MODE_OPTIONS,
          active: this.homeMode,
          onSelect: (key: string): void => { this.homeMode = key; }
        })
        .width(180)
      }
      .width('100%')

      this.askCard()

      if (this.loading) {
        LoadingRow({ text: '正在读取知识库…' })
      } else {
        if (this.error !== '') {
          Text(this.error)
            .fontSize(FS.small).fontColor(T.danger(this.dark))
            .backgroundColor(T.dangerSoft(this.dark)).borderRadius(R.control).padding(S.sm).width('100%')
        }
        this.suggestions()
        this.tools()
        this.lastSessionCard()
      }
      Text('Enter 发送 · 全库检索 · 回答会标出来源页面')
        .fontSize(FS.caption).fontColor(T.ink3(this.dark)).width('100%').textAlign(TextAlign.Center)
    }
    .width('100%')
  }

  @Builder
  askCard(): void {
    Column({ space: 8 }) {
      Row({ space: 6 }) {
        Text('ASK').fontSize(FS.caption).fontWeight(700).letterSpacing(1.4).fontColor(T.clayDeep(this.dark))
        Text('内置 Agent · 全库 · 会附上出处')
          .fontSize(FS.caption).fontColor(T.ink3(this.dark))
      }
      .width('100%')

      Row({ space: 8 }) {
        Text('>').fontSize(16).fontWeight(700).fontColor(T.clay(this.dark)).fontFamily('monospace').margin({ top: 7 })
        TextArea({ placeholder: '问你的知识库，或让我做点什么…', text: this.draft })
          .fontSize(FS.bodyLg).fontColor(T.ink(this.dark))
          .placeholderColor(T.ink3(this.dark)).caretColor(T.clay(this.dark))
          .backgroundColor('rgba(0,0,0,0)').borderRadius(0).padding(0)
          .layoutWeight(1).height(this.draft.length > 40 ? 92 : 64)
          .onChange((value: string): void => {
            this.draft = value;
            this.aiError = '';
          })
      }
      .width('100%')
      .alignItems(VerticalAlign.Top)

      Row({ space: 8 }) {
        Row({ space: 5 }) {
          AppIcon({ name: 'agent', iconSize: 13, color: T.clayDeep(this.dark), weight: 1.6 })
          Text(this.modelLabel())
            .fontSize(FS.caption).fontWeight(600).fontColor(T.clayDeep(this.dark))
            .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis })
        }
        .padding({ left: 8, right: 8, top: 3, bottom: 3 })
        .backgroundColor(T.claySoft(this.dark))
        .borderRadius(R.pill)
        .onClick((): void => { this.showModelSheet = true; })
        Text('全库').fontSize(FS.caption).fontColor(T.ink3(this.dark))
        Blank()
        if (this.draft.trim() !== '') {
          AppButton({
            label: this.sending ? '发送中' : '发送',
            icon: 'send',
            kind: 'primary',
            disabled: this.sending,
            onTap: (): void => { void this.sendQuestion(); }
          })
        } else {
          Row() {
            AppIcon({ name: 'send', iconSize: 17, color: T.ink3(this.dark) })
          }
          .width(34).height(30).justifyContent(FlexAlign.Center)
        }
      }
      .width('100%')

      if (this.aiError !== '') {
        Text(this.aiError).fontSize(FS.small).fontColor(T.danger(this.dark)).width('100%')
      }
      Text('只在本机检索；回答会标出来源页面。')
        .fontSize(FS.caption).fontColor(T.ink3(this.dark)).width('100%')
    }
    .padding(S.lg)
    .backgroundColor(T.composer(this.dark))
    .borderRadius(R.card + 2)
    .border({ width: 1, color: T.rule(this.dark) })
    .width('100%')
  }

  @Builder
  suggestions(): void {
    Column({ space: 6 }) {
      Row() {
        Text('SUGGESTED · 根据最近 7 天生成')
          .fontSize(FS.caption).fontWeight(650).letterSpacing(1.2).fontColor(T.ink3(this.dark))
        Blank()
        Text('换一批')
          .fontSize(FS.small).fontColor(T.ink3(this.dark))
          .onClick((): void => { this.promptBatch = (this.promptBatch + 1) % 2; })
      }
      .width('100%')
      Column() {
        ForEach(this.visiblePrompts(), (prompt: AiPrompt, index: number) => {
          Column() {
            Row({ space: 10 }) {
              Text(this.pad2(this.promptBatch * 4 + index + 1))
                .fontSize(FS.caption).fontColor(T.ink3(this.dark)).fontFamily('monospace')
              Text(prompt.text)
                .fontSize(FS.body).fontColor(T.ink(this.dark)).layoutWeight(1)
                .maxLines(2).textOverflow({ overflow: TextOverflow.Ellipsis })
              Text(prompt.kind).fontSize(FS.caption).fontColor(T.ink3(this.dark))
              AppIcon({ name: 'chevron-right', iconSize: 14, color: T.ink3(this.dark) })
            }
            .width('100%')
            .padding({ left: 12, right: 10, top: 11, bottom: 11 })
            .onClick((): void => { void this.sendQuestion(prompt.text); })
            if (index < this.visiblePrompts().length - 1) {
              Divider().color(T.rule(this.dark)).strokeWidth(1).margin({ left: 40 })
            }
          }
        }, (prompt: AiPrompt): string => prompt.text)
      }
      .backgroundColor(T.pane(this.dark)).borderRadius(R.card)
      .border({ width: 1, color: T.rule(this.dark) }).width('100%')
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
  }

  @Builder
  tools(): void {
    Column({ space: 6 }) {
      Row() {
        Text('TOOLS').fontSize(FS.caption).fontWeight(650).letterSpacing(1.2).fontColor(T.ink3(this.dark))
        Blank()
        Text('6 个入口').fontSize(FS.caption).fontColor(T.ink3(this.dark))
      }
      .width('100%')
      Column() {
        ForEach(this.toolsList(), (tool: AiTool, index: number) => {
          Column() {
            Row({ space: 10 }) {
              AppIcon({ name: tool.icon, iconSize: 17, color: T.ink2(this.dark), weight: 1.7 })
              Text(tool.label).fontSize(FS.body).fontColor(T.ink(this.dark)).layoutWeight(1)
              Text(tool.meta).fontSize(FS.caption).fontColor(T.ink3(this.dark))
              AppIcon({ name: 'chevron-right', iconSize: 14, color: T.ink3(this.dark) })
            }
            .width('100%')
            .padding({ left: 12, right: 10, top: 10, bottom: 10 })
            .onClick((): void => {
              if (tool.note) this.showNoteSheet = true;
              else if (tool.route === 'tasks' || tool.route === 'customer-research') Nav.go(tool.route);
              else Nav.tab(tool.route);
            })
            if (index < this.toolsList().length - 1) {
              Divider().color(T.rule(this.dark)).strokeWidth(1).margin({ left: 38 })
            }
          }
        }, (tool: AiTool): string => tool.label)
      }
      .backgroundColor(T.pane(this.dark)).borderRadius(R.card)
      .border({ width: 1, color: T.rule(this.dark) }).width('100%')
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
  }

  @Builder
  lastSessionCard(): void {
    Column({ space: 8 }) {
      Row({ space: 6 }) {
        Column().width(6).height(6).borderRadius(3).backgroundColor(T.clay(this.dark))
        Text('上次会话').fontSize(FS.bodyLg).fontWeight(650).fontColor(T.ink(this.dark))
        Blank()
        Text(this.lastSession === null ? '还没有会话' : this.relative(this.lastSession.updatedAt))
          .fontSize(FS.caption).fontColor(T.ink3(this.dark))
      }
      .width('100%')
      Row({ space: 10 }) {
        Row() {
          AppIcon({ name: 'agent', iconSize: 18, color: T.clayDeep(this.dark), weight: 1.6 })
        }
        .width(34).height(34).borderRadius(8).backgroundColor(T.claySoft(this.dark))
        .justifyContent(FlexAlign.Center)
        Column({ space: 2 }) {
          Text(this.lastSession === null ? '还没有会话' : this.lastSession.title)
            .fontSize(FS.body).fontWeight(600).fontColor(T.ink(this.dark))
            .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).width('100%')
          Text(this.lastSession === null ? '和内置 Agent 开始第一次对话' : '内置 Agent · 全库')
            .fontSize(FS.caption).fontColor(T.ink3(this.dark))
        }
        .layoutWeight(1).alignItems(HorizontalAlign.Start)
        Text(this.lastSession === null ? '打开对话' : '继续')
          .fontSize(FS.small).fontWeight(600).fontColor(T.clayDeep(this.dark))
          .onClick((): void => this.openLastSession())
      }
      .width('100%')
    }
    .padding(S.md)
    .backgroundColor(T.pane(this.dark)).borderRadius(R.card)
    .border({ width: 1, color: T.rule(this.dark) }).width('100%')
  }

  @Builder
  overview(): void {
    Column({ space: 16 }) {
      Row() {
        Column({ space: 4 }) {
          Text('概览').fontSize(FS.caption).fontWeight(650).letterSpacing(1.6).fontColor(T.ink3(this.dark))
          Text(this.greetingText()).fontSize(26).fontWeight(650).fontColor(T.ink(this.dark))
          Text(this.subline()).fontSize(FS.small).fontColor(T.ink2(this.dark))
        }
        .alignItems(HorizontalAlign.Start).layoutWeight(1)
        SegmentedTabs({
          options: MODE_OPTIONS,
          active: this.homeMode,
          onSelect: (key: string): void => { this.homeMode = key; }
        }).width(180)
      }
      .width('100%')

      Row({ space: 8 }) {
        Text(this.boardEdit ? '完成' : '模块')
          .fontSize(FS.caption)
          .fontWeight(600)
          .fontColor(this.boardEdit ? T.clayDeep(this.dark) : T.ink3(this.dark))
          .onClick((): void => { this.boardEdit = !this.boardEdit; })
        Text('添加 / 排序')
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
          .onClick((): void => { this.showModuleSheet = true; })
      }
      .width('100%')

      ForEach(this.boardModules, (key: string) => {
        this.homeModule(key)
      }, (key: string): string => key)
    }
    .width('100%')
  }

  @Builder
  homeModule(key: string): void {
    Column({ space: 6 }) {
      if (this.boardEdit) {
        Row({ space: 6 }) {
          Text(this.moduleLabel(key))
            .fontSize(10)
            .fontWeight(650)
            .letterSpacing(0.6)
            .fontColor(T.ink3(this.dark))
            .layoutWeight(1)
          Text('↑')
            .fontSize(FS.caption)
            .fontColor(T.ink2(this.dark))
            .onClick((): void => { void this.moveModule(key, -1); })
          Text('↓')
            .fontSize(FS.caption)
            .fontColor(T.ink2(this.dark))
            .onClick((): void => { void this.moveModule(key, 1); })
          Text('移除')
            .fontSize(10)
            .fontColor(T.danger(this.dark))
            .onClick((): void => { void this.removeModule(key); })
        }
        .width('100%')
        .padding({ left: 2, right: 2 })
      }
      this.moduleContent(key)
    }
    .width('100%')
  }

  @Builder
  moduleContent(key: string): void {
    if (key === 'ask') {
      Column({ space: 6 }) {
        SectionLabel({ text: '问知识库' })
        Row({ space: 8 }) {
          AppIcon({ name: 'agent', iconSize: 18, color: T.clayDeep(this.dark), weight: 1.7 })
          Text('去 AI 首页提问，或让 Agent 做点什么')
            .fontSize(FS.small)
            .fontColor(T.ink2(this.dark))
            .layoutWeight(1)
          Text('去提问')
            .fontSize(FS.caption)
            .fontWeight(650)
            .fontColor(T.clayDeep(this.dark))
            .onClick((): void => { this.homeMode = 'ai'; })
        }
        .width('100%')
        .padding(12)
        .backgroundColor(T.pane(this.dark))
        .borderRadius(R.card)
        .border({ width: 1, color: T.rule(this.dark) })
      }
      .alignItems(HorizontalAlign.Start)
      .width('100%')
    } else if (key === 'capture') {
      this.captureBar()
    } else if (key === 'stats') {
      Row({ space: 8 }) {
        this.statCard('页面', this.statPages.toString(), 'book')
        this.statCard('收集箱', this.statInbox.toString(), 'inbox')
        this.statCard('字数', this.formatCount(this.statWords), 'note')
      }
      .width('100%')
    } else if (key === 'inbox') {
      Row({ space: 10 }) {
        AppIcon({ name: 'inbox', iconSize: 19, color: T.clayDeep(this.dark), weight: 1.6 })
        Column({ space: 2 }) {
          Text('收集箱').fontSize(FS.body).fontWeight(600).fontColor(T.ink(this.dark))
          Text(this.statInbox.toString() + ' 项待整理').fontSize(FS.caption).fontColor(T.ink3(this.dark))
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)
        Text('去整理').fontSize(FS.caption).fontColor(T.clayDeep(this.dark))
          .onClick((): void => Nav.tab('inbox'))
      }
      .width('100%')
      .padding(12)
      .backgroundColor(T.pane(this.dark))
      .borderRadius(R.card)
      .border({ width: 1, color: T.rule(this.dark) })
    } else if (key === 'weekly') {
      Row({ space: 10 }) {
        AppIcon({ name: 'calendar', iconSize: 19, color: T.clayDeep(this.dark), weight: 1.6 })
        Column({ space: 2 }) {
          Text('本周新增').fontSize(FS.body).fontWeight(600).fontColor(T.ink(this.dark))
          Text(this.weekly.toString() + ' 个页面 · 近 7 天更新 ' + this.weekTotal().toString() + ' 次')
            .fontSize(FS.caption).fontColor(T.ink3(this.dark))
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)
        Text('看知识库').fontSize(FS.caption).fontColor(T.clayDeep(this.dark))
          .onClick((): void => Nav.tab('library'))
      }
      .width('100%')
      .padding(12)
      .backgroundColor(T.pane(this.dark))
      .borderRadius(R.card)
      .border({ width: 1, color: T.rule(this.dark) })
    } else if (key === 'tasks') {
      Row({ space: 10 }) {
        AppIcon({ name: 'list', iconSize: 19, color: T.clayDeep(this.dark), weight: 1.6 })
        Column({ space: 2 }) {
          Text('任务看板').fontSize(FS.body).fontWeight(600).fontColor(T.ink(this.dark))
          Text('列表 / 周 / 月视图，按客户与团队筛选').fontSize(FS.caption).fontColor(T.ink3(this.dark))
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)
        Text('打开').fontSize(FS.caption).fontColor(T.clayDeep(this.dark))
          .onClick((): void => Nav.go('tasks'))
      }
      .width('100%')
      .padding(12)
      .backgroundColor(T.pane(this.dark))
      .borderRadius(R.card)
      .border({ width: 1, color: T.rule(this.dark) })
    } else if (key === 'heat') {
      this.weekHeat()
    } else if (key === 'tags') {
      Column({ space: 6 }) {
        SectionLabel({ text: '标签' })
        if (this.topTags.length === 0) {
          Text('还没有标签，编辑页面时可以添加')
            .fontSize(FS.caption)
            .fontColor(T.ink3(this.dark))
        } else {
          Flex({ wrap: FlexWrap.Wrap }) {
            ForEach(this.topTags, (tag: string) => {
              Text('#' + tag)
                .fontSize(FS.caption)
                .fontColor(T.clayDeep(this.dark))
                .backgroundColor(T.claySoft(this.dark))
                .borderRadius(R.pill)
                .padding({ left: 8, right: 8, top: 4, bottom: 4 })
                .margin({ right: 6, bottom: 6 })
                .onClick((): void => {
                  AppStorage.setOrCreate('searchQuery', tag);
                  Nav.tab('search');
                })
            }, (tag: string): string => tag)
          }
          .width('100%')
        }
      }
      .alignItems(HorizontalAlign.Start)
      .width('100%')
    } else if (key === 'recent') {
      Column({ space: 6 }) {
        Row() {
          SectionLabel({ text: '最近更新' })
          Blank()
          Text('全部').fontSize(FS.small).fontColor(T.ink3(this.dark))
            .onClick((): void => Nav.tab('library'))
        }
        .width('100%')
        Column() {
          ForEach(this.pages, (page: PageMeta, index: number) => {
            Column() {
              Row({ space: 10 }) {
                Column().width(6).height(6).borderRadius(3).backgroundColor(T.badgeColor(page.type, this.dark))
                Column({ space: 2 }) {
                  Text(page.title)
                    .fontSize(FS.body).fontWeight(550).fontColor(T.ink(this.dark))
                    .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).width('100%')
                  Text(page.path + '  ·  ' + this.relative(page.updated_at))
                    .fontSize(FS.caption).fontColor(T.ink3(this.dark))
                    .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).width('100%')
                }
                .layoutWeight(1).alignItems(HorizontalAlign.Start)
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
        .backgroundColor(T.pane(this.dark)).borderRadius(R.card)
        .border({ width: 1, color: T.rule(this.dark) }).width('100%')
      }
      .alignItems(HorizontalAlign.Start).width('100%')
    } else if (key === 'shortcuts') {
      Column({ space: 6 }) {
        SectionLabel({ text: '去往' })
        Row({ space: 8 }) {
          this.quickCard('任务看板', '待办与看板', 'list', (): void => Nav.go('tasks'))
          this.quickCard('客户调研', '客户资料', 'user', (): void => Nav.go('customer-research'))
          this.quickCard('关系图谱', '全库关联', 'graph', (): void => Nav.tab('graph'))
        }
        .width('100%')
      }
      .alignItems(HorizontalAlign.Start).width('100%')
    }
  }

  @Builder
  moduleSheet(): void {
    SheetOverlay({
      title: '首页模块',
      onClose: (): void => { this.showModuleSheet = false; }
    }) {
      Column({ space: 2 }) {
        Text('勾选要显示的模块，用 ↑ / ↓ 调整顺序。')
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
          .width('100%')
          .padding({ bottom: 6 })
        ForEach(HOME_MODULES, (module: HomeModuleDef) => {
          Row({ space: 8 }) {
            Row() {
              if (this.boardModules.indexOf(module.key) >= 0) {
                AppIcon({ name: 'check', iconSize: 12, color: T.onAction(this.dark), weight: 2.2 })
              }
            }
            .width(20).height(20)
            .borderRadius(6)
            .justifyContent(FlexAlign.Center)
            .border({
              width: 1.5,
              color: this.boardModules.indexOf(module.key) >= 0 ? T.action(this.dark) : T.rule2(this.dark)
            })
            .backgroundColor(this.boardModules.indexOf(module.key) >= 0 ? T.action(this.dark) : 'rgba(0,0,0,0)')
            Text(module.label)
              .fontSize(FS.body)
              .fontColor(T.ink(this.dark))
              .layoutWeight(1)
            if (this.boardModules.indexOf(module.key) >= 0) {
              Text('↑').fontSize(FS.caption).fontColor(T.ink3(this.dark))
                .onClick((): void => { void this.moveModule(module.key, -1); })
              Text('↓').fontSize(FS.caption).fontColor(T.ink3(this.dark))
                .onClick((): void => { void this.moveModule(module.key, 1); })
            }
          }
          .width('100%')
          .padding({ left: 6, right: 6, top: 8, bottom: 8 })
          .borderRadius(R.control)
          .onClick((): void => { void this.toggleModule(module.key); })
        }, (module: HomeModuleDef): string => module.key)
        Row({ space: 8 }) {
          AppButton({
            label: '恢复默认',
            kind: 'secondary',
            onTap: (): void => { void this.resetModules(); }
          })
          AppButton({
            label: '完成',
            kind: 'primary',
            onTap: (): void => { this.showModuleSheet = false; }
          })
        }
        .width('100%')
        .justifyContent(FlexAlign.End)
        .margin({ top: 8 })
        Column().height(6)
      }
      .width('100%')
    }
  }

  private moduleLabel(key: string): string {
    for (const module of HOME_MODULES) {
      if (module.key === key) return module.label;
    }
    return '';
  }

  private async toggleModule(key: string): Promise<void> {
    if (this.moduleLabel(key) === '') return;
    if (this.boardModules.indexOf(key) >= 0) {
      this.boardModules = this.boardModules.filter((item: string): boolean => item !== key);
    } else {
      this.boardModules = this.boardModules.concat([key]);
    }
    await this.persistModules();
  }

  private async removeModule(key: string): Promise<void> {
    this.boardModules = this.boardModules.filter((item: string): boolean => item !== key);
    await this.persistModules();
  }

  private async moveModule(key: string, delta: number): Promise<void> {
    const index = this.boardModules.indexOf(key);
    if (index < 0) return;
    const target = index + delta;
    if (target < 0 || target >= this.boardModules.length) return;
    const next = this.boardModules.slice(0);
    const moved = next.splice(index, 1)[0];
    next.splice(target, 0, moved);
    this.boardModules = next;
    await this.persistModules();
  }

  private async resetModules(): Promise<void> {
    this.boardModules = DEFAULT_HOME_MODULES.slice(0);
    await this.persistModules();
  }

  private async persistModules(): Promise<void> {
    await Prefs.put('homeModules', JSON.stringify(this.boardModules));
  }

  private weekTotal(): number {
    let total = 0;
    for (const count of this.weekCounts) total += count;
    return total;
  }

  @Builder
  statCard(label: string, value: string, icon: string): void {
    Column({ space: 6 }) {
      Row({ space: 5 }) {
        AppIcon({ name: icon, iconSize: 14, color: T.ink3(this.dark), weight: 1.6 })
        Text(label).fontSize(FS.caption).fontColor(T.ink3(this.dark))
      }
      .width('100%')
      Text(value).fontSize(23).fontWeight(650).fontColor(T.ink(this.dark)).fontFamily('monospace')
    }
    .alignItems(HorizontalAlign.Start).layoutWeight(1)
    .padding({ left: 12, right: 12, top: 10, bottom: 12 })
    .backgroundColor(T.pane(this.dark)).borderRadius(R.card)
    .border({ width: 1, color: T.rule(this.dark) })
  }

  @Builder
  weekHeat(): void {
    Column({ space: 8 }) {
      Row({ space: 6 }) {
        SectionLabel({ text: '近 7 天更新' })
        Text(this.weekly.toString() + ' 页')
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
          .layoutWeight(1)
          .textAlign(TextAlign.End)
      }
      .width('100%')
      Row({ space: 6 }) {
        ForEach(this.weekCounts, (count: number, index: number) => {
          Column({ space: 4 }) {
            Column()
              .width('100%')
              .height(this.barHeight(count))
              .backgroundColor(count > 0 ? T.clay(this.dark) : T.track(this.dark))
              .borderRadius({ topLeft: 4, topRight: 4 })
            Text(this.weekLabels[index])
              .fontSize(9)
              .fontColor(T.ink3(this.dark))
            Text(count > 0 ? count.toString() : '')
              .fontSize(9)
              .fontColor(T.ink3(this.dark))
          }
          .layoutWeight(1)
          .height(72)
          .justifyContent(FlexAlign.End)
        }, (count: number, index: number): string => index.toString() + ':' + count.toString())
      }
      .width('100%')
      .alignItems(VerticalAlign.Bottom)
    }
    .width('100%')
    .padding(12)
    .backgroundColor(T.pane(this.dark))
    .borderRadius(R.card)
    .border({ width: 1, color: T.rule(this.dark) })
  }

  private barHeight(count: number): number {
    let max = 1;
    for (const value of this.weekCounts) {
      if (value > max) max = value;
    }
    if (count <= 0) return 4;
    return Math.max(6, Math.round(36 * count / max));
  }

  @Builder
  captureBar(): void {
    Column({ space: 8 }) {
      Row({ space: 8 }) {
        Text('>').fontSize(15).fontWeight(700).fontColor(T.clay(this.dark)).fontFamily('monospace')
        TextInput({ placeholder: '记个想法…', text: this.capture })
          .fontSize(FS.body).fontColor(T.ink(this.dark))
          .placeholderColor(T.ink3(this.dark)).caretColor(T.clay(this.dark))
          .backgroundColor('rgba(0,0,0,0)').padding(0).layoutWeight(1).height(36)
          .enterKeyType(EnterKeyType.Send)
          .onChange((value: string): void => { this.capture = value; })
          .onSubmit((): void => { void this.saveCapture(); })
        Row() {
          if (this.captureSending) LoadingProgress().width(18).height(18).color(T.clay(this.dark))
          else AppIcon({ name: 'send', iconSize: 18, color: this.capture.trim() === '' ? T.ink3(this.dark) : T.clayDeep(this.dark) })
        }
        .width(34).height(32).justifyContent(FlexAlign.Center)
        .onClick((): void => { void this.saveCapture(); })
      }
      .width('100%')
      Text('保存到收集箱，稍后再整理')
        .fontSize(FS.caption).fontColor(T.ink3(this.dark)).width('100%')
    }
    .padding({ left: 12, right: 8, top: 8, bottom: 8 })
    .backgroundColor(T.composer(this.dark)).borderRadius(R.card)
    .border({ width: 1, color: T.rule(this.dark) }).width('100%')
  }

  @Builder
  quickCard(title: string, detail: string, icon: string, action: () => void): void {
    Column({ space: 5 }) {
      AppIcon({ name: icon, iconSize: 19, color: T.ink2(this.dark) })
      Text(title).fontSize(FS.body).fontWeight(600).fontColor(T.ink(this.dark))
      Text(detail).fontSize(FS.caption).fontColor(T.ink3(this.dark))
    }
    .alignItems(HorizontalAlign.Start).layoutWeight(1).padding(12)
    .backgroundColor(T.pane(this.dark)).borderRadius(R.card)
    .border({ width: 1, color: T.rule(this.dark) })
    .onClick(action)
  }

  @Builder
  modelSheet(): void {
    Column({ space: 2 }) {
      this.modelRow('默认模型', '跟随内置 Agent 控制台', '', '')
      ForEach(this.models, (model: ChatModelOption) => {
        this.modelRow(model.label, model.providerLabel + ' · ' + model.model, model.provider, model.model)
      }, (model: ChatModelOption): string => model.provider + ':' + model.model)
    }
    .width('100%')
  }

  @Builder
  modelRow(label: string, detail: string, provider: string, model: string): void {
    Row({ space: 10 }) {
      AppIcon({
        name: this.selectedProvider === provider && this.selectedModelName === model ? 'check' : 'agent',
        iconSize: 16,
        color: T.clayDeep(this.dark),
        weight: 1.7
      })
      Column({ space: 2 }) {
        Text(label).fontSize(FS.body).fontWeight(550).fontColor(T.ink(this.dark))
        Text(detail).fontSize(FS.caption).fontColor(T.ink3(this.dark)).maxLines(1)
      }
      .layoutWeight(1).alignItems(HorizontalAlign.Start)
    }
    .width('100%')
    .padding({ left: 8, right: 8, top: 10, bottom: 10 })
    .borderRadius(R.control)
    .onClick((): void => {
      this.selectedProvider = provider;
      this.selectedModelName = model;
      this.showModelSheet = false;
    })
  }

  @Builder
  noteSheet(): void {
    Column({ space: 10 }) {
      AppInput({
        placeholder: '记下一条想法…',
        value: this.noteText,
        multiline: true,
        rows: 5,
        onChange: (value: string): void => { this.noteText = value; }
      })
      AppButton({
        label: this.savingNote ? '保存中…' : '保存到收集箱',
        kind: 'primary',
        wide: true,
        disabled: this.savingNote,
        onTap: (): void => { void this.saveNote(); }
      })
    }
    .width('100%')
  }

  private async sendQuestion(text: string = ''): Promise<void> {
    const question = (text !== '' ? text : this.draft).trim();
    if (question === '') return;
    if (!Session.instance.isHub() && !Session.instance.isMember()) {
      this.aiError = '内置 Agent 由中枢执行；请先在设置里绑定中枢。';
      return;
    }
    this.sending = true;
    this.aiError = '';
    try {
      const title = question.length > 18 ? question.substring(0, 18) : question;
      const session = await Repo.session.hub.createSession(title);
      if (this.selectedProvider !== '' && this.selectedModelName !== '') {
        const route: AgentModelRoute = { provider: this.selectedProvider, model: this.selectedModelName };
        await Repo.session.hub.patchSession(session.id, { model: route });
      }
      const runBody: HomeRunBody = { message: question };
      await Repo.session.hub.json(http.RequestMethod.POST,
        '/api/assistant/sessions/' + encodeURIComponent(session.id) + '/runs', runBody);
      AppStorage.setOrCreate('agentOpenSession', session.id);
      AppStorage.setOrCreate('agentDraft', '');
      this.draft = '';
      Nav.tab('agent');
    } catch (e) {
      this.aiError = e instanceof Error ? e.message : '创建会话失败';
    } finally {
      this.sending = false;
    }
  }

  private openLastSession(): void {
    if (this.lastSession === null) {
      Nav.tab('agent');
      return;
    }
    AppStorage.setOrCreate('agentOpenSession', this.lastSession.id);
    Nav.tab('agent');
  }

  private async saveNote(): Promise<void> {
    const text = this.noteText.trim();
    if (text === '' || this.savingNote) return;
    this.savingNote = true;
    try {
      const d = new Date();
      const name = '想法-' + d.getFullYear().toString() + this.pad(d.getMonth() + 1) +
        this.pad(d.getDate()) + '-' + this.pad(d.getHours()) + this.pad(d.getMinutes());
      await Repo.saveInboxText(name, text);
      this.noteText = '';
      this.showNoteSheet = false;
      UI.toast('已记到收集箱');
      void this.load();
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '保存失败');
    } finally {
      this.savingNote = false;
    }
  }

  private async saveCapture(): Promise<void> {
    const text = this.capture.trim();
    if (text === '' || this.captureSending) return;
    this.captureSending = true;
    try {
      const d = new Date();
      const name = '想法-' + d.getFullYear().toString() + this.pad(d.getMonth() + 1) +
        this.pad(d.getDate()) + '-' + this.pad(d.getHours()) + this.pad(d.getMinutes());
      await Repo.saveInboxText(name, text);
      this.capture = '';
      UI.toast('已记到收集箱');
      void this.load();
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '保存失败');
    } finally {
      this.captureSending = false;
    }
  }

  private visiblePrompts(): AiPrompt[] {
    const list: AiPrompt[] = [];
    if (this.statInbox > 0) list.push({ text: '转换收集箱里的内容', kind: '整理' });
    for (const prompt of BASE_PROMPTS) {
      if (!list.some((item: AiPrompt): boolean => item.text === prompt.text)) list.push(prompt);
    }
    const start = this.promptBatch * 4;
    return list.slice(start, start + 4);
  }

  private toolsList(): AiTool[] {
    return [
      { icon: 'note', label: '记想法', meta: '快速记录', route: '', note: true },
      { icon: 'inbox', label: '收集箱', meta: this.statInbox > 0 ? this.statInbox.toString() + ' 待整理' : '空', route: 'inbox', note: false },
      { icon: 'list', label: '任务看板', meta: '待办', route: 'tasks', note: false },
      { icon: 'graph', label: '知识图谱', meta: '全库关联', route: 'graph', note: false },
      { icon: 'user', label: '客户调研', meta: '客户资料', route: 'customer-research', note: false },
      { icon: 'search', label: '搜索', meta: '全库检索', route: 'search', note: false }
    ];
  }

  private modelLabel(): string {
    if (this.selectedProvider === '' || this.selectedModelName === '') return '默认模型';
    for (const model of this.models) {
      if (model.provider === this.selectedProvider && model.model === this.selectedModelName) return model.label;
    }
    return this.selectedModelName;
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

  private pad(n: number): string {
    return n < 10 ? '0' + n.toString() : n.toString();
  }

  private pad2(n: number): string {
    return n < 10 ? '0' + n.toString() : n.toString();
  }
}
