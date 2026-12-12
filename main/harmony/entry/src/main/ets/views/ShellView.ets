import { AppIcon } from '../components/AppIcon';
import { LibrarySidebar } from '../components/LibrarySidebar';
import { NewPageOverlay } from '../components/NewPageOverlay';
import { SheetOverlay } from '../components/SheetOverlay';
import { Nav } from '../app/Nav';
import { PageMeta } from '../data/Models';
import { Repo } from '../data/Repo';
import { Session } from '../data/Session';
import { SyncService } from '../data/SyncService';
import { BP, FS, R, S, T } from '../theme/Tokens';
import { HomeView } from './HomeView';
import { LibraryView } from './LibraryView';
import { ReaderView } from './ReaderView';
import { FileReaderView } from './FileReaderView';
import { EditorView } from './EditorView';
import { SearchView } from './SearchView';
import { InboxView } from './InboxView';
import { SettingsView } from './SettingsView';
import { AgentView } from './AgentView';
import { GraphView } from './GraphView';
import { TasksView } from './TasksView';
import { CustomerResearchView } from './CustomerResearchView';
import { WebAppView } from './WebAppView';

interface TabItem {
  route: string;
  label: string;
  icon: string;
}

const TABS: TabItem[] = [
  { route: 'home', label: '首页', icon: 'home' },
  { route: 'library', label: '知识库', icon: 'book' },
  { route: 'inbox', label: '收集箱', icon: 'inbox' },
  { route: 'agent', label: 'Agent', icon: 'agent' },
  { route: 'settings', label: '设置', icon: 'settings' }
];

interface CommandItem {
  label: string;
  detail: string;
  icon: string;
  action: () => void;
}

@Component
export struct ShellView {
  @StorageLink('navStack') navStackJson: string = '[{"route":"home","param":""}]';
  @StorageProp('dark') dark: boolean = false;
  @StorageProp('syncState') syncState: string = 'idle';
  @StorageProp('authMode') mode: string = 'local';
  @StorageProp('cutoutLeft') cutoutLeft: number = 0;
  @StorageProp('cutoutRight') cutoutRight: number = 0;
  @StorageProp('syncDetail') syncDetail: string = '';
  @StorageLink('editorAgentDock') @Watch('onAgentDock') agentDock: boolean = false;
  @StorageLink('arkWebContent') arkWebContent: boolean = true;
  @StorageProp('pendingRoute') @Watch('onPendingRoute') pendingRoute: string = '';
  @StorageProp('pendingShare') @Watch('onPendingShare') pendingShare: string = '';
  @StorageProp('pendingJoin') @Watch('onPendingJoin') pendingJoin: string = '';
  @State viewWidth: number = 0;
  @State showNewPage: boolean = false;
  @State treeVersion: number = 0;
  @State showCommand: boolean = false;
  @State commandQuery: string = '';
  @State commandPages: PageMeta[] = [];

  aboutToAppear(): void {
    this.consumeRoute(this.pendingRoute);
    this.consumeShare(this.pendingShare);
    this.consumeJoin(this.pendingJoin);
  }

  onPendingRoute(): void {
    this.consumeRoute(this.pendingRoute);
  }

  onPendingShare(): void {
    this.consumeShare(this.pendingShare);
  }

  onPendingJoin(): void {
    this.consumeJoin(this.pendingJoin);
  }

  /** 已配置的设备收到成员邀请：确认后回到连接页，由 ConnectView 预填并绑定。 */
  private consumeJoin(raw: string): void {
    if (raw === '') return;
    AlertDialog.show({
      title: '收到成员邀请',
      message: '要切换到这条邀请的成员绑定吗？当前连接会被替换，本机内容与收集箱不会删除。',
      primaryButton: {
        value: '稍后',
        action: (): void => { AppStorage.setOrCreate('pendingJoin', ''); }
      },
      secondaryButton: {
        value: '去绑定',
        action: (): void => { void Session.instance.requestConnect(); }
      }
    });
  }

  /** 通知点击 / 深链指定的落地页。 */
  private consumeRoute(route: string): void {
    if (route === '') return;
    AppStorage.setOrCreate('pendingRoute', '');
    Nav.tab(route);
  }

  /** 系统分享进来的链接/文本：切到收集箱，由 InboxView 打开收链接面板或直接落成文本稿。 */
  private consumeShare(payload: string): void {
    if (payload === '') return;
    Nav.tab('inbox');
  }

  private compact(): boolean {
    return this.viewWidth < BP.medium;
  }

