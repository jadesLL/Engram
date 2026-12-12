import { common } from '@kit.AbilityKit';
import { pasteboard } from '@kit.BasicServicesKit';
import { scanBarcode, scanCore } from '@kit.ScanKit';
import { Nav } from '../app/Nav';
import { AppButton, AppInput, Chip, UI } from '../components/Ui';
import { AppIcon } from '../components/AppIcon';
import { Session } from '../data/Session';
import { SyncService } from '../data/SyncService';
import { parseInviteLink } from '../data/AppLinks';
import { FS, R, S, T } from '../theme/Tokens';

enum ConnectMode {
  Hub = 'hub',
  Member = 'member',
  Local = 'local'
}

@Component
export struct ConnectView {
  @State mode: string = ConnectMode.Hub;
  @State hubUrl: string = '';
  @State password: string = '';
  @State token: string = '';
  @State setup: boolean = false;
  @State busy: boolean = false;
  @State error: string = '';
  @StorageProp('dark') dark: boolean = false;
  @StorageProp('pendingJoin') @Watch('onPendingJoin') pendingJoin: string = '';
  @State scanning: boolean = false;

  aboutToAppear(): void {
    this.hubUrl = AppStorage.get<string>('hubUrl') ?? '';
    this.consumeJoin(this.pendingJoin);
  }

  onPendingJoin(): void {
    this.consumeJoin(this.pendingJoin);
  }

  /** 深链/扫码/粘贴都汇到一处：解析成功就切到成员绑定并填好两栏。 */
  private consumeJoin(raw: string): void {
    if (raw === '') return;
    const invite = parseInviteLink(raw);
    if (invite === null) {
      this.error = '这不是有效的 Engram 邀请链接，应为 engram://join?hub=…&token=…';
      AppStorage.setOrCreate('pendingJoin', '');
      return;
    }
    this.mode = ConnectMode.Member;
    this.hubUrl = invite.hubUrl;
    this.token = invite.token;
    this.error = '';
    UI.toast(invite.name === '' ? '已识别邀请链接，确认后绑定' : '已识别「' + invite.name + '」的邀请链接');
    AppStorage.setOrCreate('pendingJoin', '');
  }

  private async scanJoin(): Promise<void> {
    if (this.scanning) return;
    this.scanning = true;
    this.error = '';
    try {
      const result = await scanBarcode.startScanForResult(getContext(this) as common.Context, {
        scanTypes: [scanCore.ScanType.QR_CODE]
      });
      if (result.originalValue !== '') this.consumeJoin(result.originalValue);
    } catch (e) {
      const message = e instanceof Error ? e.message : '扫码未完成';
      if (message.toLowerCase().indexOf('cancel') < 0) this.error = '扫码失败：' + message;
    } finally {
      this.scanning = false;
    }
  }

  private async pasteJoin(): Promise<void> {
    try {
      const data = await pasteboard.getSystemPasteboard().getData();
      const text = data.getPrimaryText();
      if (text === '') {
        this.error = '剪贴板里没有文本';
        return;
      }
      this.consumeJoin(text);
    } catch (e) {
      this.error = '读取剪贴板失败';
    }
  }

