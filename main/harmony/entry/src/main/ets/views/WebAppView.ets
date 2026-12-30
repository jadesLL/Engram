import { webview } from '@kit.ArkWeb';
import { abilityAccessCtrl, common } from '@kit.AbilityKit';
import { LengthMetrics } from '@kit.ArkUI';
import { WebAppScheme } from '../data/WebAppScheme';
import { WebContentBack } from '../data/WebContentBack';
import { picker } from '@kit.CoreFileKit';
import { PageExportBridge } from '../data/NativeBridge';
import { BackupBridge } from '../data/BackupBridge';
import { ScanBridge } from '../data/ScanBridge';
import { SystemBarsBridge } from '../data/SystemBarsBridge';
import { WindowChrome } from '../theme/WindowChrome';
import { T } from '../theme/Tokens';

/**
 * ArkWeb 宿主：加载与安卓/桌面同一份 web 构建。
 * 路由由页面自己维护（history），原生只负责系统返回键与后续的原生桥。
 */
@Component
export struct WebAppView {
  /** 形如 /page/<id>、/settings、/inbox；空串回首页 */
  @Prop path: string = '';
  @State loading: boolean = true;
  /** 加载浮层延迟出现：本地 rawfile 通常几十毫秒就绪，立即显示反而会闪一下 */
  @State showLoading: boolean = false;
  @State failed: string = '';
  /** 邀请链接与分享落袋通知都要等页面加载完（App.vue 装好接收器）再投递 */
  @State webReady: boolean = false;
  @StorageLink('pendingJoin') @Watch('onPendingJoin') pendingJoin: string = '';
  @StorageLink('pendingInboxRefresh') @Watch('onPendingInboxRefresh') pendingInboxRefresh: number = 0;
  private loadingTimer: number = -1;
  private deliverTimer: number = -1;
  private deliverAttempts: number = 0;
  private controller: webview.WebviewController = new webview.WebviewController();
  private exportBridge: PageExportBridge | null = null;
  private backupBridge: BackupBridge | null = null;
  private scanBridge: ScanBridge | null = null;
  private systemBarsBridge: SystemBarsBridge | null = null;
  private scheme: WebAppScheme | null = null;

  aboutToAppear(): void {
    // scheme 必须在 Web 引擎初始化前注册；控制器的绑定要等组件挂载（onControllerAttached）
    WebAppScheme.customize();
    const context = getContext(this) as common.UIAbilityContext;
    this.exportBridge = new PageExportBridge(context);
    this.backupBridge = new BackupBridge(context);
    this.scanBridge = new ScanBridge(context);
  }

  aboutToDisappear(): void {
    this.clearLoadingTimer();
    this.clearDeliverTimer();
    if (this.systemBarsBridge !== null) {
      this.systemBarsBridge.detach();
      this.systemBarsBridge = null;
    }
    WebContentBack.detach(this.controller);
  }

  private clearDeliverTimer(): void {
    if (this.deliverTimer >= 0) {
      clearTimeout(this.deliverTimer);
      this.deliverTimer = -1;
    }
  }

  private schedulePendingRetry(): void {
    if (this.pendingJoin === '' && this.pendingInboxRefresh === 0) {
      this.clearDeliverTimer();
      this.deliverAttempts = 0;
      return;
    }
    if (this.deliverAttempts >= 24) {
      this.clearDeliverTimer();
      return;
    }
    this.clearDeliverTimer();
    this.deliverAttempts += 1;
    this.deliverTimer = setTimeout((): void => {
      this.deliverTimer = -1;
      if (this.pendingJoin !== '') this.deliverJoin();
      if (this.pendingInboxRefresh !== 0) this.deliverInboxRefresh();
    }, 250);
  }

  private armLoadingTimer(): void {
    this.clearLoadingTimer();
    this.loadingTimer = setTimeout((): void => {
      this.loadingTimer = -1;
      if (this.loading) this.showLoading = true;
    }, 180);
  }

  private clearLoadingTimer(): void {
    if (this.loadingTimer >= 0) {
      clearTimeout(this.loadingTimer);
      this.loadingTimer = -1;
    }
  }

  onPendingJoin(): void {
    this.deliverAttempts = 0;
    this.deliverJoin();
  }

  onPendingInboxRefresh(): void {
    this.deliverAttempts = 0;
    this.deliverInboxRefresh();
  }

