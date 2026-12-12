import { bundleManager } from '@kit.AbilityKit';
import { pasteboard } from '@kit.BasicServicesKit';
import { picker, fileIo as fs } from '@kit.CoreFileKit';
import { image } from '@kit.ImageKit';
import { generateBarcode, scanCore } from '@kit.ScanKit';
import { AppIcon } from '../components/AppIcon';
import { AppButton, EngramPanel, LoadingRow, SectionLabel, UI } from '../components/Ui';
import { SheetOverlay } from '../components/SheetOverlay';
import { Nav } from '../app/Nav';
import { Repo } from '../data/Repo';
import { Session } from '../data/Session';
import { SyncService } from '../data/SyncService';
import { Notify } from '../data/Notify';
import { AppLock } from '../data/AppLock';
import { Prefs } from '../data/Prefs';
import {
  AgentStatus, ConsoleCustomProvider, ConsoleModelOption, ConsoleModels, ConsolePluginEntry,
  ConsolePluginsPayload, ConsolePreset, ConsolePresetsPayload, ConsoleStatus, FeatureFlags,
  SpeechAsrPayload, SpeechProtocol, SpeechStatus, SyncInvitePayload, SyncPeer, UpdateCheckPayload,
  UpdateStatePayload, VideoConfigPayload
} from '../data/Models';
import { BoardConfigPayload, RestoreResult, SyncLogEntry, TrashItem } from '../data/HubClient';
import { FS, R, S, T } from '../theme/Tokens';

interface ThemeOption {
  key: string;
  label: string;
}

const THEMES: ThemeOption[] = [
  { key: 'auto', label: '跟随系统' },
  { key: 'light', label: '浅色' },
  { key: 'dark', label: '深色' }
];

const DEFAULT_FEATURES: FeatureFlags = {
  agent: false, agentAdmin: false, agentConsole: false, videoConfig: false, agentAccess: false,
  jobs: false, onlyOffice: false, serverUpdate: false, apkUpdate: false, ddns: false, backup: false,
  fileExtraction: false
};

@Component
export struct SettingsView {
  @StorageProp('dark') dark: boolean = false;
  @StorageProp('authMode') mode: string = 'local';
  @StorageProp('hubUrl') hubUrl: string = '';
  @StorageProp('hubName') hubName: string = '';
  @StorageProp('themeMode') themeMode: string = 'auto';
  @StorageProp('syncState') syncState: string = 'idle';
  @StorageProp('syncDetail') syncDetail: string = '';
  @StorageProp('syncLastAt') syncLastAt: string = '';
  @StorageProp('syncPending') syncPending: number = 0;
  @StorageProp('statPages') statPages: number = 0;
  @StorageProp('statFiles') statFiles: number = 0;
  @StorageProp('statInbox') statInbox: number = 0;
  @StorageProp('statWords') statWords: number = 0;
  @StorageProp('appVersion') version: string = '';
  @State syncing: boolean = false;
  @State features: FeatureFlags = DEFAULT_FEATURES;
  @State agentStatus: AgentStatus | null = null;
  @State consoleStatus: ConsoleStatus | null = null;
  @State consoleModels: ConsoleModels | null = null;
  @State consolePlugins: ConsolePluginsPayload | null = null;
  @State consolePresets: ConsolePresetsPayload | null = null;
  @State consolePluginBusy: string = '';
  @State speech: SpeechStatus | null = null;
  @State speechPayload: SpeechAsrPayload | null = null;
  @State video: VideoConfigPayload | null = null;
  @State updateState: UpdateStatePayload | null = null;
  @State updateCheck: UpdateCheckPayload | null = null;
  @State remoteLoading: boolean = false;
  @State remoteError: string = '';
  @State checkingUpdate: boolean = false;
  @State videoSaving: boolean = false;
  @State showAsr: boolean = false;
  @State asrSaving: boolean = false;
  @State asrProtocol: string = '';
  @State asrBaseUrl: string = '';
  @State asrModel: string = '';
  @State asrName: string = '';
  @State asrKey: string = '';
  @State synonymsText: string = '';
  @State synonymsLoadedText: string = '';
  @State synonymsSaving: boolean = false;
  @State showSynonyms: boolean = false;
  @State boardAutoDays: number = -1;
  @State boardOptions: number[] = [0, 1, 2, 3, 7];
  @State boardSaving: boolean = false;
  @State showBoard: boolean = false;
  @State showPassword: boolean = false;
  @State oldPassword: string = '';
  @State newPassword: string = '';
  @State pwdSaving: boolean = false;
  @State settingsQuery: string = '';
  @State showSyncLog: boolean = false;
  @State syncLogLoading: boolean = false;
  @State syncLogError: string = '';
  @State syncLogEntries: SyncLogEntry[] = [];
  @State syncLogTotal: number = 0;
  @State syncLogLevel: string = '';
  @State showTrash: boolean = false;
  @State trashLoading: boolean = false;
  @State trashBusy: boolean = false;
  @State trashError: string = '';
  @State trashItems: TrashItem[] = [];
  @State trashCount: number = 0;
  @State trashSize: number = 0;
  @State trashDeleteId: string = '';
  @State trashEmptyArmed: boolean = false;
  @State showConsole: boolean = false;
  @State consoleSaving: boolean = false;
  @State consoleError: string = '';
  @State consoleApiKey: string = '';
  @State consoleBaseUrl: string = '';
  @State showProviderEdit: boolean = false;
  @State providerEditId: string = '';
  @State providerDisplayName: string = '';
  @State providerBaseUrl: string = '';
  @State providerApiKey: string = '';
  @State providerModels: string = '';
  @State providerDeleteId: string = '';
  @State showBackup: boolean = false;
  @StorageProp('arkWebContent') arkWebContent: boolean = true;
  @State backupBusy: boolean = false;
  @State backupPassword: string = '';
  @State backupData: ArrayBuffer | null = null;
  @State backupName: string = '';
  @State backupMessage: string = '';
  @State backupError: string = '';
  @State notifyOn: boolean = true;
  @State lockOn: boolean = false;
  @State showInvite: boolean = false;
  @State inviteLoading: boolean = false;
  @State inviteError: string = '';
  @State invitePeers: SyncPeer[] = [];
  @State invitePeerId: string = '';
  @State inviteLink: string = '';
  @State inviteQr: image.PixelMap | null = null;

  aboutToAppear(): void {
    void this.loadStats();
    this.loadVersion();
    void this.loadRemote();
    void this.loadLocalToggles();
  }

  private async loadLocalToggles(): Promise<void> {
    this.notifyOn = await Prefs.getBool('notifyAgentQuestion', true);
    this.lockOn = await Prefs.getBool('appLock', false);
  }

  private async toggleNotify(on: boolean): Promise<void> {
    this.notifyOn = on;
    await Notify.setEnabled(on);
    if (on) UI.toast('已开启；应用在后台收到 Agent 提问时会发通知');
  }

  private async toggleLock(on: boolean): Promise<void> {
    if (on) {
      const ok = await AppLock.enable();
      this.lockOn = AppLock.isEnabled();
      if (!ok) UI.toast('未完成系统验证，或设备还没有录入 PIN/指纹/人脸');
      else UI.toast('应用锁已开启');
    } else {
      await AppLock.disable();
      this.lockOn = false;
      UI.toast('应用锁已关闭');
    }
  }

  loadVersion(): void {
    try {
      const info = bundleManager.getBundleInfoForSelfSync(bundleManager.BundleFlag.GET_BUNDLE_INFO_DEFAULT);
      const name = info.versionName;
      AppStorage.setOrCreate('appVersion', (name !== undefined && name !== null && name !== '') ? name : '1.5.24');
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.error('[engram] settings version failed: ' + message);
      AppStorage.setOrCreate('appVersion', '1.5.24');
    }
  }

  async loadStats(): Promise<void> {
    try {
      const value = await Repo.stats();
      AppStorage.setOrCreate('statPages', value.pages);
      AppStorage.setOrCreate('statFiles', value.files);
      AppStorage.setOrCreate('statInbox', value.inbox);
      AppStorage.setOrCreate('statWords', value.words);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.error('[engram] settings stats failed: ' + message);
    }
  }

  async loadRemote(): Promise<void> {
    if (this.mode === 'local') return;
    this.remoteLoading = true;
    this.remoteError = '';
    try {
      const caps = await Repo.hub().capabilities();
      this.features = caps.features;
    } catch (e) {
      this.remoteError = e instanceof Error ? e.message : '能力位读取失败';
    }
    try {
      this.agentStatus = await Repo.hub().assistantStatus();
    } catch (e) {
      // Agent 状态不可用不影响其他设置
    }
    try {
      this.consoleStatus = await Repo.hub().consoleStatus();
    } catch (e) {
      // 控制台可能未启用
    }
    try {
      this.consoleModels = await Repo.hub().consoleModels();
    } catch (e) {
      // 模型未配置
    }
    try {
      this.speech = await Repo.hub().speechStatus();
      this.speechPayload = await Repo.hub().speechAsrConfig();
    } catch (e) {
      // 语音服务不可用
    }
    try {
      this.video = await Repo.hub().videoConfig();
    } catch (e) {
      // 视频理解未启用
    }
    try {
      this.updateState = await Repo.hub().updateState();
    } catch (e) {
      // 更新服务不可用
    }
    try {
      const payload = await Repo.hub().settings();
      const value = payload.settings === undefined || payload.settings.search_synonyms === undefined
        ? '' : payload.settings.search_synonyms;
      this.synonymsText = value;
      this.synonymsLoadedText = value;
    } catch (e) {
      // 设置读取失败时保持空编辑器
    }
    try {
      const board = await Repo.hub().boardConfig();
      this.boardAutoDays = board.autoDays === undefined ? -1 : board.autoDays;
      if (board.options !== undefined && board.options.length > 0) this.boardOptions = board.options;
    } catch (e) {
      // 看板配置不可用
    }
    this.remoteLoading = false;
  }

