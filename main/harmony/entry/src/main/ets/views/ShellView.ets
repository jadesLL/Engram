import { AppIcon } from '../components/AppIcon';
import { LibrarySidebar } from '../components/LibrarySidebar';
import { NewPageOverlay } from '../components/NewPageOverlay';
import { Nav } from '../app/Nav';
import { PageMeta } from '../data/Models';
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
  @State viewWidth: number = 0;
  @State showNewPage: boolean = false;
  @State treeVersion: number = 0;

  private compact(): boolean {
    return this.viewWidth < BP.medium;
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
        this.topBar()
        Row() {
          if (!this.compact()) {
            this.rail()
          }
          if (this.expanded() && this.sidebarVisible()) {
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

        if (this.compact()) {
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
    }
    .width('100%')
    .height('100%')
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
      ReaderView({ pageId: this.param() })
    } else if (this.route() === 'reader-file') {
      FileReaderView({ path: this.param() })
    } else if (this.route() === 'editor') {
      if (this.agentDock && !this.compact() && this.canDock()) {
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
      SearchView()
    } else if (this.route() === 'inbox') {
      InboxView()
    } else if (this.route() === 'settings') {
      SettingsView()
    } else if (this.route() === 'agent') {
      AgentView({ initialSessionId: this.param() })
    } else if (this.route() === 'graph') {
      GraphView()
    } else if (this.route() === 'tasks') {
      TasksView()
    } else if (this.route() === 'customer-research') {
      CustomerResearchView()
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
    return 'Engram';
  }
}