  /** 内容页由 ArkWeb 内容层渲染（与 web/安卓同一份构建）；关闭时走原生页面 */
  private webContent(): boolean {
    if (!this.arkWebContent) return false;
    const route = this.route();
    return route === 'reader' || route === 'editor' || this.webPath(route) !== '';
  }

  /** 原生路由 → web 路由；空串表示这个页面暂时还留在原生 */
  private webPath(route: string): string {
    if (route === 'search') return '/search';
    if (route === 'graph') return '/graph';
    if (route === 'inbox') return '/inbox';
    if (route === 'tasks') return '/tasks';
    if (route === 'customer-research') return '/customer-research';
    return '';
  }

  private hideChrome(): boolean {
    return this.route() === 'webapp' || this.webContent();
  }

  private expanded(): boolean {
    return this.viewWidth >= BP.expanded;
  }

  private route(): string {
    // 必须读 @StorageLink 的 navStackJson，body() 的 if 分支才会随路由重建；
    // 直接 AppStorage.get 不会被 ArkUI 当作依赖跟踪（实测顶栏标题变了、正文不换页）。
    const stack = Nav.parse(this.navStackJson);
    return stack[stack.length - 1].route;
  }

  private param(): string {
    const stack = Nav.parse(this.navStackJson);
    return stack[stack.length - 1].param;
  }

  private depth(): number {
    return Nav.parse(this.navStackJson).length;
  }

  onAgentDock(): void {
    // 手机上放不下并排；点开 Agent 直接进独立页，别留一个点不动的按钮。
    if (this.agentDock && (this.compact() || !this.canDock())) {
      this.agentDock = false;
      Nav.tab('agent');
    }
  }

  private canDock(): boolean {
    return this.viewWidth >= 760;
  }

  private dockWidth(): number {
    const target = Math.round(this.viewWidth * 0.4);
    return Math.max(320, Math.min(420, target));
  }

  build() {
    Stack({ alignContent: Alignment.BottomEnd }) {
      Column() {
        if (!this.hideChrome()) {
          this.topBar()
        }
        Row() {
          if (!this.compact() && !this.hideChrome()) {
            this.rail()
          }
          if (this.expanded() && !this.hideChrome() && this.sidebarVisible()) {
            LibrarySidebar({
              refreshKey: this.navStackJson + ':' + this.treeVersion.toString(),
              paneWidth: 272,
              onNewPage: (): void => { this.showNewPage = true; }
            })
          }
          Column() {
            this.body()
          }
          .layoutWeight(1)
          .height('100%')
          .clip(true)
        }
        .layoutWeight(1)
        .width('100%')
        .alignItems(VerticalAlign.Top)

        if (this.compact() && !this.hideChrome()) {
          this.bottomTabs()
        }
      }
      .width('100%')
      .height('100%')
      .backgroundColor(T.canvas(this.dark))
      .onAreaChange((oldValue: Area, newValue: Area): void => {
        this.viewWidth = Number(newValue.width);
      })

      if (this.compact() && (this.route() === 'home' || this.route() === 'library')) {
        Row() {
          AppIcon({ name: 'plus', iconSize: 22, color: T.onAction(this.dark), weight: 1.9 })
        }
        .width(52)
        .height(52)
        .borderRadius(16)
        .backgroundColor(T.action(this.dark))
        .justifyContent(FlexAlign.Center)
        .margin({ right: 18, bottom: 82 })
        .shadow({ radius: 16, color: 'rgba(31,29,25,0.18)', offsetX: 0, offsetY: 6 })
        .onClick((): void => { this.showNewPage = true; })
      }

      if (this.showNewPage) {
        NewPageOverlay({
          onClose: (): void => { this.showNewPage = false; },
          onCreated: (meta: PageMeta): void => {
            this.treeVersion += 1;
            Nav.openPage(meta.id);
          }
        })
      }
      if (this.showCommand) {
        this.commandPalette()
      }
    }
    .width('100%')
    .height('100%')
  }