  build() {
    Scroll() {
      Column() {
        Row() {
          Row({ space: 10 }) {
            AppIcon({ name: 'agent', iconSize: 30, color: T.clay(this.dark), weight: 1.5 })
            Text('Engram')
              .fontSize(20)
              .fontWeight(650)
              .fontColor(T.ink(this.dark))
          }
          Blank()
          Row() {
            AppIcon({
              name: this.dark ? 'sun' : 'moon', iconSize: 19, color: T.ink3(this.dark)
            })
          }
          .width(38).height(38)
          .justifyContent(FlexAlign.Center)
          .borderRadius(R.control)
          .onClick((): void => {
            void Session.instance.setTheme(this.dark ? 'light' : 'dark');
          })
        }
        .width('100%')
        .padding({ top: 8, bottom: 20 })

        Text('把知识库带在身边')
          .fontSize(28)
          .fontWeight(650)
          .fontColor(T.ink(this.dark))
          .letterSpacing(-0.4)
          .width('100%')
        Text('连接中枢可在多端之间同步；也可以只用本机离线知识库。')
          .fontSize(FS.body)
          .fontColor(T.ink2(this.dark))
          .lineHeight(22)
          .margin({ top: 8, bottom: 22 })
          .width('100%')

        // 运行形态切换
        Row({ space: 2 }) {
          this.modeTab('连接中枢', ConnectMode.Hub)
          this.modeTab('成员绑定', ConnectMode.Member)
          this.modeTab('仅本机', ConnectMode.Local)
        }
        .padding(3)
        .backgroundColor(T.track(this.dark))
        .borderRadius(R.control)
        .width('100%')

        Column({ space: 12 }) {
          if (this.mode === ConnectMode.Hub) {
            Text('中枢地址')
              .fontSize(FS.small).fontWeight(600).fontColor(T.ink2(this.dark)).width('100%')
            AppInput({
              placeholder: 'http://192.168.1.101:18080',
              value: this.hubUrl,
              onChange: (value: string): void => { this.hubUrl = value; }
            })
            Text('密码')
              .fontSize(FS.small).fontWeight(600).fontColor(T.ink2(this.dark)).width('100%')
            AppInput({
              placeholder: '中枢登录密码',
              value: this.password,
              password: true,
              onChange: (value: string): void => { this.password = value; }
            })
            Row({ space: 8 }) {
              Toggle({ type: ToggleType.Checkbox, isOn: this.setup })
                .selectedColor(T.clay(this.dark))
                .onChange((on: boolean): void => { this.setup = on; })
              Text('中枢尚未初始化（首次使用）')
                .fontSize(FS.small).fontColor(T.ink3(this.dark)).layoutWeight(1)
            }
            .width('100%')
            .margin({ top: 2 })
            AppButton({
              label: this.setup ? '初始化并登录' : '连接中枢',
              kind: 'primary',
              wide: true,
              disabled: this.busy,
              onTap: (): void => { void this.connectHub(); }
            })
            Text('连接后用同一个账号阅读知识库、使用 Agent；离线时仍可切换到本机模式。')
              .fontSize(FS.caption).fontColor(T.ink3(this.dark)).lineHeight(17)
          } else if (this.mode === ConnectMode.Member) {
            Text('中枢地址')
              .fontSize(FS.small).fontWeight(600).fontColor(T.ink2(this.dark)).width('100%')
            AppInput({
              placeholder: 'http://192.168.1.101:18080',
              value: this.hubUrl,
              onChange: (value: string): void => { this.hubUrl = value; }
            })
            Text('成员令牌')
              .fontSize(FS.small).fontWeight(600).fontColor(T.ink2(this.dark)).width('100%')
            AppInput({
              placeholder: 'lsync_…（中枢 › 同步群组里复制）',
              value: this.token,
              password: true,
              onChange: (value: string): void => { this.token = value; }
            })
            Row({ space: 8 }) {
              AppButton({
                label: this.scanning ? '扫码中…' : '扫码绑定',
                icon: 'scan',
                kind: 'secondary',
                disabled: this.scanning,
                onTap: (): void => { void this.scanJoin(); }
              })
              AppButton({
                label: '粘贴邀请链接',
                icon: 'link',
                kind: 'secondary',
                onTap: (): void => { void this.pasteJoin(); }
              })
            }
            .width('100%')
            AppButton({
              label: '绑定并开始同步',
              kind: 'primary',
              wide: true,
              disabled: this.busy,
              onTap: (): void => { void this.bindMember(); }
            })
            Text('成员绑定只同步知识库内容，不能修改中枢的模型 Key、成员与服务器设置。')
              .fontSize(FS.caption).fontColor(T.ink3(this.dark)).lineHeight(17)
          } else {
            Row({ space: 8 }) {
              Chip({ text: '本地优先', tone: 'pine' })
              Chip({ text: '无需网络', tone: 'slate' })
            }
            .width('100%')
            Text('知识库保存在本机应用目录，Markdown 与附件是事实源。之后可在设置里再绑定中枢。')
              .fontSize(FS.body).fontColor(T.ink2(this.dark)).lineHeight(22)
              .width('100%')
            AppButton({
              label: '开始使用',
              kind: 'primary',
              wide: true,
              disabled: this.busy,
              onTap: (): void => { void this.enterLocal(); }
            })
          }
          if (this.error !== '') {
            Text(this.error)
              .fontSize(FS.small)
              .fontColor(T.danger(this.dark))
              .backgroundColor(T.dangerSoft(this.dark))
              .borderRadius(R.control)
              .padding(S.sm)
              .width('100%')
          }
          if (this.busy) {
            Row({ space: 8 }) {
              LoadingProgress().width(18).height(18).color(T.clay(this.dark))
              Text('正在连接…').fontSize(FS.small).fontColor(T.ink3(this.dark))
            }
            .width('100%')
            .justifyContent(FlexAlign.Center)
          }
        }
        .alignItems(HorizontalAlign.Start)
        .padding(S.lg)
        .backgroundColor(T.pane(this.dark))
        .borderRadius(R.card + 2)
        .border({ width: 1, color: T.rule(this.dark) })
        .width('100%')
        .margin({ top: S.md })

        Text('Engram  ·  本地优先的个人知识库')
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
          .margin({ top: 26, bottom: 20 })
      }
      .width('100%')
      .padding({ left: 20, right: 20 })
    }
    .width('100%')
    .height('100%')
    .scrollBar(BarState.Off)
  }