  build() {
    Stack({ alignContent: Alignment.TopStart }) {
      Scroll() {
        Column({ space: 16 }) {
          Column({ space: 4 }) {
            Text('设置')
              .fontSize(25)
              .fontWeight(650)
              .fontColor(T.ink(this.dark))
            Text('连接、Agent、外设与更新')
              .fontSize(FS.small)
              .fontColor(T.ink2(this.dark))
          }
          .alignItems(HorizontalAlign.Start)
          .width('100%')

          Row({ space: 7 }) {
            AppIcon({ name: 'search', iconSize: 15, color: T.ink3(this.dark) })
            TextInput({ placeholder: '搜索设置…', text: this.settingsQuery })
              .fontSize(FS.small)
              .fontColor(T.ink(this.dark))
              .placeholderColor(T.ink3(this.dark))
              .backgroundColor('rgba(0,0,0,0)')
              .padding(0)
              .layoutWeight(1)
              .height(34)
              .onChange((value: string): void => { this.settingsQuery = value; })
            if (this.settingsQuery !== '') {
              Text('×')
                .fontSize(FS.caption)
                .fontColor(T.ink3(this.dark))
                .onClick((): void => { this.settingsQuery = ''; })
            }
          }
          .padding({ left: 11, right: 11 })
          .backgroundColor(T.composer(this.dark))
          .borderRadius(R.control)
          .border({ width: 1, color: T.rule(this.dark) })
          .width('100%')

          if (this.matches('连接 中枢 账号 账户 密码 成员 绑定 退出')) {
            this.accountCard()
          }
          if (this.mode === 'member' && this.matches('同步 成员 对账 补推')) {
            this.syncCard()
          }
          if (this.mode !== 'local' && this.matches('agent 模型 控制台 dsh 权限 自动化')) {
            this.agentCard()
          }
          if (this.mode !== 'local' && this.matches('外设 语音 视频 识别 麦克风')) {
            this.peripheralCard()
          }
          if (this.mode !== 'local' && this.matches('更多 同义词 看板 密码 筛选 搜索')) {
            this.moreCard()
          }
          if (this.mode !== 'local' && this.matches('更新 版本 镜像 升级')) {
            this.updateCard()
          }
          if (this.mode !== 'local' && this.matches('更新 版本 镜像 升级') && this.remoteError !== '') {
            Text(this.remoteError)
              .fontSize(FS.caption)
              .fontColor(T.danger(this.dark))
              .width('100%')
          }
          if (this.matches('外观 主题 浅色 深色 跟随系统')) {
            this.appearanceCard()
          }
          if (this.matches('数据 页面 字数 原始资料 收集箱 统计')) {
            this.dataCard(this.statPages, this.statFiles, this.statInbox, this.statWords)
          }
          if (this.matches('关于 版本 运行形态 数据模型')) {
            this.aboutCard(this.version)
          }
          if (this.queryEmptyResult()) {
            Text('没有匹配的设置项')
              .fontSize(FS.small)
              .fontColor(T.ink3(this.dark))
              .padding({ top: 20, bottom: 20 })
              .width('100%')
              .textAlign(TextAlign.Center)
          }
          Column().height(8)
        }
        .width('100%')
        .padding({ left: S.lg, right: S.lg, top: S.sm })
      }
      .width('100%')
      .height('100%')
      .scrollBar(BarState.Off)

      if (this.showAsr) {
        this.asrSheet()
      }
      if (this.showSynonyms) {
        this.synonymsSheet()
      }
      if (this.showBoard) {
        this.boardSheet()
      }
      if (this.showPassword) {
        this.passwordSheet()
      }
      if (this.showSyncLog) {
        this.syncLogSheet()
      }
      if (this.showTrash) {
        this.trashSheet()
      }
      if (this.showConsole) {
        this.consoleSheet()
      }
      if (this.showBackup) {
        this.backupSheet()
      }
      if (this.showProviderEdit) {
        this.providerSheet()
      }
      if (this.showInvite) {
        this.inviteSheet()
      }
    }
    .width('100%')
    .height('100%')
  }

  @Builder
  accountCard(): void {
    EngramPanel({ pad: 16 }) {
      Column({ space: 12 }) {
        Row({ space: 10 }) {
          Row() {
            AppIcon({
              name: this.mode === 'local' ? 'lock' : 'server',
              iconSize: 22,
              color: T.ink(this.dark),
              weight: 1.7
            })
          }
          .width(36).height(36)
          .borderRadius(8)
          .backgroundColor(T.track(this.dark))
          .justifyContent(FlexAlign.Center)
          Column({ space: 3 }) {
            Text(this.modeLabel())
              .fontSize(FS.body)
              .fontWeight(650)
              .fontColor(T.ink(this.dark))
            Text(this.mode === 'local' ? '数据保存在本机，可随时绑定中枢' : this.hubName)
              .fontSize(FS.caption)
              .fontColor(T.ink3(this.dark))
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
          }
          .alignItems(HorizontalAlign.Start)
          .layoutWeight(1)
        }
        .width('100%')

        if (this.mode !== 'local') {
          Row({ space: 6 }) {
            Text(this.hubUrl)
              .fontSize(FS.caption)
              .fontColor(T.ink3(this.dark))
              .layoutWeight(1)
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
            Text('更换')
              .fontSize(FS.small)
              .fontWeight(600)
              .fontColor(T.clayDeep(this.dark))
              .onClick((): void => { void Session.instance.requestConnect(); })
          }
          .width('100%')
        } else {
          AppButton({
            label: '绑定中枢',
            icon: 'link',
            kind: 'secondary',
            wide: true,
            onTap: (): void => { void Session.instance.requestConnect(); }
          })
        }

        Divider().color(T.rule(this.dark)).strokeWidth(1)

        Text('退出当前会话')
          .fontSize(FS.small)
          .fontColor(T.danger(this.dark))
          .onClick((): void => { void this.logout(); })
      }
      .width('100%')
    }
  }

  @Builder
  syncCard(): void {
    EngramPanel({ pad: 16 }) {
      Column({ space: 10 }) {
        Row({ space: 8 }) {
          AppIcon({ name: 'sync', iconSize: 18, color: T.ink2(this.dark), weight: 1.7 })
          Text('成员同步')
            .fontSize(FS.body)
            .fontWeight(650)
            .fontColor(T.ink(this.dark))
            .layoutWeight(1)
          Text(this.syncLabel())
            .fontSize(FS.caption)
            .fontColor(this.syncColor())
        }
        .width('100%')
        Text(this.syncDetail === '' ? '知识库与中枢保持对齐；离线改动会在下次同步时补推。' : this.syncDetail)
          .fontSize(FS.small)
          .fontColor(T.ink3(this.dark))
          .lineHeight(19)
          .maxLines(3)
        Row({ space: 10 }) {
          Text(this.syncLastAt === '' ? '尚未同步' : '上次同步 ' + this.relative(this.syncLastAt))
            .fontSize(FS.caption)
            .fontColor(T.ink3(this.dark))
            .layoutWeight(1)
          if (this.syncPending > 0) {
            Text(this.syncPending.toString() + ' 项待推')
              .fontSize(FS.caption)
              .fontColor(T.clayDeep(this.dark))
          }
          AppButton({
            label: this.syncing ? '同步中…' : '立即同步',
            kind: 'secondary',
            disabled: this.syncing,
            onTap: (): void => { void this.syncNow(); }
          })
        }
        .width('100%')
      }
      .width('100%')
    }
  }

