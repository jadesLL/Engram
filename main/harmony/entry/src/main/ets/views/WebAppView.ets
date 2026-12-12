import { webview } from '@kit.ArkWeb';
import { common } from '@kit.AbilityKit';
import { WebAppScheme } from '../data/WebAppScheme';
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
  @State failed: string = '';
  private controller: webview.WebviewController = new webview.WebviewController();
  private scheme: WebAppScheme | null = null;

  aboutToAppear(): void {
    // scheme 必须在 Web 引擎初始化前注册；控制器的绑定要等组件挂载（onControllerAttached）
    WebAppScheme.customize();
  }

  build() {
    Stack({ alignContent: Alignment.Center }) {
      Web({ src: this.url(), controller: this.controller })
        .onControllerAttached((): void => {
          if (this.scheme === null) {
            const context = getContext(this) as common.UIAbilityContext;
            this.scheme = new WebAppScheme(context);
            this.scheme.attach(this.controller);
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
        })
        .onPageEnd((): void => {
          this.loading = false;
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
          }
        })
        .width('100%')
        .height('100%')

      if (this.loading) {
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

  private isDark(): boolean {
    return AppStorage.get<boolean>('darkMode') === true;
  }
}
