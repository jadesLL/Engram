import { common } from '@kit.AbilityKit';
import { http } from '@kit.NetworkKit';
import { HubClient } from './HubClient';
import { Prefs } from './Prefs';
import { WindowChrome } from '../theme/WindowChrome';

/**
 * 会话与运行形态（local / hub / member）。
 * local：只用本机库；hub：owner 登录中枢直连；member：绑定中枢令牌，本地库 + 同步。
 */
export class Session {
  static readonly instance: Session = new Session();
  mode: string = 'local';
  configured: boolean = false;
  authed: boolean = false;
  hubUrl: string = '';
  hubName: string = '';
  hubCookie: string = '';
  hubToken: string = '';
  themeMode: string = 'auto';
  dark: boolean = false;
  hub: HubClient = new HubClient();

  private initPromise: Promise<void> | null = null;

  async init(context: common.Context): Promise<void> {
    if (this.initPromise !== null) {
      await this.initPromise;
      return;
    }
    this.initPromise = this.initInternal(context);
    try {
      await this.initPromise;
    } finally {
      this.initPromise = null;
    }
  }

  private async initInternal(context: common.Context): Promise<void> {
    await Prefs.init(context);
    this.mode = await Prefs.get('mode', '');
    this.hubUrl = await Prefs.get('hubUrl', '');
    this.hubName = await Prefs.get('hubName', '');
    this.hubCookie = await Prefs.get('hubCookie', '');
    this.hubToken = await Prefs.get('hubToken', '');
    this.themeMode = await Prefs.get('themeMode', 'auto');
    this.hub.setBase(this.hubUrl);
    this.hub.cookie = this.hubCookie;
    this.hub.bearer = this.hubToken;
    this.dark = this.resolveDark();
    if (this.mode === 'local') {
      this.configured = true;
      this.authed = true;
    } else if (this.mode === 'hub') {
      this.configured = this.hubUrl !== '';
      this.authed = this.hubCookie !== '';
    } else if (this.mode === 'member') {
      this.configured = this.hubUrl !== '';
      this.authed = this.hubToken !== '';
    } else {
      this.configured = false;
      this.authed = false;
      this.mode = 'local';
    }
    this.publish();
  }

  private resolveDark(): boolean {
    if (this.themeMode === 'dark') return true;
    if (this.themeMode === 'light') return false;
    const systemDark = AppStorage.get<boolean>('systemDark');
    return systemDark === true;
  }

  publish(): void {
    AppStorage.setOrCreate('authMode', this.mode);
    AppStorage.setOrCreate('configured', this.configured);
    AppStorage.setOrCreate('authed', this.authed);
    AppStorage.setOrCreate('hubUrl', this.hubUrl);
    AppStorage.setOrCreate('hubName', this.hubName);
    AppStorage.setOrCreate('dark', this.dark);
    AppStorage.setOrCreate('themeMode', this.themeMode);
  }

  async setTheme(mode: string): Promise<void> {
    this.themeMode = mode;
    this.dark = this.resolveDark();
    await Prefs.put('themeMode', mode);
    this.publish();
    WindowChrome.apply(this.dark);
  }

  async applySystemDark(dark: boolean): Promise<void> {
    AppStorage.setOrCreate('systemDark', dark);
    if (this.themeMode === 'auto') {
      this.dark = dark;
      this.publish();
      WindowChrome.apply(this.dark);
    }
  }

  /** 从设置页回到连接页（不清本机库，也不退出当前模式）。 */
  async requestConnect(): Promise<void> {
    this.configured = false;
    AppStorage.setOrCreate('configured', false);
  }

  async enterLocal(): Promise<void> {
    this.mode = 'local';
    this.configured = true;
    this.authed = true;
    await Prefs.put('mode', 'local');
    this.publish();
  }

  async loginHub(url: string, password: string, setup: boolean): Promise<void> {
    await this.hub.login(url, password, setup);
    this.mode = 'hub';
    this.configured = true;
    this.authed = true;
    this.hubUrl = this.hub.baseUrl;
    this.hubCookie = this.hub.cookie;
    this.hubName = this.displayName(this.hubUrl);
    await Prefs.put('mode', 'hub');
    await Prefs.put('hubUrl', this.hubUrl);
    await Prefs.put('hubCookie', this.hubCookie);
    await Prefs.put('hubName', this.hubName);
    this.publish();
  }

  async bindMember(url: string, token: string): Promise<void> {
    this.hub.setBase(url);
    this.hub.bearer = token;
    // 带鉴权的通道通告：令牌无效会直接 401
    await this.hub.json(http.RequestMethod.GET, '/api/sync/announce');
    this.mode = 'member';
    this.configured = true;
    this.authed = true;
    this.hubUrl = this.hub.baseUrl;
    this.hubToken = token;
    this.hubName = this.displayName(this.hubUrl);
    await Prefs.put('mode', 'member');
    await Prefs.put('hubUrl', this.hubUrl);
    await Prefs.put('hubToken', this.hubToken);
    await Prefs.put('hubName', this.hubName);
    // 首次/换中枢：清掉上一个中枢的同步游标与补推标记，
    // 下一轮强制全量对账，并把本机独有的页面/文件补推到中枢
    await Prefs.remove('syncCursor');
    await Prefs.remove('syncLastAt');
    await Prefs.remove('syncBackfillDone');
    await Prefs.remove('syncLastFullAt');
    this.publish();
  }

  /**
   * 解除成员绑定但留在本机库：网页里点「解除绑定」只应回到 local，
   * 不能走 logout（configured=false 会把整页网页换成原生连接页）。
   */
  async unbindMember(): Promise<void> {
    this.mode = 'local';
    this.configured = true;
    this.authed = true;
    this.hubUrl = '';
    this.hubName = '';
    this.hubCookie = '';
    this.hubToken = '';
    this.hub.cookie = '';
    this.hub.bearer = '';
    this.hub.setBase('');
    await Prefs.put('mode', 'local');
    await Prefs.remove('hubUrl');
    await Prefs.remove('hubCookie');
    await Prefs.remove('hubToken');
    await Prefs.remove('hubName');
    await Prefs.remove('syncMemberName');
    this.publish();
  }

  async logout(): Promise<void> {
    if (this.mode === 'hub') await this.hub.logout();
    this.mode = 'local';
    this.configured = false;
    this.authed = false;
    this.hubUrl = '';
    this.hubName = '';
    this.hubCookie = '';
    this.hubToken = '';
    this.hub.cookie = '';
    this.hub.bearer = '';
    this.hub.setBase('');
    await Prefs.remove('mode');
    await Prefs.remove('hubUrl');
    await Prefs.remove('hubCookie');
    await Prefs.remove('hubToken');
    await Prefs.remove('hubName');
    this.publish();
  }

  displayName(url: string): string {
    let clean = url.replace(/^https?:\/\//, '');
    const slash = clean.indexOf('/');
    if (slash >= 0) clean = clean.substring(0, slash);
    return clean === '' ? '中枢' : clean;
  }

  isHub(): boolean {
    return this.mode === 'hub';
  }

  isMember(): boolean {
    return this.mode === 'member';
  }

  isLocal(): boolean {
    return this.mode === 'local';
  }
}