  @Builder
  commandPalette(): void {
    SheetOverlay({
      title: '命令面板',
      onClose: (): void => { this.showCommand = false; }
    }) {
      Column({ space: 8 }) {
        Row({ space: 7 }) {
          AppIcon({ name: 'search', iconSize: 15, color: T.ink3(this.dark) })
          TextInput({ placeholder: '搜索页面、功能或设置…', text: this.commandQuery })
            .fontSize(FS.small)
            .fontColor(T.ink(this.dark))
            .placeholderColor(T.ink3(this.dark))
            .backgroundColor('rgba(0,0,0,0)')
            .padding(0)
            .layoutWeight(1)
            .height(34)
            .onChange((value: string): void => { this.commandQuery = value; })
        }
        .padding({ left: 10, right: 10 })
        .backgroundColor(T.composer(this.dark))
        .borderRadius(R.control)
        .border({ width: 1, color: T.rule(this.dark) })
        .width('100%')
        Text('操作')
          .fontSize(10)
          .fontWeight(650)
          .letterSpacing(0.6)
          .fontColor(T.ink3(this.dark))
          .width('100%')
          .padding({ left: 2, top: 2 })
        ForEach(this.filteredCommands(), (item: CommandItem) => {
          this.commandRow(item.icon, item.label, item.detail, (): void => {
            this.showCommand = false;
            item.action();
          })
        }, (item: CommandItem): string => item.label)
        if (this.filteredPages().length > 0) {
          Text('页面')
            .fontSize(10)
            .fontWeight(650)
            .letterSpacing(0.6)
            .fontColor(T.ink3(this.dark))
            .width('100%')
            .padding({ left: 2, top: 6 })
          ForEach(this.filteredPages(), (page: PageMeta) => {
            this.commandRow(
              page.type === 'entity' || page.type === 'person' || page.type === 'customer' ? 'user' : 'book',
              page.title, page.path, (): void => {
                this.showCommand = false;
                Nav.openPage(page.id);
              })
          }, (page: PageMeta): string => page.id)
        }
        if (this.filteredCommands().length === 0 && this.filteredPages().length === 0) {
          Text('没有匹配的命令或页面')
            .fontSize(FS.caption)
            .fontColor(T.ink3(this.dark))
            .padding({ top: 12, bottom: 12 })
            .width('100%')
            .textAlign(TextAlign.Center)
        }
        Column().height(8)
      }
      .width('100%')
    }
  }

  @Builder
  commandRow(icon: string, label: string, detail: string, action: () => void): void {
    Row({ space: 9 }) {
      Row() {
        AppIcon({ name: icon, iconSize: 16, color: T.ink2(this.dark), weight: 1.7 })
      }
      .width(30).height(30)
      .borderRadius(7)
      .backgroundColor(T.track(this.dark))
      .justifyContent(FlexAlign.Center)
      Column({ space: 2 }) {
        Text(label)
          .fontSize(FS.small)
          .fontWeight(550)
          .fontColor(T.ink(this.dark))
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .width('100%')
        if (detail !== '') {
          Text(detail)
            .fontSize(10)
            .fontColor(T.ink3(this.dark))
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .width('100%')
        }
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)
    }
    .width('100%')
    .padding({ left: 4, right: 4, top: 7, bottom: 7 })
    .borderRadius(R.control)
    .onClick((): void => action())
  }

  private openCommand(): void {
    this.showCommand = true;
    this.commandQuery = '';
    void Repo.listPages('').then((pages: PageMeta[]): void => {
      this.commandPages = pages.slice(0, 40);
    }).catch((): void => {
      this.commandPages = [];
    });
  }

  private filteredCommands(): CommandItem[] {
    const all: CommandItem[] = [
      { label: '新建页面', detail: '新建概念 / 实体 / 笔记 / 查询', icon: 'plus', action: (): void => { this.showNewPage = true; } },
      { label: '搜索知识库', detail: '全文检索页面与原始资料', icon: 'search', action: (): void => Nav.tab('search') },
      { label: '首页', detail: 'AI 首页与概览', icon: 'home', action: (): void => Nav.tab('home') },
      { label: '知识库', detail: '页面与原始资料', icon: 'book', action: (): void => Nav.tab('library') },
      { label: '收集箱', detail: '待整理内容与转换', icon: 'inbox', action: (): void => Nav.tab('inbox') },
      { label: 'Agent', detail: '对话与自动化', icon: 'agent', action: (): void => Nav.tab('agent') },
      { label: '任务看板', detail: '列表 / 周 / 月视图', icon: 'list', action: (): void => Nav.go('tasks') },
      { label: '关系图谱', detail: '全库关联', icon: 'graph', action: (): void => Nav.tab('graph') },
      { label: '客户调研', detail: '客户报告与模板', icon: 'user', action: (): void => Nav.go('customer-research') },
      { label: '设置', detail: '连接、Agent、外设与更新', icon: 'settings', action: (): void => Nav.tab('settings') }
    ];
    const query = this.commandQuery.trim().toLowerCase();
    if (query === '') return all;
    return all.filter((item: CommandItem): boolean =>
      item.label.toLowerCase().includes(query) || item.detail.toLowerCase().includes(query));
  }