  @Builder
  agentCard(): void {
    Column({ space: 8 }) {
      Row({ space: 6 }) {
        SectionLabel({ text: 'Agent 与自动化' })
        if (this.remoteLoading) {
          LoadingProgress().width(14).height(14).color(T.clay(this.dark))
        }
      }
      .width('100%')
      EngramPanel({ pad: 14 }) {
        Column({ space: 9 }) {
          if (this.agentStatus !== null) {
            this.statusRow('agent', '内置 Agent',
              this.agentStatus.modelConfigured ? '已配置模型' : '尚未配置模型',
              this.agentStatus.modelConfigured ? T.pine(this.dark) : T.warn(this.dark))
            this.statusRow('sparkles', 'DSH 运行时',
              this.agentStatus.dshVersion === '' ? '未检测到' : this.agentStatus.dshVersion,
              T.ink2(this.dark))
            this.statusRow('server', 'Agent 权限',
              this.agentStatus.permission.mode, T.ink2(this.dark))
          } else {
            this.statusRow('agent', '内置 Agent', '状态不可用', T.ink3(this.dark))
          }
          if (this.consoleStatus !== null) {
            this.statusRow('server', '控制台',
              this.consoleStatus.running ? '运行中' : (this.consoleStatus.error === undefined ? '未运行' : '启动失败'),
              this.consoleStatus.running ? T.pine(this.dark) : T.ink3(this.dark))
          }
          if (this.consoleModels !== null) {
            this.statusRow('sparkles', '默认模型', this.defaultModelText(), T.ink2(this.dark))
            if (this.consoleModels.official !== null) {
              this.statusRow('lock', this.consoleModels.official.title,
                this.consoleModels.official.apiKey.configured ? 'API Key 已配置' : 'API Key 未配置',
                this.consoleModels.official.apiKey.configured ? T.pine(this.dark) : T.warn(this.dark))
            }
          }
          Divider().color(T.rule(this.dark)).strokeWidth(1)
          Row({ space: 8 }) {
            AppButton({
              label: '打开 Agent',
              icon: 'agent',
              kind: 'secondary',
              onTap: (): void => Nav.tab('agent')
            })
            AppButton({
              label: '任务看板',
              icon: 'list',
              kind: 'secondary',
              onTap: (): void => Nav.go('tasks')
            })
          }
          .width('100%')
        }
        .width('100%')
      }
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
  }

  @Builder
  peripheralCard(): void {
    Column({ space: 8 }) {
      SectionLabel({ text: '外设接入' })
      EngramPanel({ pad: 14 }) {
        Column({ space: 10 }) {
          Row({ space: 10 }) {
            Row() {
              AppIcon({ name: 'agent', iconSize: 18, color: T.ink2(this.dark), weight: 1.7 })
            }
            .width(32).height(32)
            .borderRadius(7)
            .backgroundColor(T.track(this.dark))
            .justifyContent(FlexAlign.Center)
            Column({ space: 2 }) {
              Text('语音输入')
                .fontSize(FS.body)
                .fontWeight(600)
                .fontColor(T.ink(this.dark))
              Text(this.speechText())
                .fontSize(FS.caption)
                .fontColor(T.ink3(this.dark))
                .maxLines(2)
            }
            .alignItems(HorizontalAlign.Start)
            .layoutWeight(1)
            if (this.speech !== null) {
              Text('配置')
                .fontSize(FS.caption)
                .fontWeight(650)
                .fontColor(T.clayDeep(this.dark))
                .onClick((): void => this.openAsr())
            }
          }
          .width('100%')

          Divider().color(T.rule(this.dark)).strokeWidth(1)

          Row({ space: 10 }) {
            Row() {
              AppIcon({ name: 'eye', iconSize: 18, color: T.ink2(this.dark), weight: 1.7 })
            }
            .width(32).height(32)
            .borderRadius(7)
            .backgroundColor(T.track(this.dark))
            .justifyContent(FlexAlign.Center)
            Column({ space: 2 }) {
              Text('视频理解')
                .fontSize(FS.body)
                .fontWeight(600)
                .fontColor(T.ink(this.dark))
              Text(this.videoText())
                .fontSize(FS.caption)
                .fontColor(T.ink3(this.dark))
                .maxLines(2)
            }
            .alignItems(HorizontalAlign.Start)
            .layoutWeight(1)
            if (this.video !== null) {
              Toggle({ type: ToggleType.Switch, isOn: this.video.status.enabled })
                .selectedColor(T.pine(this.dark))
                .onChange((isOn: boolean): void => { void this.setVideo(isOn); })
            }
          }
          .width('100%')

          if (this.video !== null && this.video.status.missing.length > 0) {
            Text('缺少：' + this.video.status.missing.join('、'))
              .fontSize(FS.caption)
              .fontColor(T.warn(this.dark))
          }
          if (this.speech !== null && this.speech.hint !== '') {
            Text(this.speech.hint)
              .fontSize(FS.caption)
              .fontColor(T.ink3(this.dark))
              .lineHeight(17)
          }
        }
        .width('100%')
      }
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
  }

  @Builder
  moreCard(): void {
    Column({ space: 8 }) {
      SectionLabel({ text: '更多设置' })
      EngramPanel({ pad: 14 }) {
        Column({ space: 2 }) {
          this.moreRow('search', '搜索同义词',
            this.synonymsText.trim() === '' ? '未配置' : '已配置 ' + this.synonymsText.split('\n').length.toString() + ' 组',
            (): void => { this.showSynonyms = true; })
          this.moreRow('list', '任务看板自动提炼', this.boardLabel(this.boardAutoDays),
            (): void => { this.showBoard = true; })
          this.moreRow('sync', '同步日志', '查看最近的推送、对账与失败记录',
            (): void => { void this.openSyncLog(); })
          this.switchRow('agent', 'Agent 提问通知',
            this.notifyOn ? '应用在后台时，Agent 需要你拍板会发系统通知' : '关闭后只在应用内显示提问',
            this.notifyOn, (on: boolean): void => { void this.toggleNotify(on); })
          this.switchRow('lock', '应用锁',
            this.lockOn ? '启动或后台超过 1 分钟回来需系统验证' : '用系统 PIN / 指纹 / 人脸保护本机知识库',
            this.lockOn, (on: boolean): void => { void this.toggleLock(on); })
          if (this.mode === 'hub') {
            this.moreRow('scan', '成员邀请二维码', '给成员设备生成扫码绑定二维码',
              (): void => { void this.openInvite(); })
            this.moreRow('server', 'Agent 控制台', '默认模型、提供商与 API Key',
              (): void => { void this.openConsole(); })
            this.moreRow('download', '备份与恢复', '导出整库 zip；恢复需重启中枢',
              (): void => { this.openBackup(); })
            this.moreRow('trash', '回收站', '恢复或永久删除已删除的页面与文件',
              (): void => { void this.openTrash(); })
          }
          if (this.mode === 'hub') {
            this.moreRow('lock', '修改中枢密码', '密码修改后其他设备需要重新登录',
              (): void => { this.showPassword = true; })
          }
        }
        .width('100%')
      }
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
  }

  @Builder
  moreRow(icon: string, label: string, detail: string, action: () => void): void {    Row({ space: 10 }) {
      Row() {
        AppIcon({ name: icon, iconSize: 17, color: T.ink2(this.dark), weight: 1.7 })
      }
      .width(32).height(32)
      .borderRadius(7)
      .backgroundColor(T.track(this.dark))
      .justifyContent(FlexAlign.Center)
      Column({ space: 2 }) {
        Text(label)
          .fontSize(FS.body)
          .fontWeight(600)
          .fontColor(T.ink(this.dark))
        Text(detail)
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)
      AppIcon({ name: 'chevron-right', iconSize: 16, color: T.ink3(this.dark) })
    }
    .width('100%')
    .padding({ top: 8, bottom: 8 })
    .onClick((): void => action())
  }

  @Builder
  switchRow(icon: string, label: string, detail: string, value: boolean,
    onChange: (on: boolean) => void): void {
    Row({ space: 10 }) {
      Row() {
        AppIcon({ name: icon, iconSize: 17, color: T.ink2(this.dark), weight: 1.7 })
      }
      .width(32).height(32)
      .borderRadius(7)
      .backgroundColor(T.track(this.dark))
      .justifyContent(FlexAlign.Center)
      Column({ space: 2 }) {
        Text(label)
          .fontSize(FS.body)
          .fontWeight(600)
          .fontColor(T.ink(this.dark))
        Text(detail)
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
          .maxLines(2)
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)
      Toggle({ type: ToggleType.Switch, isOn: value })
        .selectedColor(T.clay(this.dark))
        .onChange((on: boolean): void => onChange(on))
    }
    .width('100%')
    .padding({ top: 8, bottom: 8 })
  }

  @Builder
  updateCard(): void {
    Column({ space: 8 }) {
      SectionLabel({ text: '版本与更新' })
      EngramPanel({ pad: 14 }) {
        Column({ space: 8 }) {
          this.dataRow('本机版本', this.version === '' ? '开发版' : this.version)
          if (this.updateState !== null) {
            this.dataRow('中枢版本', this.updateState.currentVersion === '' ? '未知' : this.updateState.currentVersion)
            this.dataRow('镜像通道', this.updateState.imageTag === '' ? '默认' : this.updateState.imageTag)
          }
          Row({ space: 8 }) {
            AppButton({
              label: this.checkingUpdate ? '检查中…' : '检查更新',
              icon: 'refresh',
              kind: 'secondary',
              disabled: this.checkingUpdate,
              onTap: (): void => { void this.checkUpdate(); }
            })
            Text('手机端只做检查；镜像更新在桌面/Docker 端执行')
              .fontSize(FS.caption)
              .fontColor(T.ink3(this.dark))
              .lineHeight(17)
              .layoutWeight(1)
          }
          .width('100%')
          if (this.updateCheck !== null) {
            if (this.updateCheck.error !== undefined && this.updateCheck.error !== '') {
              Text(this.updateCheck.error)
                .fontSize(FS.caption)
                .fontColor(T.danger(this.dark))
                .width('100%')
            } else if (this.updateCheck.hasUpdate) {
              Column({ space: 3 }) {
                Text('发现新版本 ' + (this.updateCheck.latestVersion === undefined || this.updateCheck.latestVersion === null ? (this.updateCheck.releaseTag === undefined || this.updateCheck.releaseTag === null ? '' : this.updateCheck.releaseTag) : this.updateCheck.latestVersion))
                  .fontSize(FS.small)
                  .fontWeight(650)
                  .fontColor(T.clayDeep(this.dark))
                if (this.updateCheck.releaseNotes !== undefined && this.updateCheck.releaseNotes !== '') {
                  Text(this.updateCheck.releaseNotes)
                    .fontSize(FS.caption)
                    .fontColor(T.ink2(this.dark))
                    .lineHeight(17)
                    .maxLines(5)
                }
              }
              .alignItems(HorizontalAlign.Start)
              .width('100%')
            } else if (this.updateCheck.latestVersion !== undefined &&
              this.updateCheck.latestVersion !== null && this.updateCheck.latestVersion !== '') {
              Text('已是最新版本 ' + this.updateCheck.latestVersion)
                .fontSize(FS.caption)
                .fontColor(T.pine(this.dark))
            } else {
              Text('远端未返回可用版本号；当前通道暂时无法判断是否有新版本')
                .fontSize(FS.caption)
                .fontColor(T.ink3(this.dark))
            }
            if (this.updateCheck.warning !== undefined && this.updateCheck.warning !== '') {
              Text(this.updateCheck.warning)
                .fontSize(FS.caption)
                .fontColor(T.warn(this.dark))
                .width('100%')
            }
          }
        }
        .width('100%')
      }
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
  }

  @Builder
  appearanceCard(): void {
    Column({ space: 8 }) {
      SectionLabel({ text: '外观' })
      EngramPanel({ pad: 14 }) {
        Column({ space: 10 }) {
          Row({ space: 8 }) {
            ForEach(THEMES, (opt: ThemeOption) => {
              Text(opt.label)
                .fontSize(FS.small)
                .fontWeight(this.themeMode === opt.key ? 650 : 500)
                .fontColor(this.themeMode === opt.key ? T.ink(this.dark) : T.ink3(this.dark))
                .backgroundColor(this.themeMode === opt.key ? T.track(this.dark) : 'rgba(0,0,0,0)')
                .borderRadius(R.control)
                .padding({ left: 12, right: 12, top: 7, bottom: 7 })
                .layoutWeight(1)
                .textAlign(TextAlign.Center)
                .onClick((): void => { void Session.instance.setTheme(opt.key); })
            }, (opt: ThemeOption): string => opt.key)
          }
          .width('100%')
          Text('鸿蒙原生端与桌面/手机共用暖纸 + 墨色 + 陶土的设计令牌。')
            .fontSize(FS.caption)
            .fontColor(T.ink3(this.dark))
        }
        .width('100%')
      }
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
  }

  @Builder
  dataCard(pages: number, files: number, inbox: number, words: number): void {
    Column({ space: 8 }) {
      SectionLabel({ text: '数据' })
      EngramPanel({ pad: 14 }) {
        Column({ space: 8 }) {
          this.dataRow('页面', pages.toString())
          this.dataRow('原始资料', files.toString())
          this.dataRow('收集箱', inbox.toString())
          this.dataRow('总字数', words.toString())
          Divider().color(T.rule(this.dark)).strokeWidth(1)
          Text('本机数据位于应用沙箱 engram/brain，Markdown 与附件是事实源；卸载应用会删除本机数据。')
            .fontSize(FS.caption)
            .fontColor(T.ink3(this.dark))
            .lineHeight(17)
        }
        .width('100%')
      }
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
  }

  @Builder
  dataRow(label: string, value: string): void {
    Row() {
      Text(label).fontSize(FS.small).fontColor(T.ink2(this.dark)).layoutWeight(1)
      Text(value).fontSize(FS.small).fontColor(T.ink(this.dark)).fontFamily('monospace')
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
    }
    .width('100%')
  }

  @Builder
  statusRow(icon: string, label: string, value: string, color: string): void {
    Row({ space: 7 }) {
      AppIcon({ name: icon, iconSize: 13, color: T.ink3(this.dark), weight: 1.6 })
      Text(label).fontSize(FS.small).fontColor(T.ink2(this.dark)).layoutWeight(1)
      Text(value)
        .fontSize(FS.caption)
        .fontColor(color)
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
    }
    .width('100%')
  }

  @Builder
  aboutCard(version: string): void {
    Column({ space: 8 }) {
      SectionLabel({ text: '关于' })
      EngramPanel({ pad: 14 }) {
        Column({ space: 8 }) {
          this.dataRow('版本', version === '' ? '开发版' : version)
          this.dataRow('运行形态', this.arkWebContent ? 'HarmonyOS NEXT · ArkTS 壳 + ArkWeb 内容层' : 'HarmonyOS NEXT · ArkUI 原生')
          this.dataRow('数据模型', 'Markdown 事实源 + SQLite 索引')
          this.switchRow('book', '网页内容层',
            this.arkWebContent ? '阅读与编辑使用网页版（与安卓一致）' : '使用原生阅读与编辑',
            this.arkWebContent, (on: boolean): void => { void this.toggleArkWebContent(on); })
          this.moreRow('book', '实验：ArkWeb 阅读页', '同一份 Web 构建渲染，验证对齐方案',
            (): void => { void this.openWebReader(); })
          Text('Engram · 本地优先的个人知识库')
            .fontSize(FS.caption)
            .fontColor(T.ink3(this.dark))
            .padding({ top: 2 })
        }
        .width('100%')
      }
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
  }

  @Builder
  synonymsSheet(): void {
    SheetOverlay({
      title: '搜索同义词',
      onClose: (): void => {
        if (!this.synonymsSaving) this.showSynonyms = false;
      }
    }) {
      Column({ space: 10 }) {
        Text('每行一组，用逗号分隔。搜到任意一个词时，同组其他词也会参与检索。')
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
          .lineHeight(18)
          .width('100%')
        TextArea({
          placeholder: '部署,上线,发布\n服务器,主机,服务端,Server',
          text: this.synonymsText
        })
          .fontSize(FS.small)
          .fontColor(T.ink(this.dark))
          .placeholderColor(T.ink3(this.dark))
          .backgroundColor(T.composer(this.dark))
          .borderRadius(R.control)
          .border({ width: 1, color: T.rule(this.dark) })
          .height(190)
          .width('100%')
          .padding(10)
          .enabled(!this.synonymsSaving)
          .onChange((value: string): void => { this.synonymsText = value; })
        Row({ space: 8 }) {
          AppButton({
            label: '放弃修改',
            kind: 'secondary',
            onTap: (): void => {
              this.synonymsText = this.synonymsLoadedText;
              this.showSynonyms = false;
            }
          })
          AppButton({
            label: this.synonymsSaving ? '保存中…' : '保存同义词',
            kind: 'primary',
            disabled: this.synonymsSaving || this.synonymsText === this.synonymsLoadedText,
            onTap: (): void => { void this.saveSynonyms(); }
          })
        }
        .width('100%')
        .justifyContent(FlexAlign.End)
        Column().height(8)
      }
      .width('100%')
    }
  }

  @Builder
  boardSheet(): void {
    SheetOverlay({
      title: '任务看板自动提炼',
      onClose: (): void => {
        if (!this.boardSaving) this.showBoard = false;
      }
    }) {
      Column({ space: 2 }) {
        ForEach(this.boardOptions, (days: number) => {
          Row({ space: 10 }) {
            Row() {
              if (this.boardAutoDays === days) {
                AppIcon({ name: 'check', iconSize: 13, color: T.onAction(this.dark), weight: 2.1 })
              }
            }
            .width(21).height(21)
            .borderRadius(11)
            .justifyContent(FlexAlign.Center)
            .border({ width: 1.5, color: this.boardAutoDays === days ? T.action(this.dark) : T.rule2(this.dark) })
            .backgroundColor(this.boardAutoDays === days ? T.action(this.dark) : 'rgba(0,0,0,0)')
            Text(this.boardLabel(days))
              .fontSize(FS.body)
              .fontWeight(this.boardAutoDays === days ? 650 : 550)
              .fontColor(T.ink(this.dark))
              .layoutWeight(1)
          }
          .width('100%')
          .padding({ left: 8, right: 8, top: 10, bottom: 10 })
          .borderRadius(R.control)
          .onClick((): void => { this.boardAutoDays = days; })
        }, (days: number): string => days.toString())
        Row({ space: 8 }) {
          AppButton({
            label: '取消',
            kind: 'secondary',
            onTap: (): void => { this.showBoard = false; }
          })
          AppButton({
            label: this.boardSaving ? '保存中…' : '保存',
            kind: 'primary',
            disabled: this.boardSaving || this.boardAutoDays < 0,
            onTap: (): void => { void this.saveBoard(); }
          })
        }
        .width('100%')
        .justifyContent(FlexAlign.End)
        .margin({ top: 8 })
        Column().height(8)
      }
      .width('100%')
    }
  }

  @Builder
  passwordSheet(): void {
    SheetOverlay({
      title: '修改中枢密码',
      onClose: (): void => {
        if (!this.pwdSaving) this.showPassword = false;
      }
    }) {
      Column({ space: 10 }) {
        TextInput({ placeholder: '原密码', text: this.oldPassword })
          .type(InputType.Password)
          .fontSize(FS.body)
          .fontColor(T.ink(this.dark))
          .placeholderColor(T.ink3(this.dark))
          .backgroundColor(T.composer(this.dark))
          .borderRadius(R.control)
          .border({ width: 1, color: T.rule(this.dark) })
          .height(42)
          .padding({ left: 10, right: 10 })
          .enabled(!this.pwdSaving)
          .onChange((value: string): void => { this.oldPassword = value; })
        TextInput({ placeholder: '新密码（至少 6 位）', text: this.newPassword })
          .type(InputType.Password)
          .fontSize(FS.body)
          .fontColor(T.ink(this.dark))
          .placeholderColor(T.ink3(this.dark))
          .backgroundColor(T.composer(this.dark))
          .borderRadius(R.control)
          .border({ width: 1, color: T.rule(this.dark) })
          .height(42)
          .padding({ left: 10, right: 10 })
          .enabled(!this.pwdSaving)
          .onChange((value: string): void => { this.newPassword = value; })
        Text('修改后其他设备上的登录会失效，需要重新输入新密码。')
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
          .lineHeight(17)
          .width('100%')
        Row({ space: 8 }) {
          AppButton({
            label: '取消',
            kind: 'secondary',
            onTap: (): void => { this.showPassword = false; }
          })
          AppButton({
            label: this.pwdSaving ? '提交中…' : '修改密码',
            kind: 'primary',
            disabled: this.pwdSaving || this.oldPassword === '' || this.newPassword.length < 6,
            onTap: (): void => { void this.savePassword(); }
          })
        }
        .width('100%')
        .justifyContent(FlexAlign.End)
        Column().height(8)
      }
      .width('100%')
    }
  }

  private matches(keywords: string): boolean {
    const query = this.settingsQuery.trim().toLowerCase();
    if (query === '') return true;
    return keywords.toLowerCase().includes(query);
  }

  private queryEmptyResult(): boolean {
    const query = this.settingsQuery.trim();
    if (query === '') return false;
    const groups: string[] = [
      '连接 中枢 账号 账户 密码 成员 绑定 退出',
      '同步 成员 对账 补推',
      'agent 模型 控制台 dsh 权限 自动化',
      '外设 语音 视频 识别 麦克风',
      '更多 同义词 看板 密码 筛选 搜索',
      '更新 版本 镜像 升级',
      '外观 主题 浅色 深色 跟随系统',
      '数据 页面 字数 原始资料 收集箱 统计',
      '关于 版本 运行形态 数据模型'
    ];
    for (const keywords of groups) {
      if (this.matches(keywords)) return false;
    }
    return true;
  }

  private boardLabel(days: number): string {    if (days < 0) return '未读取到配置';
    if (days === 0) return '关闭自动提炼';
    return days.toString() + ' 天后自动重新提炼';
  }

  private async saveSynonyms(): Promise<void> {
    if (this.synonymsSaving) return;
    this.synonymsSaving = true;
    try {
      await Repo.hub().saveSettings({ search_synonyms: this.synonymsText });
      this.synonymsLoadedText = this.synonymsText;
      this.showSynonyms = false;
      UI.toast('同义词已保存');
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '保存失败');
    } finally {
      this.synonymsSaving = false;
    }
  }

  private async saveBoard(): Promise<void> {
    if (this.boardSaving || this.boardAutoDays < 0) return;
    this.boardSaving = true;
    try {
      const next: BoardConfigPayload = await Repo.hub().saveBoardConfig(this.boardAutoDays);
      this.boardAutoDays = next.autoDays === undefined ? this.boardAutoDays : next.autoDays;
      this.showBoard = false;
      UI.toast(this.boardAutoDays === 0 ? '已关闭自动提炼' : '已保存自动提炼档位');
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '保存失败');
    } finally {
      this.boardSaving = false;
    }
  }

  private async savePassword(): Promise<void> {
    if (this.pwdSaving) return;
    if (this.newPassword.length < 6) {
      UI.toast('新密码至少 6 位');
      return;
    }
    this.pwdSaving = true;
    try {
      await Repo.hub().changePassword(this.oldPassword, this.newPassword);
      this.showPassword = false;
      this.oldPassword = '';
      this.newPassword = '';
      UI.toast('密码已修改');
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '修改失败');
    } finally {
      this.pwdSaving = false;
    }
  }

  @Builder
  backupSheet(): void {
    SheetOverlay({
      title: '备份与恢复',
      onClose: (): void => {
        if (!this.backupBusy) this.showBackup = false;
      }
    }) {
      Column({ space: 10 }) {
        Text('导出会把 wiki.db 与原始资料/页面打成一个 zip；恢复只解压到暂存目录，中枢重启后才换入，不会影响当前运行的数据。')
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
          .lineHeight(18)
          .width('100%')
        Row({ space: 8 }) {
          if (this.backupBusy) {
            LoadingProgress().width(14).height(14).color(T.clay(this.dark))
          }
          AppButton({
            label: '导出整库备份',
            icon: 'download',
            kind: 'secondary',
            disabled: this.backupBusy,
            onTap: (): void => { void this.exportBackup(); }
          })
        }
        .width('100%')

        Divider().color(T.rule(this.dark)).strokeWidth(1)

        Text('恢复备份')
          .fontSize(FS.caption)
          .fontWeight(650)
          .fontColor(T.ink3(this.dark))
          .width('100%')
        TextInput({ placeholder: '中枢登录密码（用于确认恢复）', text: this.backupPassword })
          .type(InputType.Password)
          .fontSize(FS.small)
          .fontColor(T.ink(this.dark))
          .placeholderColor(T.ink3(this.dark))
          .backgroundColor(T.composer(this.dark))
          .borderRadius(R.control)
          .border({ width: 1, color: T.rule(this.dark) })
          .height(38)
          .padding({ left: 9, right: 9 })
          .enabled(!this.backupBusy)
          .onChange((value: string): void => { this.backupPassword = value; })
        Row({ space: 8 }) {
          AppButton({
            label: this.backupName === '' ? '选择备份 zip' : this.backupName,
            icon: 'upload',
            kind: 'secondary',
            disabled: this.backupBusy,
            onTap: (): void => { void this.pickBackup(); }
          })
          AppButton({
            label: '恢复',
            kind: 'danger',
            disabled: this.backupBusy || this.backupData === null || this.backupPassword === '',
            onTap: (): void => { void this.restoreBackup(); }
          })
        }
        .width('100%')
        if (this.backupMessage !== '') {
          Text(this.backupMessage)
            .fontSize(FS.caption)
            .fontColor(T.pine(this.dark))
            .width('100%')
        }
        if (this.backupError !== '') {
          Text(this.backupError)
            .fontSize(FS.caption)
            .fontColor(T.danger(this.dark))
            .width('100%')
        }
        Column().height(8)
      }
      .width('100%')
    }
  }

  private openBackup(): void {
    this.showBackup = true;
    this.backupPassword = '';
    this.backupData = null;
    this.backupName = '';
    this.backupMessage = '';
    this.backupError = '';
  }

  private async exportBackup(): Promise<void> {
    if (this.backupBusy) return;
    this.backupBusy = true;
    this.backupError = '';
    this.backupMessage = '';
    try {
      const data = await Repo.hub().backupArchive();
      const date = new Date().toISOString().substring(0, 10);
      const pickerInstance = new picker.DocumentViewPicker(getContext(this));
      const uris = await pickerInstance.save({
        newFileNames: ['engram-backup-' + date + '.zip'],
        fileSuffixChoices: ['ZIP|.zip']
      });
      if (uris.length === 0) return;
      const file = fs.openSync(uris[0], fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC);
      try {
        fs.writeSync(file.fd, data);
      } finally {
        fs.closeSync(file);
      }
      this.backupMessage = '备份已导出';
    } catch (e) {
      this.backupError = e instanceof Error ? e.message : '导出失败';
    } finally {
      this.backupBusy = false;
    }
  }

  private async pickBackup(): Promise<void> {
    if (this.backupBusy) return;
    try {
      const pickerInstance = new picker.DocumentViewPicker(getContext(this));
      const uris = await pickerInstance.select({
        maxSelectNumber: 1,
        fileSuffixFilters: ['ZIP|.zip']
      });
      if (uris.length === 0) return;
      const file = fs.openSync(uris[0], fs.OpenMode.READ_ONLY);
      const stat = fs.statSync(uris[0]);
      const buffer = new ArrayBuffer(stat.size);
      try {
        fs.readSync(file.fd, buffer);
      } finally {
        fs.closeSync(file);
      }
      this.backupData = buffer;
      const raw = uris[0];
      this.backupName = raw.substring(raw.lastIndexOf('/') + 1);
      this.backupMessage = '';
      this.backupError = '';
    } catch (e) {
      this.backupError = e instanceof Error ? e.message : '读取备份失败';
    }
  }

  private async restoreBackup(): Promise<void> {
    if (this.backupBusy || this.backupData === null || this.backupPassword === '') return;
    this.backupBusy = true;
    this.backupError = '';
    this.backupMessage = '';
    try {
      const result: RestoreResult = await Repo.hub().restoreArchive(this.backupData, this.backupPassword);
      if (result.ok === true) {
        this.backupMessage = result.needsRestart === true
          ? '备份已解压，重启中枢后生效' : '备份已恢复';
      } else {
        this.backupError = result.error === undefined ? '恢复失败' : result.error;
      }
    } catch (e) {
      this.backupError = e instanceof Error ? e.message : '恢复失败';
    } finally {
      this.backupBusy = false;
    }
  }

  @Builder
  consoleSheet(): void {
    SheetOverlay({
      title: 'Agent 控制台',
      onClose: (): void => {
        if (!this.consoleSaving) this.showConsole = false;
      }
    }) {
      Column({ space: 10 }) {
        if (this.consoleModels === null) {
          LoadingRow({ text: '正在读取控制台配置…' })
        } else if (this.consoleModels.writable !== true) {
          Text('当前中枢的 Agent 控制台不允许从这台设备修改。')
            .fontSize(FS.small)
            .fontColor(T.ink3(this.dark))
            .width('100%')
        } else {
          Text('默认模型')
            .fontSize(FS.caption)
            .fontWeight(650)
            .fontColor(T.ink3(this.dark))
            .width('100%')
          Column({ space: 1 }) {
            ForEach(this.consoleModelOptions(), (option: ConsoleModelOption) => {
              Row({ space: 8 }) {
                AppIcon({
                  name: this.consoleModelSelected(option) ? 'check' : 'sparkles',
                  iconSize: 15,
                  color: this.consoleModelSelected(option) ? T.pine(this.dark) : T.ink3(this.dark),
                  weight: 1.8
                })
                Column({ space: 2 }) {
                  Text(option.label)
                    .fontSize(FS.small)
                    .fontWeight(this.consoleModelSelected(option) ? 650 : 500)
                    .fontColor(T.ink(this.dark))
                    .maxLines(1)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                    .width('100%')
                  Text(option.provider)
                    .fontSize(10)
                    .fontColor(T.ink3(this.dark))
                    .width('100%')
                }
                .alignItems(HorizontalAlign.Start)
                .layoutWeight(1)
              }
              .width('100%')
              .padding({ left: 7, right: 7, top: 7, bottom: 7 })
              .borderRadius(R.control)
              .backgroundColor(this.consoleModelSelected(option) ? T.track(this.dark) : 'rgba(0,0,0,0)')
              .onClick((): void => { void this.pickConsoleDefault(option); })
            }, (option: ConsoleModelOption): string => option.provider + ':' + option.value)
          }
          .width('100%')

          Divider().color(T.rule(this.dark)).strokeWidth(1)

          Text(this.consoleModels.official === null ? '官方模型' : this.consoleModels.official.title + ' 官方')
            .fontSize(FS.caption)
            .fontWeight(650)
            .fontColor(T.ink3(this.dark))
            .width('100%')
          TextInput({
            placeholder: this.consoleModels.official !== null && this.consoleModels.official.apiKey.configured
              ? 'API Key 已配置，留空保持不变' : '填入 API Key',
            text: this.consoleApiKey
          })
            .type(InputType.Password)
            .fontSize(FS.small)
            .fontColor(T.ink(this.dark))
            .placeholderColor(T.ink3(this.dark))
            .backgroundColor(T.composer(this.dark))
            .borderRadius(R.control)
            .border({ width: 1, color: T.rule(this.dark) })
            .height(38)
            .padding({ left: 9, right: 9 })
            .enabled(!this.consoleSaving)
            .onChange((value: string): void => { this.consoleApiKey = value; })
          TextInput({
            placeholder: this.consoleModels.official === null ? 'API 地址（可空）' : this.consoleModels.official.baseURL.placeholder,
            text: this.consoleBaseUrl
          })
            .fontSize(FS.small)
            .fontColor(T.ink(this.dark))
            .placeholderColor(T.ink3(this.dark))
            .backgroundColor(T.composer(this.dark))
            .borderRadius(R.control)
            .border({ width: 1, color: T.rule(this.dark) })
            .height(38)
            .padding({ left: 9, right: 9 })
            .enabled(!this.consoleSaving)
            .onChange((value: string): void => { this.consoleBaseUrl = value; })
          Row({ space: 8 }) {
            AppButton({
              label: '清除 Key',
              kind: 'secondary',
              disabled: this.consoleSaving,
              onTap: (): void => { void this.clearConsoleOfficialKey(); }
            })
            AppButton({
              label: this.consoleSaving ? '保存中…' : '保存官方配置',
              kind: 'primary',
              disabled: this.consoleSaving,
              onTap: (): void => { void this.saveConsoleOfficial(); }
            })
          }
          .width('100%')
          .justifyContent(FlexAlign.End)

          Divider().color(T.rule(this.dark)).strokeWidth(1)

          Row({ space: 6 }) {
            Text('自定义提供商')
              .fontSize(FS.caption)
              .fontWeight(650)
              .fontColor(T.ink3(this.dark))
              .layoutWeight(1)
            Text('+ 添加')
              .fontSize(FS.caption)
              .fontColor(T.clayDeep(this.dark))
              .onClick((): void => { this.openProvider(null); })
          }
          .width('100%')
          ForEach(this.consoleCustomProviders(), (provider: ConsoleCustomProvider) => {
            Row({ space: 8 }) {
              AppIcon({ name: 'server', iconSize: 16, color: T.ink2(this.dark), weight: 1.6 })
              Column({ space: 2 }) {
                Text(provider.displayName)
                  .fontSize(FS.small)
                  .fontWeight(600)
                  .fontColor(T.ink(this.dark))
                  .maxLines(1)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
                  .width('100%')
                Text(provider.id + ' · ' + provider.models.length.toString() + ' 个模型' +
                  (provider.apiKeyConfigured ? ' · Key 已配置' : ' · Key 未配置'))
                  .fontSize(10)
                  .fontColor(T.ink3(this.dark))
                  .maxLines(1)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
                  .width('100%')
              }
              .alignItems(HorizontalAlign.Start)
              .layoutWeight(1)
              Text('编辑')
                .fontSize(FS.caption)
                .fontColor(T.clayDeep(this.dark))
                .onClick((): void => { this.openProvider(provider); })
              Text(this.providerDeleteId === provider.id ? '确认删除' : '删除')
                .fontSize(FS.caption)
                .fontColor(T.danger(this.dark))
                .onClick((): void => { void this.deleteConsoleProvider(provider); })
            }
            .width('100%')
            .padding({ top: 7, bottom: 7 })
            .border({ width: { bottom: 1 }, color: T.rule(this.dark) })
          }, (provider: ConsoleCustomProvider): string => provider.id)

          if (this.consolePresets !== null && this.consolePresets.presets.length > 0) {
            Divider().color(T.rule(this.dark)).strokeWidth(1)
            Text('Agent 预设')
              .fontSize(FS.caption)
              .fontWeight(650)
              .fontColor(T.ink3(this.dark))
              .width('100%')
            ForEach(this.consolePresets.presets, (preset: ConsolePreset) => {
              Row({ space: 8 }) {
                Row() {
                  if (this.consolePresets !== null && this.consolePresets.selected === preset.id) {
                    AppIcon({ name: 'check', iconSize: 11, color: T.onAction(this.dark), weight: 2.2 })
                  }
                }
                .width(20).height(20)
                .borderRadius(10)
                .justifyContent(FlexAlign.Center)
                .border({
                  width: 1.5,
                  color: this.consolePresets !== null && this.consolePresets.selected === preset.id
                    ? T.action(this.dark) : T.rule2(this.dark)
                })
                .backgroundColor(this.consolePresets !== null && this.consolePresets.selected === preset.id
                  ? T.action(this.dark) : 'rgba(0,0,0,0)')
                Column({ space: 2 }) {
                  Row({ space: 6 }) {
                    Text(preset.title)
                      .fontSize(FS.small)
                      .fontWeight(600)
                      .fontColor(T.ink(this.dark))
                    if (preset.tag !== undefined && preset.tag !== '') {
                      Text(preset.tag)
                        .fontSize(10)
                        .fontColor(T.clayDeep(this.dark))
                    }
                    if (preset.broken !== undefined && preset.broken !== '') {
                      Text('不可用')
                        .fontSize(10)
                        .fontColor(T.danger(this.dark))
                    }
                  }
                  Text(preset.description)
                    .fontSize(10)
                    .fontColor(T.ink3(this.dark))
                    .maxLines(2)
                }
                .alignItems(HorizontalAlign.Start)
                .layoutWeight(1)
              }
              .width('100%')
              .padding({ top: 7, bottom: 7 })
              .onClick((): void => { void this.pickConsolePreset(preset); })
            }, (preset: ConsolePreset): string => preset.id)
          }

          if (this.consolePlugins !== null) {
            Divider().color(T.rule(this.dark)).strokeWidth(1)
            Row({ space: 6 }) {
              Text('插件')
                .fontSize(FS.caption)
                .fontWeight(650)
                .fontColor(T.ink3(this.dark))
                .layoutWeight(1)
              Text(this.consolePlugins.inventory.length.toString() + ' 个')
                .fontSize(10)
                .fontColor(T.ink3(this.dark))
            }
            .width('100%')
            ForEach(this.consolePlugins.inventory, (entry: ConsolePluginEntry) => {
              Row({ space: 8 }) {
                AppIcon({ name: 'server', iconSize: 16, color: T.ink2(this.dark), weight: 1.6 })
                Column({ space: 2 }) {
                  Text(entry.title)
                    .fontSize(FS.small)
                    .fontWeight(600)
                    .fontColor(T.ink(this.dark))
                    .maxLines(1)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                    .width('100%')
                  Text(entry.status + (entry.description !== '' ? ' · ' + entry.description : ''))
                    .fontSize(10)
                    .fontColor(T.ink3(this.dark))
                    .maxLines(2)
                    .width('100%')
                }
                .alignItems(HorizontalAlign.Start)
                .layoutWeight(1)
                if (this.consolePluginBusy === entry.entryId) {
                  LoadingProgress().width(16).height(16).color(T.clay(this.dark))
                } else {
                  Toggle({ type: ToggleType.Switch, isOn: entry.enabled })
                    .selectedColor(T.clay(this.dark))
                    .enabled(this.consolePlugins !== null && this.consolePlugins.writable === true)
                    .onChange((): void => { void this.toggleConsolePlugin(entry); })
                }
              }
              .width('100%')
              .padding({ top: 7, bottom: 7 })
              .border({ width: { bottom: 1 }, color: T.rule(this.dark) })
            }, (entry: ConsolePluginEntry): string => entry.entryId)
          }
        }
        if (this.consoleError !== '') {
          Text(this.consoleError)
            .fontSize(FS.caption)
            .fontColor(T.danger(this.dark))
            .width('100%')
        }
        Column().height(8)
      }
      .width('100%')
    }
  }

  @Builder
  inviteSheet(): void {
    SheetOverlay({
      title: '成员邀请二维码',
      onClose: (): void => {
        if (this.inviteQr !== null) {
          this.inviteQr.release();
          this.inviteQr = null;
        }
        this.showInvite = false;
      }
    }) {
      Column({ space: 10 }) {
        Text('选择一台成员设备，生成带绑定令牌的二维码。对方打开 Engram → 成员绑定 → 扫码绑定即可。')
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
          .lineHeight(18)
          .width('100%')
        if (this.inviteLoading) {
          LoadingRow({ text: '正在读取成员…' })
        }
        if (this.inviteError !== '') {
          Text(this.inviteError).fontSize(FS.small).fontColor(T.danger(this.dark)).width('100%')
        }
        if (this.invitePeers.length === 0 && !this.inviteLoading) {
          Text('还没有成员设备。请先在桌面/Docker 中枢的「多端同步」里添加成员。')
            .fontSize(FS.small).fontColor(T.ink3(this.dark)).width('100%')
        }
        ForEach(this.invitePeers, (peer: SyncPeer) => {
          Row({ space: 8 }) {
            AppIcon({ name: 'server', iconSize: 16, color: T.ink2(this.dark), weight: 1.6 })
            Column({ space: 2 }) {
              Text(peer.name).fontSize(FS.small).fontWeight(600).fontColor(T.ink(this.dark))
              Text(peer.online ? '在线' : '离线 · ' +
                (peer.last_seen_at === null || peer.last_seen_at === '' ? '从未连接' : peer.last_seen_at))
                .fontSize(10).fontColor(peer.online ? T.pine(this.dark) : T.ink3(this.dark))
            }
            .alignItems(HorizontalAlign.Start)
            .layoutWeight(1)
            Text(this.invitePeerId === peer.id ? '刷新二维码' : '生成二维码')
              .fontSize(FS.caption)
              .fontColor(T.clayDeep(this.dark))
              .onClick((): void => { void this.makeInvite(peer); })
          }
          .width('100%')
          .padding({ top: 7, bottom: 7 })
          .border({ width: { bottom: 1 }, color: T.rule(this.dark) })
        }, (peer: SyncPeer): string => peer.id)
        if (this.inviteQr !== null) {
          Column({ space: 8 }) {
            Image(this.inviteQr)
              .width(220).height(220)
              .objectFit(ImageFit.Contain)
              .backgroundColor('#FFFFFF')
              .borderRadius(8)
            Text('二维码含绑定令牌，请只发给这台设备。')
              .fontSize(10).fontColor(T.ink3(this.dark))
            Row({ space: 8 }) {
              AppButton({
                label: '复制邀请链接',
                icon: 'link',
                kind: 'secondary',
                onTap: (): void => { void this.copyInvite(); }
              })
              AppButton({
                label: '刷新',
                icon: 'refresh',
                kind: 'secondary',
                onTap: (): void => {
                  const peer = this.invitePeers.find((item: SyncPeer): boolean => item.id === this.invitePeerId);
                  if (peer !== undefined) void this.makeInvite(peer);
                }
              })
            }
          }
          .width('100%')
          .alignItems(HorizontalAlign.Start)
          .padding({ top: 6 })
        }
        Column().height(8)
      }
      .width('100%')
    }
  }

  private async openInvite(): Promise<void> {
    this.showInvite = true;
    this.inviteLoading = true;
    this.inviteError = '';
    this.invitePeerId = '';
    this.inviteLink = '';
    if (this.inviteQr !== null) {
      this.inviteQr.release();
      this.inviteQr = null;
    }
    try {
      const payload = await Repo.hub().syncPeers();
      this.invitePeers = payload.peers;
    } catch (e) {
      this.inviteError = e instanceof Error ? e.message : '成员列表读取失败';
    } finally {
      this.inviteLoading = false;
    }
  }

  private async makeInvite(peer: SyncPeer): Promise<void> {
    if (this.invitePeerId === peer.id && this.inviteQr !== null) return;
    this.inviteError = '';
    try {
      const payload: SyncInvitePayload = await Repo.hub().syncInvite(peer.id);
      this.invitePeerId = peer.id;
      this.inviteLink = payload.link;
      if (this.inviteQr !== null) {
        this.inviteQr.release();
        this.inviteQr = null;
      }
      this.inviteQr = await generateBarcode.createBarcode(payload.qrText, {
        scanType: scanCore.ScanType.QR_CODE,
        width: 520,
        height: 520
      });
    } catch (e) {
      this.inviteError = e instanceof Error ? e.message : '二维码生成失败';
    }
  }

  private async copyInvite(): Promise<void> {
    if (this.inviteLink === '') return;
    try {
      await pasteboard.getSystemPasteboard().setData(pasteboard.createPlainTextData(this.inviteLink));
      UI.toast('邀请链接已复制');
    } catch (e) {
      UI.toast('复制失败');
    }
  }

  @Builder
  providerSheet(): void {
    SheetOverlay({
      title: this.providerEditId === '' ? '添加提供商' : '编辑提供商',
      onClose: (): void => {
        if (!this.consoleSaving) this.showProviderEdit = false;
      }
    }) {
      Column({ space: 8 }) {
        TextInput({ placeholder: '提供商 ID（小写字母/短横线）', text: this.providerEditId })
          .fontSize(FS.small)
          .fontColor(T.ink(this.dark))
          .placeholderColor(T.ink3(this.dark))
          .backgroundColor(T.composer(this.dark))
          .borderRadius(R.control)
          .border({ width: 1, color: T.rule(this.dark) })
          .height(38)
          .padding({ left: 9, right: 9 })
          .enabled(this.providerEditId === '')
          .onChange((value: string): void => { this.providerEditId = value; })
        TextInput({ placeholder: '显示名', text: this.providerDisplayName })
          .fontSize(FS.small)
          .fontColor(T.ink(this.dark))
          .placeholderColor(T.ink3(this.dark))
          .backgroundColor(T.composer(this.dark))
          .borderRadius(R.control)
          .border({ width: 1, color: T.rule(this.dark) })
          .height(38)
          .padding({ left: 9, right: 9 })
          .onChange((value: string): void => { this.providerDisplayName = value; })
        TextInput({ placeholder: 'API 地址（https://…）', text: this.providerBaseUrl })
          .fontSize(FS.small)
          .fontColor(T.ink(this.dark))
          .placeholderColor(T.ink3(this.dark))
          .backgroundColor(T.composer(this.dark))
          .borderRadius(R.control)
          .border({ width: 1, color: T.rule(this.dark) })
          .height(38)
          .padding({ left: 9, right: 9 })
          .onChange((value: string): void => { this.providerBaseUrl = value; })
        TextInput({ placeholder: 'API Key（留空保持不变）', text: this.providerApiKey })
          .type(InputType.Password)
          .fontSize(FS.small)
          .fontColor(T.ink(this.dark))
          .placeholderColor(T.ink3(this.dark))
          .backgroundColor(T.composer(this.dark))
          .borderRadius(R.control)
          .border({ width: 1, color: T.rule(this.dark) })
          .height(38)
          .padding({ left: 9, right: 9 })
          .onChange((value: string): void => { this.providerApiKey = value; })
        TextInput({ placeholder: '模型 ID，用逗号分隔', text: this.providerModels })
          .fontSize(FS.small)
          .fontColor(T.ink(this.dark))
          .placeholderColor(T.ink3(this.dark))
          .backgroundColor(T.composer(this.dark))
          .borderRadius(R.control)
          .border({ width: 1, color: T.rule(this.dark) })
          .height(38)
          .padding({ left: 9, right: 9 })
          .onChange((value: string): void => { this.providerModels = value; })
        Row({ space: 8 }) {
          AppButton({
            label: '取消',
            kind: 'secondary',
            disabled: this.consoleSaving,
            onTap: (): void => { this.showProviderEdit = false; }
          })
          AppButton({
            label: this.consoleSaving ? '保存中…' : '保存提供商',
            kind: 'primary',
            disabled: this.consoleSaving,
            onTap: (): void => { void this.saveConsoleProvider(); }
          })
        }
        .width('100%')
        .justifyContent(FlexAlign.End)
        Column().height(8)
      }
      .width('100%')
    }
  }

  private async toggleArkWebContent(on: boolean): Promise<void> {
    AppStorage.setOrCreate('arkWebContent', on);
    await Prefs.put('arkWebContent', on);
  }

  /** 实验入口：用 ArkWeb 加载同一份 web 构建，先拿第一篇页面验证渲染与交互 */
  private async openWebReader(): Promise<void> {
    try {
      const pages = await Repo.listPages('');
      if (pages.length === 0) {
        UI.toast('本地库里还没有页面，先新建一篇');
        return;
      }
      Nav.go('webapp', '/page/' + pages[0].id);
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '打开失败');
    }
  }

  private async openConsole(): Promise<void> {
    this.showConsole = true;
    this.consoleError = '';
    this.consoleApiKey = '';
    this.consoleBaseUrl = '';
    if (this.consoleModels === null) {
      await this.reloadConsoleModels();
    } else if (this.consoleModels.official !== null) {
      this.consoleBaseUrl = this.consoleModels.official.baseURL.value;
    }
    await this.reloadConsoleExtras();
  }

  private async reloadConsoleExtras(): Promise<void> {
    if (this.consolePlugins === null) {
      try {
        this.consolePlugins = await Repo.hub().consolePlugins();
      } catch (e) {
        this.consolePlugins = null;
      }
    }
    if (this.consolePresets === null) {
      try {
        this.consolePresets = await Repo.hub().consolePresets();
      } catch (e) {
        this.consolePresets = null;
      }
    }
  }

  private async toggleConsolePlugin(entry: ConsolePluginEntry): Promise<void> {
    if (this.consolePluginBusy !== '' || this.consolePlugins === null || this.consolePlugins.writable !== true) return;
    this.consolePluginBusy = entry.entryId;
    const next = !entry.enabled;
    try {
      this.consolePlugins = await Repo.hub().toggleConsolePlugin('bundle', entry.entryId, next);
      UI.toast(entry.title + (next ? ' 已启用' : ' 已停用'));
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '插件开关失败');
    } finally {
      this.consolePluginBusy = '';
    }
  }

  private async pickConsolePreset(preset: ConsolePreset): Promise<void> {
    if (this.consolePresets === null || this.consolePresets.writable !== true) return;
    if (this.consolePresets.selected === preset.id) return;
    try {
      this.consolePresets = await Repo.hub().saveConsolePresetDefault(
        preset.id, this.consolePresets.revision);
      UI.toast('新任务默认使用「' + preset.title + '」');
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '预设保存失败');
    }
  }

  private async reloadConsoleModels(): Promise<void> {
    try {
      const payload = await Repo.hub().consoleModels();
      this.consoleModels = payload;
      this.consoleBaseUrl = payload.official === null ? '' : payload.official.baseURL.value;
    } catch (e) {
      this.consoleError = e instanceof Error ? e.message : '控制台读取失败';
    }
  }

  private consoleModelOptions(): ConsoleModelOption[] {
    if (this.consoleModels === null || this.consoleModels.default === null ||
      this.consoleModels.default.modelOptions === undefined) {
      return [];
    }
    return this.consoleModels.default.modelOptions;
  }

  private consoleModelSelected(option: ConsoleModelOption): boolean {
    if (this.consoleModels === null || this.consoleModels.default === null) return false;
    return this.consoleModels.default.provider === option.provider &&
      this.consoleModels.default.model === option.value;
  }

  private consoleCustomProviders(): ConsoleCustomProvider[] {
    if (this.consoleModels === null || this.consoleModels.customProviders === undefined) return [];
    return this.consoleModels.customProviders;
  }

  private async pickConsoleDefault(option: ConsoleModelOption): Promise<void> {
    if (this.consoleModels === null || this.consoleSaving) return;
    const revision = this.consoleModels.default === null || this.consoleModels.default.revision === undefined
      ? 0 : this.consoleModels.default.revision;
    this.consoleSaving = true;
    this.consoleError = '';
    try {
      this.consoleModels = await Repo.hub().saveConsoleDefault(option.provider, option.value, '', revision);
      UI.toast('默认模型已切换');
    } catch (e) {
      this.consoleError = e instanceof Error ? e.message : '切换失败';
    } finally {
      this.consoleSaving = false;
    }
  }

  private async saveConsoleOfficial(): Promise<void> {
    if (this.consoleModels === null || this.consoleSaving) return;
    const official = this.consoleModels.official;
    const revision = official === null ? 0 : official.revision;
    this.consoleSaving = true;
    this.consoleError = '';
    try {
      this.consoleModels = await Repo.hub().saveConsoleOfficial(this.consoleApiKey, this.consoleBaseUrl, false, revision);
      this.consoleApiKey = '';
      UI.toast('官方配置已保存');
    } catch (e) {
      this.consoleError = e instanceof Error ? e.message : '保存失败';
    } finally {
      this.consoleSaving = false;
    }
  }

  private async clearConsoleOfficialKey(): Promise<void> {
    if (this.consoleModels === null || this.consoleModels.official === null || this.consoleSaving) return;
    this.consoleSaving = true;
    this.consoleError = '';
    try {
      this.consoleModels = await Repo.hub().saveConsoleOfficial('', this.consoleBaseUrl, true,
        this.consoleModels.official.revision);
      this.consoleApiKey = '';
      UI.toast('已清除官方 Key');
    } catch (e) {
      this.consoleError = e instanceof Error ? e.message : '清除失败';
    } finally {
      this.consoleSaving = false;
    }
  }

  private openProvider(provider: ConsoleCustomProvider | null): void {
    this.providerDeleteId = '';
    if (provider === null) {
      this.providerEditId = '';
      this.providerDisplayName = '';
      this.providerBaseUrl = '';
      this.providerApiKey = '';
      this.providerModels = '';
    } else {
      this.providerEditId = provider.id;
      this.providerDisplayName = provider.displayName;
      this.providerBaseUrl = provider.baseURL;
      this.providerApiKey = '';
      const ids: string[] = [];
      for (const model of provider.models) ids.push(model.id);
      this.providerModels = ids.join(',');
    }
    this.showProviderEdit = true;
  }

  private async saveConsoleProvider(): Promise<void> {
    if (this.consoleModels === null || this.consoleSaving) return;
    const id = this.providerEditId.trim();
    if (id === '') {
      this.consoleError = '提供商 ID 不能为空';
      return;
    }
    const modelIds: string[] = [];
    for (const part of this.providerModels.split(',')) {
      const clean = part.trim();
      if (clean !== '') modelIds.push(clean);
    }
    if (modelIds.length === 0) {
      this.consoleError = '至少填一个模型 ID';
      return;
    }
    this.consoleSaving = true;
    this.consoleError = '';
    try {
      this.consoleModels = await Repo.hub().saveConsoleProvider(id, this.providerDisplayName,
        this.providerBaseUrl, this.providerApiKey, modelIds, 0);
      this.showProviderEdit = false;
      this.providerApiKey = '';
      UI.toast('提供商已保存');
    } catch (e) {
      this.consoleError = e instanceof Error ? e.message : '保存失败';
    } finally {
      this.consoleSaving = false;
    }
  }

  private async deleteConsoleProvider(provider: ConsoleCustomProvider): Promise<void> {
    if (this.consoleSaving) return;
    if (this.providerDeleteId !== provider.id) {
      this.providerDeleteId = provider.id;
      return;
    }
    this.consoleSaving = true;
    this.consoleError = '';
    try {
      this.consoleModels = await Repo.hub().deleteConsoleProvider(provider.id);
      this.providerDeleteId = '';
      UI.toast('提供商已删除');
    } catch (e) {
      this.consoleError = e instanceof Error ? e.message : '删除失败';
    } finally {
      this.consoleSaving = false;
    }
  }

  @Builder
  trashSheet(): void {
    SheetOverlay({
      title: '回收站',
      onClose: (): void => {
        if (!this.trashBusy) this.showTrash = false;
      }
    }) {
      Column({ space: 8 }) {
        Row({ space: 8 }) {
          Text(this.trashCount.toString() + ' 项 · ' + this.formatSize(this.trashSize))
            .fontSize(FS.caption)
            .fontColor(T.ink3(this.dark))
            .layoutWeight(1)
          if (this.trashBusy) {
            LoadingProgress().width(14).height(14).color(T.clay(this.dark))
          } else {
            Text('刷新')
              .fontSize(FS.caption)
              .fontColor(T.clayDeep(this.dark))
              .onClick((): void => { void this.loadTrash(); })
          }
        }
        .width('100%')
        if (this.trashError !== '') {
          Text(this.trashError)
            .fontSize(FS.caption)
            .fontColor(T.danger(this.dark))
            .width('100%')
        } else if (this.trashItems.length === 0) {
          Text('回收站是空的。删除页面或文件后会先放到这里。')
            .fontSize(FS.small)
            .fontColor(T.ink3(this.dark))
            .padding({ top: 14, bottom: 14 })
            .width('100%')
        } else {
          ForEach(this.trashItems, (item: TrashItem) => {
            Row({ space: 8 }) {
              AppIcon({ name: 'trash', iconSize: 16, color: T.ink3(this.dark), weight: 1.6 })
              Column({ space: 2 }) {
                Text(item.name)
                  .fontSize(FS.small)
                  .fontWeight(550)
                  .fontColor(T.ink(this.dark))
                  .maxLines(1)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
                  .width('100%')
                Text((item.path === undefined || item.path === '' ? item.originalPath : item.path) +
                  ' · ' + this.formatSize(item.size === undefined ? 0 : item.size))
                  .fontSize(10)
                  .fontColor(T.ink3(this.dark))
                  .maxLines(1)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
                  .width('100%')
              }
              .alignItems(HorizontalAlign.Start)
              .layoutWeight(1)
              Text('恢复')
                .fontSize(FS.caption)
                .fontWeight(600)
                .fontColor(T.clayDeep(this.dark))
                .onClick((): void => { void this.restoreTrash(item); })
              Text(this.trashDeleteId === item.id ? '确认删除' : '删除')
                .fontSize(FS.caption)
                .fontWeight(600)
                .fontColor(T.danger(this.dark))
                .onClick((): void => { void this.deleteTrash(item); })
            }
            .width('100%')
            .padding({ top: 8, bottom: 8 })
            .border({ width: { bottom: 1 }, color: T.rule(this.dark) })
          }, (item: TrashItem): string => item.id)
          Row() {
            AppButton({
              label: this.trashEmptyArmed ? '确认清空回收站' : '清空回收站',
              kind: 'danger',
              disabled: this.trashBusy,
              onTap: (): void => { void this.emptyTrash(); }
            })
          }
          .width('100%')
          .justifyContent(FlexAlign.End)
          .margin({ top: 6 })
        }
        Column().height(8)
      }
      .width('100%')
    }
  }

  private async openTrash(): Promise<void> {
    this.showTrash = true;
    await this.loadTrash();
  }

  private async loadTrash(): Promise<void> {
    this.trashLoading = true;
    this.trashError = '';
    try {
      const payload = await Repo.hub().trashList();
      this.trashItems = payload.items === undefined ? [] : payload.items;
      this.trashCount = payload.count === undefined ? this.trashItems.length : payload.count;
      this.trashSize = payload.totalSize === undefined ? 0 : payload.totalSize;
      this.trashDeleteId = '';
    } catch (e) {
      this.trashError = e instanceof Error ? e.message : '回收站加载失败';
    } finally {
      this.trashLoading = false;
    }
  }

  private async restoreTrash(item: TrashItem): Promise<void> {
    if (this.trashBusy) return;
    this.trashBusy = true;
    try {
      await Repo.hub().trashRestore([item.id]);
      UI.toast('已恢复「' + item.name + '」');
      await this.loadTrash();
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '恢复失败');
    } finally {
      this.trashBusy = false;
    }
  }