  @Builder
  modeTab(label: string, value: string): void {
    Text(label)
      .fontSize(FS.small)
      .fontWeight(this.mode === value ? 650 : 500)
      .fontColor(this.mode === value ? T.ink(this.dark) : T.ink3(this.dark))
      .textAlign(TextAlign.Center)
      .layoutWeight(1)
      .height(32)
      .borderRadius(6)
      .backgroundColor(this.mode === value ? T.pane(this.dark) : 'rgba(0,0,0,0)')
      .onClick((): void => {
        this.mode = value;
        this.error = '';
      })
  }

  private async connectHub(): Promise<void> {
    if (this.hubUrl.trim() === '' || this.password === '') {
      this.error = '请填写中枢地址和密码';
      return;
    }
    this.busy = true;
    this.error = '';
    try {
      await Session.instance.loginHub(this.hubUrl, this.password, this.setup);
      Nav.apply([{ route: 'home', param: '' }]);
      UI.toast('已连接 ' + Session.instance.hubName);
    } catch (error) {
      this.error = error instanceof Error ? error.message : '连接失败';
    } finally {
      this.busy = false;
    }
  }

  private async bindMember(): Promise<void> {
    if (this.hubUrl.trim() === '' || this.token.trim() === '') {
      this.error = '请填写中枢地址和成员令牌';
      return;
    }
    this.busy = true;
    this.error = '';
    try {
      await Session.instance.bindMember(this.hubUrl, this.token.trim());
      Nav.apply([{ route: 'home', param: '' }]);
      UI.toast('成员绑定成功，开始同步');
      void SyncService.syncNow();
    } catch (error) {
      this.error = error instanceof Error ? error.message : '绑定失败';
    } finally {
      this.busy = false;
    }
  }

  private async enterLocal(): Promise<void> {
    this.busy = true;
    this.error = '';
    try {
      await Session.instance.enterLocal();
      Nav.apply([{ route: 'home', param: '' }]);
    } catch (error) {
      this.error = error instanceof Error ? error.message : '初始化失败';
    } finally {
      this.busy = false;
    }
  }
}