  private filteredPages(): PageMeta[] {
    const query = this.commandQuery.trim().toLowerCase();
    if (query === '') return this.commandPages.slice(0, 8);
    return this.commandPages.filter((page: PageMeta): boolean =>
      page.title.toLowerCase().includes(query) || page.path.toLowerCase().includes(query)).slice(0, 20);
  }

  private sidebarVisible(): boolean {
    const route = this.route();
    return route === 'home' || route === 'library' || route === 'reader' ||
      route === 'reader-file' || route === 'editor' || route === 'search' || route === 'inbox';
  }

  @Builder
  topBar(): void {
    Row({ space: 6 }) {
      if (this.depth() > 1 && this.route() !== 'agent' && this.route() !== 'customer-research') {
        Row() {
          AppIcon({ name: 'arrow-left', iconSize: 19, color: T.ink(this.dark) })
        }
        .width(34).height(34)
        .justifyContent(FlexAlign.Center)
        .borderRadius(7)
        .onClick((): void => { Nav.confirmBack(); })
      } else if (this.compact()) {
        Image($r('app.media.app_icon')).width(24).height(24).borderRadius(6)
      }

      Text(this.titleOf(this.route()))
        .fontSize(FS.body)
        .fontWeight(650)
        .fontColor(T.ink(this.dark))
        .layoutWeight(1)
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
        .padding({ left: 2 })

      // 本机模式没有同步对象，灰点会让人误以为有东西没同步；只在成员/中枢模式显示。
      if (this.mode !== 'local') {
        if (this.syncState === 'syncing') {
          LoadingProgress().width(18).height(18).color(T.clay(this.dark))
        } else {
          Column()
            .width(7).height(7)
            .borderRadius(4)
            .backgroundColor(this.syncState === 'error' ? T.danger(this.dark)
              : (this.syncState === 'ok' ? T.pine(this.dark) : T.ink3(this.dark)))
            .margin({ right: 4 })
            .onClick((): void => { void SyncService.syncNow(); })
        }
      }

      Row() {
        AppIcon({ name: 'search', iconSize: 18, color: T.ink3(this.dark) })
      }
      .width(34).height(34)
      .justifyContent(FlexAlign.Center)
      .borderRadius(7)
      .onClick((): void => { this.openCommand(); })

      Row() {
        AppIcon({ name: this.dark ? 'sun' : 'moon', iconSize: 18, color: T.ink3(this.dark) })
      }
      .width(34).height(34)
      .justifyContent(FlexAlign.Center)
      .borderRadius(7)
      .onClick((): void => {
        void Session.instance.setTheme(this.dark ? 'light' : 'dark');
      })
    }
    .width('100%')
    .height(52)
    .padding({
      left: (this.compact() ? 10 : 14) + this.cutoutLeft,
      right: 10 + this.cutoutRight
    })
    .backgroundColor(T.canvas(this.dark))
    .border({ width: { bottom: 1 }, color: T.rule(this.dark) })
  }

  @Builder
  rail(): void {
    Column() {
      Row() {
        Image($r('app.media.app_icon')).width(38).height(38).borderRadius(8)
      }
      .width(38).height(38)
      .justifyContent(FlexAlign.Center)
      .borderRadius(8)
      .margin({ top: 6, bottom: 10 })

      ForEach(TABS, (tab: TabItem) => {
        if (tab.route !== 'settings') {
          this.railButton(tab)
        }
      }, (tab: TabItem): string => tab.route)

      this.railDivider()
      this.railButton({ route: 'search', label: '搜索', icon: 'search' })
      this.railButton({ route: 'graph', label: '图谱', icon: 'graph' })
      this.railButton({ route: 'tasks', label: '任务', icon: 'list' })
      this.railButton({ route: 'customer-research', label: '调研', icon: 'user' })

      Blank()

      this.railButton({ route: 'settings', label: '设置', icon: 'settings' })
      Column().height(10)
    }
    .width(56)
    .height('100%')
    .padding({ left: 4, right: 4 })
    .backgroundColor(T.pane(this.dark))
    .border({ width: { right: 1 }, color: T.rule(this.dark) })
  }

  @Builder
  railButton(tab: TabItem): void {
    Stack({ alignContent: Alignment.Start }) {
      Row() {
        AppIcon({
          name: tab.icon,
          iconSize: 23,
          color: this.route() === tab.route ? T.ink(this.dark) : T.ink3(this.dark),
          weight: this.route() === tab.route ? 1.9 : 1.7
        })
      }
      .width(46).height(42)
      .justifyContent(FlexAlign.Center)
      .borderRadius(7)
      .backgroundColor(this.route() === tab.route ? T.hover(this.dark) : 'rgba(0,0,0,0)')
      .onClick((): void => Nav.tab(tab.route))

      if (this.route() === tab.route) {
        Column()
          .width(2).height(16)
          .borderRadius(2)
          .backgroundColor(T.clay(this.dark))
      }
    }
    .width(48)
    .height(42)
    .margin({ top: 2, bottom: 2 })
  }