  private async deleteTrash(item: TrashItem): Promise<void> {
    if (this.trashBusy) return;
    if (this.trashDeleteId !== item.id) {
      this.trashDeleteId = item.id;
      return;
    }
    this.trashBusy = true;
    try {
      await Repo.hub().trashDelete([item.id]);
      UI.toast('已永久删除「' + item.name + '」');
      await this.loadTrash();
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '删除失败');
    } finally {
      this.trashBusy = false;
    }
  }

  private async emptyTrash(): Promise<void> {
    if (this.trashBusy) return;
    if (!this.trashEmptyArmed) {
      this.trashEmptyArmed = true;
      return;
    }
    this.trashBusy = true;
    try {
      await Repo.hub().trashEmpty();
      this.trashEmptyArmed = false;
      UI.toast('回收站已清空');
      await this.loadTrash();
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '清空失败');
    } finally {
      this.trashBusy = false;
    }
  }

  private formatSize(bytes: number): string {
    if (bytes <= 0) return '0 B';
    if (bytes < 1024) return bytes.toString() + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / 1024 / 1024).toFixed(1) + ' MB';
  }

  @Builder
  syncLogSheet(): void {
    SheetOverlay({
      title: '同步日志',
      onClose: (): void => { this.showSyncLog = false; }
    }) {
      Column({ space: 8 }) {
        Row({ space: 6 }) {
          this.syncLevelChip('', '全部')
          this.syncLevelChip('info', '信息')
          this.syncLevelChip('warn', '警告')
          this.syncLevelChip('error', '错误')
          Blank()
          if (this.syncLogLoading) {
            LoadingProgress().width(14).height(14).color(T.clay(this.dark))
          } else {
            Text('刷新')
              .fontSize(FS.caption)
              .fontColor(T.clayDeep(this.dark))
              .onClick((): void => { void this.loadSyncLog(); })
          }
        }
        .width('100%')
        Text(this.syncLogTotal.toString() + ' 条记录')
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
          .width('100%')
        if (this.syncLogError !== '') {
          Text(this.syncLogError)
            .fontSize(FS.caption)
            .fontColor(T.danger(this.dark))
            .width('100%')
        } else if (this.syncLogEntries.length === 0) {
          Text('还没有同步记录。成员端推送、对账或失败时才会写日志。')
            .fontSize(FS.small)
            .fontColor(T.ink3(this.dark))
            .padding({ top: 12, bottom: 12 })
            .width('100%')
        } else {
          ForEach(this.syncLogEntries, (entry: SyncLogEntry) => {
            Column({ space: 3 }) {
              Row({ space: 6 }) {
                Text(this.logTime(entry.ts))
                  .fontSize(10)
                  .fontColor(T.ink3(this.dark))
                  .fontFamily('monospace')
                Text(this.logLevelLabel(entry.level))
                  .fontSize(9)
                  .fontColor(entry.level === 'error' ? T.danger(this.dark)
                    : (entry.level === 'warn' ? T.warn(this.dark) : T.pine(this.dark)))
                  .backgroundColor(entry.level === 'error' ? T.dangerSoft(this.dark)
                    : (entry.level === 'warn' ? T.warnSoft(this.dark) : T.pineSoft(this.dark)))
                  .borderRadius(R.pill)
                  .padding({ left: 5, right: 5, top: 1, bottom: 1 })
                if (entry.peer !== undefined && entry.peer !== '') {
                  Text(entry.peer)
                    .fontSize(9)
                    .fontColor(T.ink3(this.dark))
                    .maxLines(1)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                    .layoutWeight(1)
                }
              }
              .width('100%')
              Text(entry.detail === undefined || entry.detail === '' ? entry.event : entry.detail)
                .fontSize(FS.small)
                .fontColor(T.ink2(this.dark))
                .lineHeight(18)
                .width('100%')
              if (entry.outcome !== undefined && entry.outcome !== '') {
                Text(entry.outcome)
                  .fontSize(9)
                  .fontColor(T.ink3(this.dark))
              }
            }
            .alignItems(HorizontalAlign.Start)
            .width('100%')
            .padding({ top: 7, bottom: 7 })
            .border({ width: { bottom: 1 }, color: T.rule(this.dark) })
          }, (entry: SyncLogEntry): string => entry.id.toString())
        }
        Column().height(8)
      }
      .width('100%')
    }
  }

  @Builder
  syncLevelChip(level: string, label: string): void {
    Text(label)
      .fontSize(FS.caption)
      .fontWeight(this.syncLogLevel === level ? 650 : 500)
      .fontColor(this.syncLogLevel === level ? T.ink(this.dark) : T.ink3(this.dark))
      .backgroundColor(this.syncLogLevel === level ? T.pane(this.dark) : T.track(this.dark))
      .borderRadius(R.pill)
      .padding({ left: 9, right: 9, top: 4, bottom: 4 })
      .onClick((): void => {
        this.syncLogLevel = level;
        void this.loadSyncLog();
      })
  }

  private async openSyncLog(): Promise<void> {
    this.showSyncLog = true;
    await this.loadSyncLog();
  }

  private async loadSyncLog(): Promise<void> {
    if (this.mode === 'local') {
      this.syncLogError = '本机模式没有同步日志';
      return;
    }
    this.syncLogLoading = true;
    this.syncLogError = '';
    try {
      const payload = await Repo.hub().syncLog(this.syncLogLevel, 100);
      this.syncLogEntries = payload.entries === undefined ? [] : payload.entries;
      this.syncLogTotal = payload.total === undefined ? this.syncLogEntries.length : payload.total;
    } catch (e) {
      this.syncLogError = e instanceof Error ? e.message : '同步日志加载失败';
    } finally {
      this.syncLogLoading = false;
    }
  }

  private logTime(ts: string): string {
    if (ts.length >= 19) return ts.substring(5, 10) + ' ' + ts.substring(11, 19);
    return ts;
  }

  private logLevelLabel(level: string): string {
    if (level === 'error') return '错误';
    if (level === 'warn') return '警告';
    return '信息';
  }

  @Builder
  asrSheet(): void {
    SheetOverlay({
      title: '语音输入',
      onClose: (): void => {
        if (!this.asrSaving) this.showAsr = false;
      }
    }) {
      Column({ space: 10 }) {
        Text('专用语音识别接口')
          .fontSize(FS.caption)
          .fontWeight(600)
          .fontColor(T.ink3(this.dark))
        Column() {
          ForEach(this.protocols(), (protocol: SpeechProtocol, index: number) => {
            Column() {
              Row({ space: 8 }) {
                Row() {
                  if (this.asrProtocol === protocol.id) {
                    AppIcon({ name: 'check', iconSize: 13, color: T.onAction(this.dark), weight: 2.2 })
                  }
                }
                .width(20).height(20)
                .borderRadius(10)
                .justifyContent(FlexAlign.Center)
                .border({ width: 1.5, color: this.asrProtocol === protocol.id ? T.action(this.dark) : T.rule2(this.dark) })
                .backgroundColor(this.asrProtocol === protocol.id ? T.action(this.dark) : 'rgba(0,0,0,0)')
                Column({ space: 2 }) {
                  Text(protocol.label)
                    .fontSize(FS.small)
                    .fontWeight(600)
                    .fontColor(T.ink(this.dark))
                  Text(protocol.hint)
                    .fontSize(FS.caption)
                    .fontColor(T.ink3(this.dark))
                    .lineHeight(16)
                }
                .alignItems(HorizontalAlign.Start)
                .layoutWeight(1)
              }
              .alignItems(VerticalAlign.Top)
              .width('100%')
              .padding({ left: 9, right: 9, top: 8, bottom: 8 })
              .onClick((): void => { this.asrProtocol = protocol.id; })
              if (index < this.protocols().length - 1) {
                Divider().color(T.rule(this.dark)).strokeWidth(1).margin({ left: 36 })
              }
            }
          }, (protocol: SpeechProtocol): string => protocol.id)
        }
        .width('100%')
        .backgroundColor(T.composer(this.dark))
        .borderRadius(R.card)
        .border({ width: 1, color: T.rule(this.dark) })

        Text('接口地址')
          .fontSize(FS.caption)
          .fontWeight(600)
          .fontColor(T.ink3(this.dark))
        TextInput({ placeholder: this.protocolPlaceholder(), text: this.asrBaseUrl })
          .fontSize(FS.small)
          .fontColor(T.ink(this.dark))
          .placeholderColor(T.ink3(this.dark))
          .backgroundColor(T.composer(this.dark))
          .borderRadius(R.control)
          .border({ width: 1, color: T.rule(this.dark) })
          .height(40)
          .padding({ left: 10, right: 10 })
          .onChange((value: string): void => { this.asrBaseUrl = value; })

        Text('模型名')
          .fontSize(FS.caption)
          .fontWeight(600)
          .fontColor(T.ink3(this.dark))
        TextInput({ placeholder: this.modelPlaceholder(), text: this.asrModel })
          .fontSize(FS.small)
          .fontColor(T.ink(this.dark))
          .placeholderColor(T.ink3(this.dark))
          .backgroundColor(T.composer(this.dark))
          .borderRadius(R.control)
          .border({ width: 1, color: T.rule(this.dark) })
          .height(40)
          .padding({ left: 10, right: 10 })
          .onChange((value: string): void => { this.asrModel = value; })

        Text('显示名（可空）')
          .fontSize(FS.caption)
          .fontWeight(600)
          .fontColor(T.ink3(this.dark))
        TextInput({ placeholder: '例如：公司语音识别', text: this.asrName })
          .fontSize(FS.small)
          .fontColor(T.ink(this.dark))
          .placeholderColor(T.ink3(this.dark))
          .backgroundColor(T.composer(this.dark))
          .borderRadius(R.control)
          .border({ width: 1, color: T.rule(this.dark) })
          .height(40)
          .padding({ left: 10, right: 10 })
          .onChange((value: string): void => { this.asrName = value; })

        Text('API Key' + (this.currentAsrHasKey() ? '（已保存，留空保持不变）' : ''))
          .fontSize(FS.caption)
          .fontWeight(600)
          .fontColor(T.ink3(this.dark))
        TextInput({ placeholder: 'sk-…', text: this.asrKey })
          .type(InputType.Password)
          .fontSize(FS.small)
          .fontColor(T.ink(this.dark))
          .placeholderColor(T.ink3(this.dark))
          .backgroundColor(T.composer(this.dark))
          .borderRadius(R.control)
          .border({ width: 1, color: T.rule(this.dark) })
          .height(40)
          .padding({ left: 10, right: 10 })
          .onChange((value: string): void => { this.asrKey = value; })

        Text('保存后，桌面端与手机端会按「设置」分类同步这条配置；本机 SenseVoice 仍作为离线兜底。')
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
          .lineHeight(17)
        AppButton({
          label: this.asrSaving ? '保存中…' : '保存语音配置',
          kind: 'primary',
          wide: true,
          disabled: this.asrSaving,
          onTap: (): void => { void this.saveAsr(); }
        })
        Column().height(8)
      }
      .width('100%')
    }
  }

  private protocols(): SpeechProtocol[] {
    return this.speechPayload === null ? [] : this.speechPayload.protocols;
  }

  private openAsr(): void {
    if (this.speechPayload === null) return;
    const config = this.speechPayload.config;
    this.asrProtocol = config.protocol;
    this.asrBaseUrl = config.baseUrl;
    this.asrModel = config.model;
    this.asrName = config.name;
    this.asrKey = '';
    this.showAsr = true;
  }

  private currentAsrHasKey(): boolean {
    return this.speechPayload !== null && this.speechPayload.config.hasKey;
  }

  private selectedProtocol(): SpeechProtocol | null {
    const list = this.protocols();
    return list.find((item: SpeechProtocol): boolean => item.id === this.asrProtocol) || null;
  }

  private protocolPlaceholder(): string {
    const protocol = this.selectedProtocol();
    return protocol === null ? 'https://api.example.com/v1' : protocol.baseUrlPlaceholder;
  }

  private modelPlaceholder(): string {
    const protocol = this.selectedProtocol();
    return protocol === null ? '模型名' : protocol.modelPlaceholder;
  }

  private async saveAsr(): Promise<void> {
    if (this.asrSaving) return;
    this.asrSaving = true;
    try {
      const payload = await Repo.hub().saveSpeechAsrConfig(
        this.asrProtocol, this.asrBaseUrl.trim(), this.asrModel.trim(), this.asrName.trim(), this.asrKey.trim());
      this.speechPayload = payload;
      this.speech = await Repo.hub().speechStatus();
      this.showAsr = false;
      UI.toast('语音配置已保存');
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '保存失败');
    } finally {
      this.asrSaving = false;
    }
  }

  private speechText(): string {
    if (this.speech === null) return this.remoteLoading ? '正在读取…' : '中枢未提供语音服务';
    const parts: string[] = [];
    if (this.speech.defaultEngineReason !== '') parts.push(this.speech.defaultEngineReason);
    if (this.speechPayload !== null && this.speechPayload.config.configured) {
      parts.push('专用接口：' + this.speechPayload.config.label);
    } else if (this.speech.localAvailable) {
      parts.push('本机离线模型可用');
    } else {
      parts.push(this.speech.localDetail === '' ? '未配置专用接口' : this.speech.localDetail);
    }
    return parts.join(' · ');
  }

  private videoText(): string {
    if (this.video === null) return this.remoteLoading ? '正在读取…' : '中枢未提供视频理解配置';
    if (!this.video.status.enabled) return '已关闭，视频只按原文件保存';
    if (!this.video.status.configured) {
      return this.video.status.missing.length > 0
        ? '缺少配置：' + this.video.status.missing.join('、') : '模型未配置';
    }
    return this.video.status.providerName + ' · ' + this.video.status.model;
  }

  private defaultModelText(): string {
    if (this.consoleModels === null || this.consoleModels.default === null) return '未配置';
    return this.consoleModels.default.provider + ' / ' + this.consoleModels.default.model;
  }

  private async setVideo(enabled: boolean): Promise<void> {
    if (this.videoSaving) return;
    this.videoSaving = true;
    try {
      await Repo.hub().saveVideoConfig(enabled);
      this.video = await Repo.hub().videoConfig();
      UI.toast(enabled ? '视频理解已开启' : '视频理解已关闭');
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '保存失败');
    } finally {
      this.videoSaving = false;
    }
  }

  private async checkUpdate(): Promise<void> {
    if (this.checkingUpdate) return;
    this.checkingUpdate = true;
    try {
      this.updateCheck = await Repo.hub().updateCheck();
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '检查更新失败');
    } finally {
      this.checkingUpdate = false;
    }
  }

  private modeLabel(): string {
    if (this.mode === 'member') return '成员端 · ' + this.hubName;
    if (this.mode === 'hub') return '中枢直连 · ' + this.hubName;
    return '仅本机';
  }

  private syncLabel(): string {
    if (this.syncState === 'syncing') return '同步中';
    if (this.syncState === 'error') return '同步失败';
    if (this.syncState === 'ok') return '已对齐';
    return '待同步';
  }

  private syncColor(): string {
    if (this.syncState === 'error') return T.danger(this.dark);
    if (this.syncState === 'ok') return T.pine(this.dark);
    if (this.syncState === 'syncing') return T.clayDeep(this.dark);
    return T.ink3(this.dark);
  }

  private async syncNow(): Promise<void> {
    this.syncing = true;
    try {
      await SyncService.syncNow((text: string): void => {
        AppStorage.setOrCreate('syncDetail', text);
      });
      UI.toast('同步完成');
      void this.loadStats();
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '同步失败');
    } finally {
      this.syncing = false;
    }
  }

  private async logout(): Promise<void> {
    await Session.instance.logout();
    UI.toast('已退出');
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