  /** 系统分享落袋后通知网页跳到 /inbox 并刷新收集箱列表（与 Android 共用 window.__engramShareInbox）。 */
  private deliverInboxRefresh(): void {
    if (this.pendingInboxRefresh === 0 || !this.webReady) return;
    try {
      this.controller.runJavaScript(
        `(function(){ try { return window.__engramShareInbox ? String(window.__engramShareInbox()) : '0'; } catch (e) { return '0'; } })();`
      ).then((result: string): void => {
        // ArkWeb runJavaScript 返回 JSON 序列化字符串（例如 "\"true\""），兼容带/不带引号两种形式
        if (result === 'true' || result === '"true"') {
          AppStorage.setOrCreate('pendingInboxRefresh', 0);
          this.deliverAttempts = 0;
          this.clearDeliverTimer();
        } else {
          // onPageEnd 时 Vue 可能尚未完成 onMounted 挂载接收器，短暂重试直到接收器就绪
          this.schedulePendingRetry();
        }
      }).catch((): void => {
        this.schedulePendingRetry();
      });
    } catch (e) {
      this.schedulePendingRetry();
    }
  }

  /**
   * 深链邀请交给网页消费：web 的 lib/joinLink 会把链接存进 pendingJoinLink 并跳到
   * 设置 → 多端同步，再由 SyncPanel 调 /api/sync/pairing/join。整页网页模式下没有
   * 原生 ConnectView 接管这条链接，不投递就等于丢了。
   */
  private deliverJoin(): void {
    const raw = this.pendingJoin;
    if (raw === '' || !this.webReady) return;
    try {
      const arg = JSON.stringify(raw);
      this.controller.runJavaScript(
        `(function(){ try { return window.__engramJoinLink ? String(window.__engramJoinLink(${arg})) : '0'; } catch (e) { return '0'; } })();`
      ).then((result: string): void => {
        // 网页回 true 表示已接收；仍没装好接收器就留着并短暂重试
        if (result === 'true' || result === '"true"') {
          AppStorage.setOrCreate('pendingJoin', '');
          this.deliverAttempts = 0;
          this.clearDeliverTimer();
        } else {
          this.schedulePendingRetry();
        }
      }).catch((): void => {
        this.schedulePendingRetry();
      });
    } catch (e) {
      this.schedulePendingRetry();
    }
  }