  @Builder
  railDivider(): void {
    Divider()
      .color(T.rule(this.dark))
      .strokeWidth(1)
      .width(26)
      .margin({ top: 6, bottom: 6 })
  }

  @Builder
  bottomTabs(): void {
    Row() {
      ForEach(TABS, (tab: TabItem) => {
        Column({ space: 3 }) {
          AppIcon({
            name: tab.icon,
            iconSize: 22,
            color: this.route() === tab.route ? T.ink(this.dark) : T.ink3(this.dark),
            weight: this.route() === tab.route ? 1.9 : 1.7
          })
          Text(tab.label)
            .fontSize(10.5)
            .fontWeight(this.route() === tab.route ? 650 : 500)
            .fontColor(this.route() === tab.route ? T.ink(this.dark) : T.ink3(this.dark))
        }
        .layoutWeight(1)
        .height(56)
        .justifyContent(FlexAlign.Center)
        .onClick((): void => Nav.tab(tab.route))
      }, (tab: TabItem): string => tab.route)
    }
    .width('100%')
    .height(58)
    .backgroundColor(T.pane(this.dark))
    .border({ width: { top: 1 }, color: T.rule(this.dark) })
  }

  @Builder
  body(): void {
    if (this.route() === 'home') {
      HomeView({ refreshKey: this.navStackJson + ':' + this.treeVersion.toString() })
    } else if (this.route() === 'library') {
      LibraryView({ refreshKey: this.navStackJson + ':' + this.treeVersion.toString() })
    } else if (this.route() === 'reader') {
      if (this.webContent()) {
        WebAppView({ path: '/page/' + this.param() })
      } else {
        ReaderView({ pageId: this.param() })
      }
    } else if (this.route() === 'reader-file') {
      FileReaderView({ path: this.param() })
    } else if (this.route() === 'editor') {
      if (this.webContent()) {
        WebAppView({ path: '/page/' + this.param() })
      } else if (this.agentDock && !this.compact() && this.canDock()) {
        Row() {
          Column() {
            EditorView({ pageId: this.param() })
          }
          .layoutWeight(1)
          .height('100%')
          Column() {
            AgentView({
              initialSessionId: '',
              embedded: true,
              onCloseDock: (): void => {
                AppStorage.setOrCreate('editorAgentDock', false);
              }
            })
          }
          .width(this.dockWidth())
          .height('100%')
          .border({ width: { left: 1 }, color: T.rule(this.dark) })
        }
        .width('100%')
        .height('100%')
        .alignItems(VerticalAlign.Top)
      } else {
        EditorView({ pageId: this.param() })
      }
    } else if (this.route() === 'search') {
      if (this.webContent()) {
        WebAppView({ path: '/search' })
      } else {
        SearchView()
      }
    } else if (this.route() === 'inbox') {
      if (this.webContent()) {
        WebAppView({ path: '/inbox' })
      } else {
        InboxView()
      }
    } else if (this.route() === 'settings') {
      SettingsView()
    } else if (this.route() === 'agent') {
      AgentView({ initialSessionId: this.param() })
    } else if (this.route() === 'graph') {
      if (this.webContent()) {
        WebAppView({ path: '/graph' })
      } else {
        GraphView()
      }
    } else if (this.route() === 'tasks') {
      if (this.webContent()) {
        WebAppView({ path: '/tasks' })
      } else {
        TasksView()
      }
    } else if (this.route() === 'customer-research') {
      if (this.webContent()) {
        WebAppView({ path: '/customer-research' })
      } else {
        CustomerResearchView()
      }
    } else if (this.route() === 'webapp') {
      WebAppView({ path: this.param() })
    } else {
      HomeView({ refreshKey: this.navStackJson })
    }
  }

  private titleOf(route: string): string {
    if (route === 'home') return '首页';
    if (route === 'library') return '知识库';
    if (route === 'reader') return '阅读';
    if (route === 'reader-file') return '文件';
    if (route === 'editor') return '编辑';
    if (route === 'search') return '搜索';
    if (route === 'inbox') return '收集箱';
    if (route === 'settings') return '设置';
    if (route === 'agent') return 'Agent';
    if (route === 'graph') return '关系图谱';
    if (route === 'tasks') return '任务看板';
    if (route === 'customer-research') return '客户调研';
    if (route === 'webapp') return 'Engram';
    return 'Engram';
  }
}