  build() {
    Stack({ alignContent: Alignment.Center }) {
      Web({ src: this.url(), controller: this.controller })
        // 去掉组件默认焦点框：整屏 web 内容外层不该出现一圈描边
        .focusBox({ strokeWidth: LengthMetrics.vp(0) })
        .onControllerAttached((): void => {
          if (this.scheme === null) {
            const context = getContext(this) as common.UIAbilityContext;
            this.scheme = new WebAppScheme(context);
            this.scheme.attach(this.controller);
            WebContentBack.attach(this.controller);
            // 系统栏/挖孔安全区桥：必须在网页脚本执行前就位，网页启动时同步调用 insets() 读取
            if (this.systemBarsBridge === null) {
              this.systemBarsBridge = new SystemBarsBridge();
            }
            this.systemBarsBridge.attach(this.controller, WindowChrome.getWindow());
            this.controller.registerJavaScriptProxy(this.systemBarsBridge, 'EngramSystemBars', ['insets', 'setDark']);
            if (this.exportBridge !== null) {
              this.controller.registerJavaScriptProxy(this.exportBridge, 'EngramPageExport',
                ['saveImage', 'printPage']);
            }
            if (this.backupBridge !== null) {
              this.controller.registerJavaScriptProxy(this.backupBridge, '__engramBackup',
                ['exportBackup', 'importBackup']);
            }
            // 自定义 scheme 不是安全上下文，网页拿不到摄像头；扫码交给系统 ScanKit
            if (this.scanBridge !== null) {
              this.scanBridge.attach(this.controller);
              this.controller.registerJavaScriptProxy(this.scanBridge, '__engramScan', ['start']);
            }
          }
        })
        .javaScriptAccess(true)
        .domStorageAccess(true)
        .fileAccess(true)
        .imageAccess(true)
        .databaseAccess(true)
        .onlineImageAccess(true)
        .mixedMode(MixedMode.All)
        .onPageBegin((): void => {
          this.loading = true;
          this.armLoadingTimer();
        })
        .onPageEnd((): void => {
          this.loading = false;
          this.showLoading = false;
          this.clearLoadingTimer();
          this.webReady = true;
          this.systemBarsBridge?.push();
          this.deliverJoin();
          this.deliverInboxRefresh();
          // ArkWeb 加载完会把焦点交给页面布局容器，触发 web 的 :focus-visible 兜底描边，
          // 整页会出现一圈强调色边框。触屏没有键盘焦点，这里只对布局容器去掉描边，
          // 按钮 / 输入框等可交互元素仍保留键盘焦点环。
          try {
            this.controller.runJavaScript(`
              (function () {
                if (document.getElementById('engram-touch-focus')) return;
                var style = document.createElement('style');
                style.id = 'engram-touch-focus';
                style.textContent = ':where(html, body, #app, .content, .reading-preview, .editor-view, .sidebar, .chat-drawer):focus-visible { outline: none !important; }';
                (document.head || document.documentElement).appendChild(style);
              })();
            `);
          } catch (e) {
            // 页面还没就绪时忽略
          }
        })
        .onPermissionRequest((event: OnPermissionRequestEvent): void => {
          void this.grantWebPermission(event);
        })
        .onShowFileSelector((event: OnShowFileSelectorEvent): boolean => {
          void this.pickFiles(event);
          return true;
        })
        .onConsole((event: OnConsoleEvent): boolean => {
          if (event.message) {
            console.info('[webapp-console] ' + event.message.getMessage());
          }
          return false;
        })
        .onErrorReceive((event: OnErrorReceiveEvent): void => {
          if (event.error) {
            this.failed = event.error.getErrorInfo() + '（' + event.error.getErrorCode().toString() + '）';
            this.loading = false;
            this.showLoading = false;
            this.clearLoadingTimer();
          }
        })
        .width('100%')
        .height('100%')

      if (this.showLoading) {
        Column({ space: 10 }) {
          LoadingProgress().width(28).height(28).color(T.ink3(this.isDark()))
          Text('正在加载页面…').fontSize(12).fontColor(T.ink3(this.isDark()))
        }
        .padding(16)
        .backgroundColor(T.canvas(this.isDark()))
        .borderRadius(12)
      }
      if (this.failed !== '') {
        Column({ space: 8 }) {
          Text('页面加载失败').fontSize(14).fontColor(T.danger(this.isDark()))
          Text(this.failed).fontSize(12).fontColor(T.ink2(this.isDark())).maxLines(4)
        }
        .padding(16)
        .backgroundColor(T.pane(this.isDark()))
        .borderRadius(12)
      }
    }
    .width('100%')
    .height('100%')
    .backgroundColor(T.canvas(this.isDark()))
  }

  private url(): string {
    const path = this.path.trim();
    // hash 路由：自定义 scheme 下 history API 不可用，路由状态放在 # 后面
    return 'engram://app/index.html#' + (path === '' ? '/' : path);
  }

  /** 网页要录音（编辑器语音输入）：先拿系统麦克风权限，再授权给页面 */
  private async grantWebPermission(event: OnPermissionRequestEvent): Promise<void> {
    try {
      const resources = event.request.getAccessibleResource();
      let needsMic = false;
      for (const item of resources) {
        if (item.indexOf('MICROPHONE') >= 0 || item.indexOf('AUDIO') >= 0) needsMic = true;
      }
      if (needsMic) {
        const manager = abilityAccessCtrl.createAtManager();
        await manager.requestPermissionsFromUser(getContext(this) as common.UIAbilityContext,
          ['ohos.permission.MICROPHONE']);
      }
      event.request.grant(resources);
    } catch (e) {
      // 用户拒绝时页面自身会收到失败回调
    }
  }

  /** 网页里的 <input type=file>（收集箱上传、编辑器插图）交给系统文件选择器 */
  private async pickFiles(event: OnShowFileSelectorEvent): Promise<void> {
    try {
      const documentPicker = new picker.DocumentViewPicker(getContext(this));
      const uris = await documentPicker.select({ maxSelectNumber: 20 });
      event.result.handleFileList(uris);
    } catch (e) {
      event.result.handleFileList([]);
    }
  }

  private isDark(): boolean {
    return AppStorage.get<boolean>('dark') === true;
  }
}
