import { http } from '@kit.NetworkKit';
import { AppIcon } from '../components/AppIcon';
import { AppButton, EmptyState, LoadingRow, UI } from '../components/Ui';
import { SheetOverlay } from '../components/SheetOverlay';
import { MarkdownView } from '../components/MarkdownView';
import { Nav } from '../app/Nav';
import { Repo } from '../data/Repo';
import { Notify } from '../data/Notify';
import { SessionPatchBody } from '../data/HubClient';
import {
  AgentModelRoute, AgentRunInfo, ChatModelOption, ChatQuestion, ChatQuestionOption, ChatSession, SessionGroup, SessionPolicy
} from '../data/Models';
import { FS, R, S, T } from '../theme/Tokens';

interface MessageMeta {
  kind?: string;
  libraryFiles?: LibraryRef[];
}

interface LibraryRef {
  path: string;
  name: string;
  kind: string;
}

interface LibraryEntry {
  path: string;
  name: string;
  kind: string;
  group: string;
  detail: string;
}

interface SnapshotMessage {
  id: string;
  role: string;
  content: string;
  createdAt: string;
  metadata?: MessageMeta;
}

interface SnapshotPayload {
  session: ChatSession;
  messages: SnapshotMessage[];
  toolCalls?: ChatToolCall[];
  subagents?: ChatSubagent[];
  questions?: ChatQuestion[];
}

interface ChatToolCall {
  id: string;
  runId: string;
  name: string;
  args: string;
  status: string;
  ok: boolean;
  text: string;
  createdAt: string;
}

interface ChatSubagentActivity {
  name: string;
  summary: string;
  status: string;
  text?: string;
  at: string;
}

interface ChatSubagent {
  id: string;
  runId?: string;
  parentCallId?: string;
  parentSessionId: string;
  childSessionId: string;
  label: string;
  mode: string;
  provider: string;
  prompt: string;
  status: string;
  stopReason: string;
  result: string;
  activity: ChatSubagentActivity[];
  createdAt: string;
  updatedAt: string;
}

interface RunResponse {
  run: AgentRunInfo;
  queued?: boolean;
}

interface DeltaPayload {
  messageId: string;
  text: string;
  kind?: string;
}

interface StatusPayload {
  text: string;
}

interface RunBody {
  message: string;
  context?: RunContext;
}

interface RunContext {
  libraryFiles?: LibraryRef[];
}

interface SessionSection {
  key: string;
  title: string;
  sessions: ChatSession[];
}

interface PolicyOption {
  days: number;
  label: string;
  detail: string;
}

const POLICY_OPTIONS: PolicyOption[] = [
  { days: 0, label: '关闭自动归档', detail: '会话一直保留在主列表' },
  { days: 7, label: '7 天无消息后归档', detail: '最近一周没动的会话收进归档' },
  { days: 30, label: '30 天无消息后归档', detail: '适合日常使用' },
  { days: 90, label: '90 天无消息后归档', detail: '保留更久的历史' }
];

@Component
export struct AgentView {
  @Prop initialSessionId: string = '';
  @Prop embedded: boolean = false;
  onCloseDock: () => void = (): void => {};
  @StorageProp('dark') dark: boolean = false;
  @StorageProp('authMode') mode: string = 'local';
  @StorageLink('agentOpenSession') @Watch('onOpenSessionSignal') openSignal: string = '';
  @State sessions: ChatSession[] = [];
  @State groups: SessionGroup[] = [];
  @State policyDays: number = 0;
  @State messages: SnapshotMessage[] = [];
  @State toolCalls: ChatToolCall[] = [];
  @State subagents: ChatSubagent[] = [];
  @State questions: ChatQuestion[] = [];
  @State active: ChatSession | null = null;
  @State selectedSession: ChatSession | null = null;
  @State loading: boolean = true;
  @State sending: boolean = false;
  @State busyText: string = '';
  @State input: string = '';
  @State error: string = '';
  @State showArchived: boolean = false;
  @State sessionQuery: string = '';
  @State showSessionSheet: boolean = false;
  @State showRenameSheet: boolean = false;
  @State showModelSheet: boolean = false;
  @State showPolicySheet: boolean = false;
  @State showGroupSheet: boolean = false;
  @State groupName: string = '';
  @State groupSaving: boolean = false;
  @State showQuestionSheet: boolean = false;
  @State showTools: boolean = false;
  @State renameText: string = '';
  @State modelOptions: ChatModelOption[] = [];
  @State defaultModel: AgentModelRoute | null = null;
  @State modelsLoading: boolean = false;
  @State actionBusy: boolean = false;
  @State deleteArmed: boolean = false;
  @State activeQuestion: ChatQuestion | null = null;
  @State questionSelected: string[] = [];
  @State questionCustom: string = '';
  @State libraryFiles: LibraryRef[] = [];
  @State showLibraryPicker: boolean = false;
  @State pickerEntries: LibraryEntry[] = [];
  @State pickerPicked: string[] = [];
  @State pickerQuery: string = '';
  @State pickerLoading: boolean = false;
  @State pickerError: string = '';
  @State lastRunId: string = '';
  @State canRetry: boolean = false;
  @State ingesting: boolean = false;
  @State batchMode: boolean = false;
  @State selectedSessionIds: string[] = [];
  @State batchBusy: boolean = false;
  @State batchDeleteArmed: boolean = false;
  @State showBatchGroup: boolean = false;
  @State dragSessionId: string = '';
  private stream: http.HttpRequest | null = null;
  private pollTimer: number = -1;
  private consumedInitial: boolean = false;

  aboutToAppear(): void {
    if (this.mode === 'local') {
      this.loading = false;
      return;
    }
    const draft = AppStorage.get<string>('agentDraft');
    if (draft !== undefined && draft !== '') {
      this.input = draft;
      AppStorage.setOrCreate('agentDraft', '');
    }
    let openId = this.initialSessionId;
    if (openId === '') {
      const signal = AppStorage.get<string>('agentOpenSession');
      if (signal !== undefined) openId = signal;
    }
    if (openId !== '') {
      AppStorage.setOrCreate('agentOpenSession', '');
      this.consumedInitial = true;
    }
    void this.loadSessions(openId);
  }

  aboutToDisappear(): void {
    this.closeStream();
    this.stopPoll();
  }

  onOpenSessionSignal(): void {
    if (this.mode === 'local' || this.openSignal === '') return;
    if (this.active !== null && this.active.id === this.openSignal) return;
    const id = this.openSignal;
    AppStorage.setOrCreate('agentOpenSession', '');
    const draft = AppStorage.get<string>('agentDraft');
    if (draft !== undefined && draft !== '') {
      this.input = draft;
      AppStorage.setOrCreate('agentDraft', '');
    }
    void this.openById(id);
  }

  build() {
    Stack({ alignContent: Alignment.Bottom }) {
      Column() {
        if (this.mode === 'local') {
          EmptyState({
            icon: 'agent',
            title: 'Agent 由中枢执行',
            detail: '本机模式没有内置 Agent。绑定中枢后，可以在这里使用与桌面端一致的会话、工具与自动化。'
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
        } else if (this.active !== null) {
          this.chatView()
        } else {
          this.sessionList()
        }
      }
      .width('100%')
      .height('100%')

      if (this.batchMode && this.active === null) {
        this.batchBar()
      }
      if (this.showBatchGroup) {
        this.batchGroupSheet()
      }
      if (this.showSessionSheet && this.selectedSession !== null) {
        this.sessionSheet(this.selectedSession)
      }
      if (this.showRenameSheet) {
        this.renameSheet()
      }
      if (this.showModelSheet) {
        this.modelSheet()
      }
      if (this.showPolicySheet) {
        this.policySheet()
      }
      if (this.showGroupSheet && this.selectedSession !== null) {
        this.groupSheet(this.selectedSession)
      }
      if (this.showQuestionSheet) {
        this.questionSheet()
      }
      if (this.showLibraryPicker) {
        this.librarySheet()
      }
    }
    .width('100%')
    .height('100%')
  }

  @Builder
  batchBar(): void {
    Column({ space: 6 }) {
      if (this.batchDeleteArmed) {
        Text('再点一次「确认删除」会永久删除选中的 ' + this.selectedSessionIds.length.toString() + ' 个会话')
          .fontSize(FS.caption)
          .fontColor(T.danger(this.dark))
          .width('100%')
      }
      Row({ space: 10 }) {
        Text('全选')
          .fontSize(FS.caption)
          .fontWeight(600)
          .fontColor(T.ink2(this.dark))
          .onClick((): void => { this.selectAllSessions(); })
        Text('归档')
          .fontSize(FS.caption)
          .fontWeight(600)
          .fontColor(this.selectedSessionIds.length === 0 ? T.ink3(this.dark) : T.clayDeep(this.dark))
          .onClick((): void => { void this.batchArchive(true); })
        Text('恢复')
          .fontSize(FS.caption)
          .fontWeight(600)
          .fontColor(this.selectedSessionIds.length === 0 ? T.ink3(this.dark) : T.clayDeep(this.dark))
          .onClick((): void => { void this.batchArchive(false); })
        Text('分组')
          .fontSize(FS.caption)
          .fontWeight(600)
          .fontColor(this.selectedSessionIds.length === 0 ? T.ink3(this.dark) : T.clayDeep(this.dark))
          .onClick((): void => { this.showBatchGroup = true; })
        Text(this.batchDeleteArmed ? '确认删除' : '删除')
          .fontSize(FS.caption)
          .fontWeight(600)
          .fontColor(this.selectedSessionIds.length === 0 ? T.ink3(this.dark) : T.danger(this.dark))
          .onClick((): void => { void this.batchDelete(); })
        Blank()
        if (this.batchBusy) {
          LoadingProgress().width(14).height(14).color(T.clay(this.dark))
        }
      }
      .width('100%')
    }
    .width('100%')
    .padding({ left: S.lg, right: S.lg, top: 9, bottom: 9 })
    .backgroundColor(T.pane(this.dark))
    .border({ width: { top: 1 }, color: T.rule(this.dark) })
  }

  @Builder
  batchGroupSheet(): void {
    SheetOverlay({
      title: '移动到分组',
      onClose: (): void => { this.showBatchGroup = false; }
    }) {
      Column({ space: 2 }) {
        this.batchGroupRow('', '未分组')
        ForEach(this.groups, (group: SessionGroup) => {
          this.batchGroupRow(group.id, group.name)
        }, (group: SessionGroup): string => group.id)
        Column().height(8)
      }
      .width('100%')
    }
  }

  @Builder
  batchGroupRow(groupId: string, label: string): void {
    Row({ space: 8 }) {
      AppIcon({ name: 'folder', iconSize: 16, color: T.ink2(this.dark), weight: 1.6 })
      Text(label)
        .fontSize(FS.body)
        .fontColor(T.ink(this.dark))
        .layoutWeight(1)
    }
    .width('100%')
    .padding({ left: 6, right: 6, top: 10, bottom: 10 })
    .borderRadius(R.control)
    .onClick((): void => { void this.batchMove(groupId); })
  }

  private toggleBatchSession(id: string): void {
    const index = this.selectedSessionIds.indexOf(id);
    if (index >= 0) {
      this.selectedSessionIds = this.selectedSessionIds.filter((item: string): boolean => item !== id);
    } else {
      this.selectedSessionIds = this.selectedSessionIds.concat([id]);
    }
    this.batchDeleteArmed = false;
  }

  private selectAllSessions(): void {
    const ids: string[] = [];
    for (const section of this.sections()) {
      for (const session of section.sessions) {
        if (session.systemKey !== undefined && session.systemKey !== null && session.systemKey !== '') continue;
        if (ids.indexOf(session.id) < 0) ids.push(session.id);
      }
    }
    this.selectedSessionIds = ids;
    this.batchDeleteArmed = false;
  }

  private async batchArchive(archived: boolean): Promise<void> {
    if (this.batchBusy || this.selectedSessionIds.length === 0) return;
    this.batchBusy = true;
    let done = 0;
    try {
      for (const id of this.selectedSessionIds) {
        try {
          await Repo.session.hub.patchSession(id, { archived: archived });
          done += 1;
        } catch (e) {
          // 单项失败继续
        }
      }
      this.selectedSessionIds = [];
      this.batchDeleteArmed = false;
      await this.loadSessions('');
      UI.toast((archived ? '已归档 ' : '已恢复 ') + done.toString() + ' 个会话');
    } finally {
      this.batchBusy = false;
    }
  }

  private async batchMove(groupId: string): Promise<void> {
    if (this.batchBusy || this.selectedSessionIds.length === 0) return;
    this.batchBusy = true;
    try {
      const result = await Repo.session.hub.arrangeSessions(this.selectedSessionIds.slice(0), groupId);
      this.sessions = result.sessions;
      this.groups = result.sessionGroups;
      this.selectedSessionIds = [];
      this.showBatchGroup = false;
      this.batchMode = false;
      UI.toast(groupId === '' ? '已移出分组' : '已移动到分组');
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '移动失败');
    } finally {
      this.batchBusy = false;
    }
  }

  private async batchDelete(): Promise<void> {
    if (this.batchBusy || this.selectedSessionIds.length === 0) return;
    if (!this.batchDeleteArmed) {
      this.batchDeleteArmed = true;
      return;
    }
    this.batchBusy = true;
    let done = 0;
    try {
      for (const id of this.selectedSessionIds) {
        try {
          await Repo.session.hub.deleteSession(id);
          done += 1;
        } catch (e) {
          // 单项失败继续
        }
      }
      this.selectedSessionIds = [];
      this.batchDeleteArmed = false;
      this.batchMode = false;
      await this.loadSessions('');
      UI.toast('已删除 ' + done.toString() + ' 个会话');
    } finally {
      this.batchBusy = false;
    }
  }

  @Builder
  sessionList(): void {
    Column() {
      Row({ space: 8 }) {
        Column({ space: 4 }) {
          Text('Agent')
            .fontSize(this.embedded ? 19 : 25)
            .fontWeight(650)
            .fontColor(T.ink(this.dark))
          Text(this.policyLabel())
            .fontSize(FS.small)
            .fontColor(T.ink2(this.dark))
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)
        if (this.batchMode) {
          Text('已选 ' + this.selectedSessionIds.length.toString())
            .fontSize(FS.caption)
            .fontColor(T.clayDeep(this.dark))
          Text('取消')
            .fontSize(FS.caption)
            .fontColor(T.ink3(this.dark))
            .padding({ left: 4, right: 4 })
            .onClick((): void => {
              if (this.batchBusy) return;
              this.batchMode = false;
              this.selectedSessionIds = [];
              this.batchDeleteArmed = false;
            })
        } else {
          Text('选择')
            .fontSize(FS.caption)
            .fontColor(T.ink3(this.dark))
            .padding({ left: 2, right: 4 })
            .onClick((): void => { this.batchMode = true; })
          AppButton({
            label: '新对话',
            icon: 'plus',
            kind: 'primary',
            onTap: (): void => { void this.createSession(); }
          })
        }
        if (this.embedded) {
          Text('收起')
            .fontSize(FS.caption)
            .fontColor(T.ink3(this.dark))
            .padding({ left: 4, right: 2, top: 4, bottom: 4 })
            .onClick((): void => this.onCloseDock())
        }
      }
      .width('100%')
      .padding({ left: S.lg, right: S.lg, top: S.lg, bottom: S.sm })

      Row({ space: 7 }) {
        AppIcon({ name: 'search', iconSize: 14, color: T.ink3(this.dark) })
        TextInput({ placeholder: '搜索会话标题', text: this.sessionQuery })
          .fontSize(FS.small)
          .fontColor(T.ink(this.dark))
          .placeholderColor(T.ink3(this.dark))
          .backgroundColor('rgba(0,0,0,0)')
          .padding(0)
          .layoutWeight(1)
          .height(32)
          .onChange((value: string): void => { this.sessionQuery = value; })
      }
      .padding({ left: 10, right: 10 })
      .backgroundColor(T.composer(this.dark))
      .borderRadius(R.control)
      .border({ width: 1, color: T.rule(this.dark) })
      .margin({ left: S.lg, right: S.lg, bottom: S.sm })

      Row({ space: 6 }) {
        Text('自动归档')
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
          .backgroundColor(T.track(this.dark))
          .borderRadius(R.pill)
          .padding({ left: 9, right: 9, top: 4, bottom: 4 })
          .onClick((): void => {
            this.showPolicySheet = true;
          })
        if (this.archivedCount() > 0) {
          Text(this.showArchived ? '隐藏归档' : '已归档 ' + this.archivedCount().toString())
            .fontSize(FS.caption)
            .fontColor(this.showArchived ? T.clayDeep(this.dark) : T.ink3(this.dark))
            .backgroundColor(this.showArchived ? T.claySoft(this.dark) : T.track(this.dark))
            .borderRadius(R.pill)
            .padding({ left: 9, right: 9, top: 4, bottom: 4 })
            .onClick((): void => { this.showArchived = !this.showArchived; })
        }
        Blank()
        Text('长按会话可整理')
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
      }
      .width('100%')
      .padding({ left: S.lg, right: S.lg, bottom: S.sm })

      if (this.loading) {
        LoadingRow({ text: '正在读取会话…' })
      } else if (this.error !== '') {
        Text(this.error).fontSize(FS.small).fontColor(T.danger(this.dark)).padding(S.lg)
      } else if (this.sections().length === 0) {
        EmptyState({ icon: 'agent', title: '还没有对话', detail: '点「新对话」开始。' })
      } else {
        Scroll() {
          Column({ space: 10 }) {
            ForEach(this.sections(), (section: SessionSection) => {
              Column({ space: 6 }) {
                if (section.title !== '') {
                  Row({ space: 6 }) {
                    Text(section.title)
                      .fontSize(FS.caption)
                      .fontWeight(650)
                      .letterSpacing(0.6)
                      .fontColor(T.ink3(this.dark))
                    Text(section.sessions.length.toString())
                      .fontSize(FS.caption)
                      .fontColor(T.ink3(this.dark))
                      .fontFamily('monospace')
                  }
                  .width('100%')
                  .padding({ left: 2 })
                }
                Column() {
                  ForEach(section.sessions, (session: ChatSession, index: number) => {
                    Column() {
                      Row({ space: 10 }) {
                        if (this.batchMode) {
                          Row() {
                            if (this.selectedSessionIds.indexOf(session.id) >= 0) {
                              AppIcon({ name: 'check', iconSize: 11, color: T.onAction(this.dark), weight: 2.2 })
                            }
                          }
                          .width(20).height(20)
                          .borderRadius(10)
                          .justifyContent(FlexAlign.Center)
                          .border({
                            width: 1.5,
                            color: this.selectedSessionIds.indexOf(session.id) >= 0 ? T.action(this.dark) : T.rule2(this.dark)
                          })
                          .backgroundColor(this.selectedSessionIds.indexOf(session.id) >= 0
                            ? T.action(this.dark) : 'rgba(0,0,0,0)')
                        }
                        AppIcon({
                          name: session.pinned === true ? 'pin' : 'agent',
                          iconSize: 18,
                          color: session.pinned === true ? T.clayDeep(this.dark) : T.clay(this.dark),
                          weight: 1.6
                        })
                        Column({ space: 3 }) {
                          Row({ space: 5 }) {
                            Text(session.title)
                              .fontSize(FS.body)
                              .fontWeight(550)
                              .fontColor(T.ink(this.dark))
                              .maxLines(1)
                              .textOverflow({ overflow: TextOverflow.Ellipsis })
                              .layoutWeight(1)
                            if (session.systemKey !== undefined && session.systemKey !== null && session.systemKey !== '') {
                              Text('系统')
                                .fontSize(10)
                                .fontColor(T.ink3(this.dark))
                                .backgroundColor(T.track(this.dark))
                                .borderRadius(R.pill)
                                .padding({ left: 5, right: 5, top: 1, bottom: 1 })
                            }
                          }
                          .width('100%')
                          Text(this.sessionLine(session))
                            .fontSize(FS.caption)
                            .fontColor(T.ink3(this.dark))
                            .maxLines(1)
                            .textOverflow({ overflow: TextOverflow.Ellipsis })
                            .width('100%')
                        }
                        .layoutWeight(1)
                        .alignItems(HorizontalAlign.Start)
                        if (session.running === true) {
                          LoadingProgress().width(16).height(16).color(T.clay(this.dark))
                        }
                        if (!this.batchMode) {
                          Row() {
                            AppIcon({ name: 'more', iconSize: 17, color: T.ink3(this.dark) })
                          }
                          .width(30).height(30)
                          .justifyContent(FlexAlign.Center)
                          .borderRadius(6)
                          .onClick((): void => {
                            this.deleteArmed = false;
                            this.modelOptions = [];
                            this.showSessionSheet = true;
                            this.selectedSession = session;
                          })
                        }
                      }
                      .width('100%')
                      .padding({ left: 12, right: 8, top: 11, bottom: 11 })
                      .onClick((): void => {
                        if (this.batchMode) {
                          if (session.systemKey !== undefined && session.systemKey !== null && session.systemKey !== '') return;
                          this.toggleBatchSession(session.id);
                        } else {
                          void this.openSession(session);
                        }
                      })
                      .draggable(!this.batchMode)
                      .onDragStart((): DragItemInfo => {
                        this.dragSessionId = session.id;
                        const info: DragItemInfo = {};
                        return info;
                      })
                      .onDrop((event: DragEvent): void => {
                        this.dropOnSession(session);
                      })
                      if (index < section.sessions.length - 1) {
                        Divider().color(T.rule(this.dark)).strokeWidth(1).margin({ left: 40 })
                      }
                    }
                  }, (session: ChatSession): string =>
                  session.id + ':' + session.updatedAt + ':' + (session.pinned === true ? '1' : '0'))
                }
                .backgroundColor(T.pane(this.dark))
                .borderRadius(R.card)
                .border({ width: 1, color: T.rule(this.dark) })
                .width('100%')
              }
              .width('100%')
            }, (section: SessionSection): string => section.key + ':' + section.sessions.length.toString())
            Column().height(16)
          }
          .width('100%')
          .padding({ left: S.lg, right: S.lg })
        }
        .layoutWeight(1)
        .scrollBar(BarState.Off)
        .width('100%')
        .align(Alignment.Top)
      }

    }
    .width('100%')
    .height('100%')
  }

  @Builder
  chatView(): void {
    Column() {
      Row({ space: 8 }) {
        Row() {
          AppIcon({ name: 'arrow-left', iconSize: 18, color: T.ink(this.dark) })
        }
        .width(34).height(34)
        .justifyContent(FlexAlign.Center)
        .borderRadius(7)
        .onClick((): void => { this.closeSession(); })
        Column({ space: 2 }) {
          Text(this.active === null ? '对话' : this.active.title)
            .fontSize(FS.body)
            .fontWeight(650)
            .fontColor(T.ink(this.dark))
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
          Text(this.activeModelLabel())
            .fontSize(FS.caption)
            .fontColor(T.ink3(this.dark))
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)
        .onClick((): void => { void this.openModelSheet(); })
        if (this.sending) {
          Text('停止')
            .fontSize(FS.caption)
            .fontWeight(600)
            .fontColor(T.danger(this.dark))
            .padding({ left: 6, right: 6, top: 3, bottom: 3 })
            .onClick((): void => { void this.stopRun(); })
        } else if (this.canRetry && this.lastRunId !== '') {
          Text('重试')
            .fontSize(FS.caption)
            .fontWeight(600)
            .fontColor(T.clayDeep(this.dark))
            .padding({ left: 6, right: 6, top: 3, bottom: 3 })
            .onClick((): void => { void this.retryLast(); })
        }
        if (this.embedded) {
          Text('收起')
            .fontSize(FS.caption)
            .fontColor(T.ink3(this.dark))
            .padding({ left: 4, right: 2, top: 4, bottom: 4 })
            .onClick((): void => this.onCloseDock())
        }
        Row() {
          AppIcon({ name: 'more', iconSize: 17, color: T.ink3(this.dark) })
        }
        .width(32).height(32)
        .justifyContent(FlexAlign.Center)
        .borderRadius(6)
        .onClick((): void => {
          if (this.active !== null) {
            this.deleteArmed = false;
            this.modelOptions = [];
            this.showSessionSheet = true;
            this.selectedSession = this.active;
          }
        })
      }
      .width('100%')
      .height(54)
      .padding({ left: S.sm, right: S.md })
      .border({ width: { bottom: 1 }, color: T.rule(this.dark) })

      Scroll() {
        Column({ space: 10 }) {
          if (this.messages.length === 0) {
            EmptyState({ icon: 'agent', title: '开始对话', detail: '消息会交给中枢的内置 Agent 处理。' })
          }
          ForEach(this.messages, (message: SnapshotMessage) => {
            if (message.metadata !== undefined && message.metadata.kind === 'reasoning') {
              Row({ space: 6 }) {
                Text('思考').fontSize(10).fontColor(T.ink3(this.dark))
                  .backgroundColor(T.track(this.dark)).borderRadius(R.pill)
                  .padding({ left: 5, right: 5, top: 1, bottom: 1 })
                Text(message.content)
                  .fontSize(FS.caption)
                  .fontColor(T.ink3(this.dark))
                  .lineHeight(18)
                  .layoutWeight(1)
                  .maxLines(6)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
              }
              .alignItems(VerticalAlign.Top)
              .width('100%')
              .padding({ left: 4, right: 4 })
            } else {
              Row() {
                if (message.role === 'user') {
                  Blank()
                  Column({ space: 4 }) {
                    if (message.metadata !== undefined && message.metadata.libraryFiles !== undefined &&
                      message.metadata.libraryFiles.length > 0) {
                      Row({ space: 4 }) {
                        ForEach(message.metadata.libraryFiles, (file: LibraryRef) => {
                          Row({ space: 4 }) {
                            AppIcon({
                              name: file.kind === 'page' ? 'book' : 'file',
                              iconSize: 10,
                              color: T.onAction(this.dark),
                              weight: 1.9
                            })
                            Text(file.name)
                              .fontSize(10)
                              .fontColor(T.onAction(this.dark))
                              .maxLines(1)
                              .textOverflow({ overflow: TextOverflow.Ellipsis })
                          }
                          .padding({ left: 6, right: 6, top: 3, bottom: 3 })
                          .backgroundColor('rgba(255,255,255,0.16)')
                          .borderRadius(R.pill)
                          .constraintSize({ maxWidth: 150 })
                        }, (file: LibraryRef): string => file.path)
                      }
                      .justifyContent(FlexAlign.End)
                    }
                    Text(message.content)
                      .fontSize(FS.body)
                      .fontColor(T.onAction(this.dark))
                      .backgroundColor(T.action(this.dark))
                      .borderRadius({ topLeft: 12, topRight: 12, bottomLeft: 12, bottomRight: 4 })
                      .padding({ left: 12, right: 12, top: 9, bottom: 9 })
                  }
                  .alignItems(HorizontalAlign.End)
                  .constraintSize({ maxWidth: '82%' })
                } else {
                  Column() {
                    MarkdownView({ content: message.content })
                  }
                  .padding({ left: 12, right: 12, top: 9, bottom: 9 })
                  .backgroundColor(T.pane(this.dark))
                  .borderRadius({ topLeft: 12, topRight: 12, bottomLeft: 4, bottomRight: 12 })
                  .border({ width: 1, color: T.rule(this.dark) })
                  .constraintSize({ maxWidth: '82%' })
                  Blank()
                }
              }
              .width('100%')
            }
          }, (message: SnapshotMessage): string => message.id)

          if (this.toolCalls.length > 0 || this.subagents.length > 0) {
            this.activityCard()
          }

          if (this.questions.length > 0) {
            ForEach(this.questions, (question: ChatQuestion) => {
              this.questionCard(question)
            }, (question: ChatQuestion): string => question.id)
          }

          if (this.busyText !== '') {
            Row({ space: 8 }) {
              LoadingProgress().width(16).height(16).color(T.clay(this.dark))
              Text(this.busyText).fontSize(FS.caption).fontColor(T.ink3(this.dark)).layoutWeight(1)
            }
            .width('100%')
          }
          Column().height(8)
        }
        .width('100%')
        .padding({ left: S.md, right: S.md, top: S.md })
      }
      .layoutWeight(1)
      .width('100%')
      .scrollBar(BarState.Off)

      Column({ space: 6 }) {
        if (this.libraryFiles.length > 0) {
          Scroll() {
            Row({ space: 6 }) {
              ForEach(this.libraryFiles, (file: LibraryRef) => {
                Row({ space: 5 }) {
                  AppIcon({
                    name: file.kind === 'page' ? 'book' : 'file',
                    iconSize: 12,
                    color: T.clayDeep(this.dark),
                    weight: 1.8
                  })
                  Text(file.name)
                    .fontSize(FS.caption)
                    .fontColor(T.clayDeep(this.dark))
                    .maxLines(1)
                  Row() {
                    AppIcon({ name: 'close', iconSize: 11, color: T.ink3(this.dark), weight: 1.8 })
                  }
                  .width(18).height(18)
                  .justifyContent(FlexAlign.Center)
                  .onClick((): void => { this.removeLibraryFile(file.path); })
                }
                .padding({ left: 8, right: 3, top: 4, bottom: 4 })
                .backgroundColor(T.claySoft(this.dark))
                .borderRadius(R.pill)
                .border({ width: 1, color: T.clay(this.dark) })
              }, (file: LibraryRef): string => file.path)
            }
          }
          .scrollable(ScrollDirection.Horizontal)
          .scrollBar(BarState.Off)
          .width('100%')
        }

        Row({ space: 8 }) {
          Row() {
            AppIcon({ name: 'attach', iconSize: 18, color: T.ink3(this.dark) })
          }
          .width(30).height(32)
          .justifyContent(FlexAlign.Center)
          .borderRadius(6)
          .onClick((): void => { void this.openLibraryPicker(); })

          TextInput({ placeholder: '发消息给 Agent…', text: this.input })
            .fontSize(FS.body)
            .fontColor(T.ink(this.dark))
            .placeholderColor(T.ink3(this.dark))
            .caretColor(T.clay(this.dark))
            .backgroundColor('rgba(0,0,0,0)')
            .padding(0)
            .layoutWeight(1)
            .height(38)
            .onChange((value: string): void => { this.input = value; })
            .onSubmit((): void => { void this.send(); })
          Row() {
            if (this.sending) {
              LoadingProgress().width(18).height(18).color(T.clay(this.dark))
            } else {
              AppIcon({ name: 'send', iconSize: 18, color: T.clayDeep(this.dark) })
            }
          }
          .width(34).height(32)
          .justifyContent(FlexAlign.Center)
          .onClick((): void => { void this.send(); })
        }
        .width('100%')
      }
      .padding({ left: 8, right: 10, top: 6, bottom: 6 })
      .backgroundColor(T.composer(this.dark))
      .borderRadius(R.card)
      .border({ width: 1, color: T.rule(this.dark) })
      .margin({ left: S.md, right: S.md, bottom: S.md })

    }
    .width('100%')
    .height('100%')
  }

  @Builder
  activityCard(): void {
    Column({ space: 6 }) {
      Row({ space: 6 }) {
        AppIcon({ name: 'sparkles', iconSize: 15, color: T.ink3(this.dark), weight: 1.7 })
        Text(this.activitySummary())
          .fontSize(FS.caption)
          .fontWeight(600)
          .fontColor(T.ink3(this.dark))
          .layoutWeight(1)
        Text(this.showTools ? '收起' : '展开')
          .fontSize(FS.caption)
          .fontColor(T.clayDeep(this.dark))
          .onClick((): void => { this.showTools = !this.showTools; })
      }
      .width('100%')
      if (this.showTools) {
        ForEach(this.recentTools(), (call: ChatToolCall) => {
          Row({ space: 7 }) {
            AppIcon({
              name: call.status === 'running' ? 'clock' : (call.ok ? 'check' : 'warning'),
              iconSize: 13,
              color: call.status === 'running' ? T.clayDeep(this.dark) : (call.ok ? T.pine(this.dark) : T.danger(this.dark)),
              weight: 1.7
            })
            Text(call.name)
              .fontSize(FS.caption)
              .fontColor(T.ink2(this.dark))
              .fontFamily('monospace')
              .layoutWeight(1)
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
            Text(call.status)
              .fontSize(10)
              .fontColor(T.ink3(this.dark))
          }
          .width('100%')
        }, (call: ChatToolCall): string => call.id + call.status)
        ForEach(this.recentSubagents(), (sub: ChatSubagent) => {
          Row({ space: 7 }) {
            AppIcon({ name: 'agent', iconSize: 13, color: T.slate(this.dark), weight: 1.7 })
            Text(sub.label)
              .fontSize(FS.caption)
              .fontColor(T.ink2(this.dark))
              .layoutWeight(1)
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
            Text(this.subagentStatus(sub))
              .fontSize(10)
              .fontColor(T.ink3(this.dark))
          }
          .width('100%')
        }, (sub: ChatSubagent): string => sub.id + sub.status)
      }
    }
    .width('100%')
    .padding({ left: 10, right: 10, top: 8, bottom: 8 })
    .backgroundColor(T.track(this.dark))
    .borderRadius(R.control)
  }

  @Builder
  questionCard(question: ChatQuestion): void {
    Column({ space: 6 }) {
      Row({ space: 6 }) {
        AppIcon({ name: 'flag', iconSize: 15, color: T.clayDeep(this.dark), weight: 1.7 })
        Text(question.header === '' ? 'Agent 提问' : question.header)
          .fontSize(FS.caption)
          .fontWeight(650)
          .fontColor(T.clayDeep(this.dark))
          .layoutWeight(1)
        Text('回答')
          .fontSize(FS.caption)
          .fontWeight(650)
          .fontColor(T.clayDeep(this.dark))
          .onClick((): void => { this.beginAnswer(question); })
      }
      .width('100%')
      Text(question.question)
        .fontSize(FS.body)
        .fontColor(T.ink(this.dark))
        .lineHeight(20)
        .width('100%')
      if (question.options.length > 0) {
        Text(question.options.length.toString() + ' 个选项 · ' +
          (question.multiSelect ? '可多选' : '单选'))
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
      }
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
    .padding(11)
    .backgroundColor(T.claySoft(this.dark))
    .borderRadius(R.card)
    .border({ width: 1, color: T.clay(this.dark) })
  }

  @Builder
  sessionSheet(session: ChatSession): void {
    SheetOverlay({
      title: session.title,
      onClose: (): void => { this.showSessionSheet = false; }
    }) {
      Column({ space: 2 }) {
        if (session.systemKey === undefined || session.systemKey === null || session.systemKey === '') {
          this.actionRow('pin', session.pinned === true ? '取消置顶' : '置顶会话',
            session.pinned === true ? '回到按时间排序的主列表' : '固定在最前面', false,
            (): void => { void this.patchSession({ pinned: session.pinned !== true }); });
          this.actionRow('bookmark', session.archived === true ? '移出归档' : '归档会话',
            session.archived === true ? '恢复到主列表' : '收进已归档分组', false,
            (): void => { void this.patchSession({ archived: session.archived !== true }); });
        }
        this.actionRow('edit', '重命名', '给这段对话换个标题', false, (): void => {
          this.renameText = session.title;
          this.showSessionSheet = false;
          this.showRenameSheet = true;
        });
        this.actionRow('agent', '本对话模型', this.modelLabelOf(session), false, (): void => {
          this.showSessionSheet = false;
          void this.openModelSheet();
        });
        if (this.lastRunId !== '' && this.active !== null && this.active.id === session.id) {
          this.actionRow('inbox-arrow', this.ingesting ? '正在沉淀…' : '沉淀到知识库',
            '把这轮对话写进 原始资料/对话', false, (): void => { void this.ingestLast(); });
        }
        if (session.systemKey === undefined || session.systemKey === null || session.systemKey === '') {
          this.actionRow('folder', '移动到分组', this.groupNameOf(session), false, (): void => {
            this.showSessionSheet = false;
            this.groupName = '';
            this.showGroupSheet = true;
          });
        }
        this.actionRow('clock', '自动归档规则', this.policyLabel(), false, (): void => {
          this.showSessionSheet = false;
          this.showPolicySheet = true;
        });
        if (session.systemKey === undefined || session.systemKey === null || session.systemKey === '') {
          this.actionRow('chevron-up', '上移', '在同一个分组里提前一位', false,
            (): void => { void this.moveSessionOrder(session, -1); });
          this.actionRow('chevron-down', '下移', '在同一个分组里往后一位', false,
            (): void => { void this.moveSessionOrder(session, 1); });
        }
        if (session.systemKey === undefined || session.systemKey === null || session.systemKey === '') {
          this.actionRow('trash', this.deleteArmed ? '再点一次确认删除' : '删除会话',
            '删除后无法恢复，正在回复的轮次会停止', true,
            (): void => {
              if (this.deleteArmed) {
                void this.deleteSession(session);
              } else {
                this.deleteArmed = true;
              }
            });
        }
        Column().height(8)
      }
      .width('100%')
    }
  }

  @Builder
  actionRow(icon: string, label: string, detail: string, danger: boolean, action: () => void): void {
    Row({ space: 10 }) {
      Row() {
        AppIcon({
          name: icon, iconSize: 18,
          color: danger ? T.danger(this.dark) : T.ink2(this.dark), weight: 1.7
        })
      }
      .width(32).height(32)
      .justifyContent(FlexAlign.Center)
      Column({ space: 2 }) {
        Text(label)
          .fontSize(FS.body)
          .fontWeight(600)
          .fontColor(danger ? T.danger(this.dark) : T.ink(this.dark))
        if (detail !== '') {
          Text(detail)
            .fontSize(FS.caption)
            .fontColor(T.ink3(this.dark))
            .maxLines(2)
        }
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)
    }
    .width('100%')
    .padding({ left: 4, right: 4, top: 9, bottom: 9 })
    .borderRadius(R.control)
    .onClick((): void => action())
  }

  @Builder
  renameSheet(): void {
    SheetOverlay({
      title: '重命名会话',
      onClose: (): void => { this.showRenameSheet = false; }
    }) {
      Column({ space: 12 }) {
        TextInput({ placeholder: '会话标题', text: this.renameText })
          .fontSize(FS.body)
          .fontColor(T.ink(this.dark))
          .placeholderColor(T.ink3(this.dark))
          .caretColor(T.clay(this.dark))
          .backgroundColor(T.composer(this.dark))
          .borderRadius(R.control)
          .border({ width: 1, color: T.rule(this.dark) })
          .height(42)
          .padding({ left: 11, right: 11 })
          .onChange((value: string): void => { this.renameText = value; })
        AppButton({
          label: '保存',
          kind: 'primary',
          wide: true,
          disabled: this.actionBusy || this.renameText.trim() === '',
          onTap: (): void => { void this.renameSession(); }
        })
        Column().height(8)
      }
      .width('100%')
    }
  }

  @Builder
  modelSheet(): void {
    SheetOverlay({
      title: '本对话模型',
      onClose: (): void => { this.showModelSheet = false; }
    }) {
      Column({ space: 2 }) {
        if (this.modelsLoading) {
          LoadingRow({ text: '正在读取可用模型…' })
        } else {
          this.modelRow('', '', '跟随默认模型', this.defaultModelLabel(), this.sessionUsesDefault());
          ForEach(this.modelOptions, (option: ChatModelOption) => {
            this.modelRow(option.provider, option.model, option.label,
              option.providerLabel, this.sessionUsesModel(option));
          }, (option: ChatModelOption): string => option.provider + ':' + option.model)
          if (this.modelOptions.length === 0) {
            Text('中枢还没有配置可切换的模型')
              .fontSize(FS.small)
              .fontColor(T.ink3(this.dark))
              .padding(S.sm)
          }
        }
        Column().height(8)
      }
      .width('100%')
    }
  }

  @Builder
  modelRow(provider: string, model: string, label: string, detail: string, selected: boolean): void {
    Row({ space: 10 }) {
      Row() {
        if (selected) {
          AppIcon({ name: 'check', iconSize: 14, color: T.onAction(this.dark), weight: 2.1 })
        }
      }
      .width(22).height(22)
      .borderRadius(11)
      .justifyContent(FlexAlign.Center)
      .border({ width: 1.5, color: selected ? T.action(this.dark) : T.rule2(this.dark) })
      .backgroundColor(selected ? T.action(this.dark) : 'rgba(0,0,0,0)')
      Column({ space: 2 }) {
        Text(label)
          .fontSize(FS.body)
          .fontWeight(selected ? 650 : 550)
          .fontColor(T.ink(this.dark))
        if (detail !== '') {
          Text(detail)
            .fontSize(FS.caption)
            .fontColor(T.ink3(this.dark))
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
        }
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)
    }
    .width('100%')
    .padding({ left: 8, right: 8, top: 10, bottom: 10 })
    .borderRadius(R.control)
    .onClick((): void => { void this.pickModel(provider, model); })
  }

  @Builder
  groupSheet(session: ChatSession): void {
    SheetOverlay({
      title: '移动到分组',
      onClose: (): void => {
        if (!this.groupSaving) this.showGroupSheet = false;
      }
    }) {
      Column({ space: 2 }) {
        this.groupRow('', '未分组', session.groupId === undefined || session.groupId === '' || session.groupId === null);
        ForEach(this.groups, (group: SessionGroup) => {
          this.groupRow(group.id, group.name, session.groupId === group.id);
        }, (group: SessionGroup): string => group.id)
        Divider().color(T.rule(this.dark)).strokeWidth(1).margin({ top: 6, bottom: 6 })
        Row({ space: 8 }) {
          TextInput({ placeholder: '新建分组名称', text: this.groupName })
            .fontSize(FS.small)
            .fontColor(T.ink(this.dark))
            .placeholderColor(T.ink3(this.dark))
            .backgroundColor(T.composer(this.dark))
            .borderRadius(R.control)
            .border({ width: 1, color: T.rule(this.dark) })
            .height(38)
            .padding({ left: 10, right: 10 })
            .layoutWeight(1)
            .onChange((value: string): void => { this.groupName = value; })
          AppButton({
            label: this.groupSaving ? '处理中…' : '新建并移入',
            kind: 'secondary',
            disabled: this.groupSaving || this.groupName.trim() === '',
            onTap: (): void => { void this.createGroup(); }
          })
        }
        .width('100%')
        Column().height(8)
      }
      .width('100%')
    }
  }

  @Builder
  groupRow(id: string, label: string, selected: boolean): void {
    Row({ space: 10 }) {
      Row() {
        if (selected) {
          AppIcon({ name: 'check', iconSize: 14, color: T.onAction(this.dark), weight: 2.1 })
        }
      }
      .width(22).height(22)
      .borderRadius(11)
      .justifyContent(FlexAlign.Center)
      .border({ width: 1.5, color: selected ? T.action(this.dark) : T.rule2(this.dark) })
      .backgroundColor(selected ? T.action(this.dark) : 'rgba(0,0,0,0)')
      Text(label)
        .fontSize(FS.body)
        .fontWeight(selected ? 650 : 550)
        .fontColor(T.ink(this.dark))
        .layoutWeight(1)
    }
    .width('100%')
    .padding({ left: 8, right: 8, top: 11, bottom: 11 })
    .borderRadius(R.control)
    .onClick((): void => { void this.moveToGroup(id); })
  }

  @Builder
  policySheet(): void {
    SheetOverlay({
      title: '自动归档',
      onClose: (): void => { this.showPolicySheet = false; }
    }) {
      Column({ space: 2 }) {
        ForEach(POLICY_OPTIONS, (option: PolicyOption) => {
          Row({ space: 10 }) {
            Row() {
              if (this.policyDays === option.days) {
                AppIcon({ name: 'check', iconSize: 14, color: T.onAction(this.dark), weight: 2.1 })
              }
            }
            .width(22).height(22)
            .borderRadius(11)
            .justifyContent(FlexAlign.Center)
            .border({ width: 1.5, color: this.policyDays === option.days ? T.action(this.dark) : T.rule2(this.dark) })
            .backgroundColor(this.policyDays === option.days ? T.action(this.dark) : 'rgba(0,0,0,0)')
            Column({ space: 2 }) {
              Text(option.label)
                .fontSize(FS.body)
                .fontWeight(this.policyDays === option.days ? 650 : 550)
                .fontColor(T.ink(this.dark))
              Text(option.detail)
                .fontSize(FS.caption)
                .fontColor(T.ink3(this.dark))
            }
            .alignItems(HorizontalAlign.Start)
            .layoutWeight(1)
          }
          .width('100%')
          .padding({ left: 8, right: 8, top: 10, bottom: 10 })
          .borderRadius(R.control)
          .onClick((): void => { void this.pickPolicy(option.days); })
        }, (option: PolicyOption): string => option.days.toString())
        Column().height(8)
      }
      .width('100%')
    }
  }

  @Builder
  questionSheet(): void {
    SheetOverlay({
      title: this.activeQuestion === null
        ? '回答 Agent' : (this.activeQuestion.header === '' ? 'Agent 提问' : this.activeQuestion.header),
      onClose: (): void => { this.showQuestionSheet = false; }
    }) {
      Column({ space: 10 }) {
        if (this.activeQuestion !== null) {
          Text(this.activeQuestion.question)
            .fontSize(FS.body)
            .fontColor(T.ink(this.dark))
            .lineHeight(21)
            .width('100%')
          ForEach(this.activeQuestion.options, (option: ChatQuestionOption) => {
            Row({ space: 9 }) {
              Row() {
                if (this.questionSelected.indexOf(option.label) >= 0) {
                  AppIcon({ name: 'check', iconSize: 13, color: T.onAction(this.dark), weight: 2.2 })
                }
              }
              .width(21).height(21)
              .borderRadius(this.activeQuestion !== null && this.activeQuestion.multiSelect ? 5 : 11)
              .justifyContent(FlexAlign.Center)
              .border({
                width: 1.5,
                color: this.questionSelected.indexOf(option.label) >= 0 ? T.action(this.dark) : T.rule2(this.dark)
              })
              .backgroundColor(this.questionSelected.indexOf(option.label) >= 0 ? T.action(this.dark) : 'rgba(0,0,0,0)')
              Column({ space: 2 }) {
                Text(option.label)
                  .fontSize(FS.body)
                  .fontWeight(550)
                  .fontColor(T.ink(this.dark))
                if (option.description !== undefined && option.description !== '') {
                  Text(option.description)
                    .fontSize(FS.caption)
                    .fontColor(T.ink3(this.dark))
                    .lineHeight(17)
                }
              }
              .alignItems(HorizontalAlign.Start)
              .layoutWeight(1)
            }
            .alignItems(VerticalAlign.Top)
            .width('100%')
            .padding({ left: 8, right: 8, top: 9, bottom: 9 })
            .backgroundColor(this.questionSelected.indexOf(option.label) >= 0
              ? T.track(this.dark) : 'rgba(0,0,0,0)')
            .borderRadius(R.control)
            .onClick((): void => { this.toggleOption(option.label); })
          }, (option: ChatQuestionOption): string => option.label)
          TextInput({ placeholder: '补充说明（可选）', text: this.questionCustom })
            .fontSize(FS.body)
            .fontColor(T.ink(this.dark))
            .placeholderColor(T.ink3(this.dark))
            .caretColor(T.clay(this.dark))
            .backgroundColor(T.composer(this.dark))
            .borderRadius(R.control)
            .border({ width: 1, color: T.rule(this.dark) })
            .height(42)
            .padding({ left: 11, right: 11 })
            .onChange((value: string): void => { this.questionCustom = value; })
          AppButton({
            label: '提交答复',
            kind: 'primary',
            wide: true,
            disabled: this.actionBusy ||
              (this.questionSelected.length === 0 && this.questionCustom.trim() === ''),
            onTap: (): void => { void this.answerQuestion(); }
          })
        }
        Column().height(8)
      }
      .width('100%')
    }
  }

  @Builder
  librarySheet(): void {
    SheetOverlay({
      title: '引用知识库文件',
      onClose: (): void => { this.showLibraryPicker = false; }
    }) {
      Column({ space: 10 }) {
        Text('选中后随这条消息交给 Agent 通读整份内容；Wiki 页面可按规则修改，原始资料保持只读。')
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
          .lineHeight(18)
          .width('100%')
        Row({ space: 8 }) {
          AppIcon({ name: 'search', iconSize: 15, color: T.ink3(this.dark) })
          TextInput({ placeholder: '搜索页面标题、文件名或路径', text: this.pickerQuery })
            .fontSize(FS.small)
            .fontColor(T.ink(this.dark))
            .placeholderColor(T.ink3(this.dark))
            .backgroundColor('rgba(0,0,0,0)')
            .padding(0)
            .layoutWeight(1)
            .height(36)
            .onChange((value: string): void => { this.pickerQuery = value; })
        }
        .padding({ left: 10, right: 10 })
        .backgroundColor(T.composer(this.dark))
        .borderRadius(R.control)
        .border({ width: 1, color: T.rule(this.dark) })
        .width('100%')

        if (this.pickerLoading) {
          LoadingRow({ text: '正在读取知识库…' })
        } else if (this.pickerError !== '') {
          Text(this.pickerError)
            .fontSize(FS.small)
            .fontColor(T.danger(this.dark))
            .width('100%')
        } else if (this.visibleLibraryPages().length === 0 && this.visibleLibraryFiles().length === 0) {
          Text(this.pickerQuery.trim() === ''
            ? '知识库里还没有可引用的 Wiki 页面或原始资料。'
            : '没有匹配「' + this.pickerQuery.trim() + '」的文件。')
            .fontSize(FS.small)
            .fontColor(T.ink3(this.dark))
            .padding({ top: 14, bottom: 14 })
            .width('100%')
            .textAlign(TextAlign.Center)
        } else {
          if (this.visibleLibraryPages().length > 0) {
            Row({ space: 6 }) {
              Text('WIKI 页面')
                .fontSize(10)
                .fontWeight(650)
                .letterSpacing(0.6)
                .fontColor(T.ink3(this.dark))
              Text(this.visibleLibraryPages().length.toString())
                .fontSize(10)
                .fontColor(T.ink3(this.dark))
            }
            .width('100%')
            .padding({ left: 2, top: 2 })
            ForEach(this.visibleLibraryPages(), (entry: LibraryEntry) => {
              this.pickerRow(entry)
            }, (entry: LibraryEntry): string => entry.path)
          }
          if (this.visibleLibraryFiles().length > 0) {
            Row({ space: 6 }) {
              Text('原始资料')
                .fontSize(10)
                .fontWeight(650)
                .letterSpacing(0.6)
                .fontColor(T.ink3(this.dark))
              Text(this.visibleLibraryFiles().length.toString())
                .fontSize(10)
                .fontColor(T.ink3(this.dark))
            }
            .width('100%')
            .padding({ left: 2, top: 8 })
            ForEach(this.visibleLibraryFiles(), (entry: LibraryEntry) => {
              this.pickerRow(entry)
            }, (entry: LibraryEntry): string => entry.path)
          }
        }

        Row({ space: 8 }) {
          AppButton({
            label: '取消',
            kind: 'secondary',
            onTap: (): void => { this.showLibraryPicker = false; }
          })
          AppButton({
            label: this.pickerPicked.length > 0
              ? '引用 ' + this.pickerPicked.length.toString() + ' 份' : '引用文件',
            kind: 'primary',
            disabled: this.pickerPicked.length === 0,
            onTap: (): void => { this.confirmLibraryPick(); }
          })
        }
        .width('100%')
        .justifyContent(FlexAlign.End)
        .margin({ top: 4 })
        Column().height(6)
      }
      .width('100%')
    }
  }

  @Builder
  pickerRow(entry: LibraryEntry): void {
    Row({ space: 9 }) {
      Row() {
        if (this.pickerPicked.indexOf(entry.path) >= 0) {
          AppIcon({ name: 'check', iconSize: 12, color: T.onAction(this.dark), weight: 2.2 })
        }
      }
      .width(20).height(20)
      .borderRadius(5)
      .justifyContent(FlexAlign.Center)
      .border({
        width: 1.5,
        color: this.pickerPicked.indexOf(entry.path) >= 0 ? T.action(this.dark) : T.rule2(this.dark)
      })
      .backgroundColor(this.pickerPicked.indexOf(entry.path) >= 0 ? T.action(this.dark) : 'rgba(0,0,0,0)')
      AppIcon({
        name: entry.kind === 'page' ? 'book' : 'file',
        iconSize: 16,
        color: entry.kind === 'page' ? T.clay(this.dark) : T.slate(this.dark),
        weight: 1.7
      })
      Column({ space: 2 }) {
        Text(entry.name)
          .fontSize(FS.body)
          .fontWeight(550)
          .fontColor(T.ink(this.dark))
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .width('100%')
        Row({ space: 5 }) {
          Text(entry.path)
            .fontSize(10)
            .fontColor(T.ink3(this.dark))
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .layoutWeight(1)
          if (entry.detail !== '') {
            Text(entry.detail)
              .fontSize(9)
              .fontColor(T.ink3(this.dark))
              .backgroundColor(T.track(this.dark))
              .borderRadius(R.pill)
              .padding({ left: 5, right: 5, top: 1, bottom: 1 })
          }
        }
        .width('100%')
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)
    }
    .width('100%')
    .padding({ left: 6, right: 6, top: 9, bottom: 9 })
    .borderRadius(R.control)
    .backgroundColor(this.pickerPicked.indexOf(entry.path) >= 0 ? T.track(this.dark) : 'rgba(0,0,0,0)')
    .onClick((): void => { this.toggleLibraryPick(entry.path); })
  }

  private async openLibraryPicker(): Promise<void> {
    this.showLibraryPicker = true;
    this.pickerQuery = '';
    this.pickerPicked = [];
    if (this.pickerEntries.length > 0 || this.pickerLoading) return;
    this.pickerLoading = true;
    this.pickerError = '';
    const entries: LibraryEntry[] = [];
    try {
      const pages = await Repo.listPages('Wiki');
      for (const page of pages) {
        if (!page.path.startsWith('Wiki/')) continue;
        entries.push({
          path: page.path, name: page.title, kind: 'page', group: 'page',
          detail: this.pageTypeLabel(page.type)
        });
      }
    } catch (e) {
      this.pickerError = e instanceof Error ? e.message : '页面读取失败';
    }
    try {
      const files = await Repo.files('原始资料', '');
      for (const file of files) {
        if (!file.path.startsWith('原始资料/')) continue;
        entries.push({
          path: file.path, name: file.name, kind: 'file', group: 'raw',
          detail: file.ext === undefined ? '' : file.ext.toUpperCase()
        });
      }
    } catch (e) {
      if (this.pickerError === '') {
        this.pickerError = e instanceof Error ? e.message : '原始资料读取失败';
      }
    }
    this.pickerEntries = entries;
    this.pickerLoading = false;
  }

  private visibleLibraryPages(): LibraryEntry[] {
    const query = this.pickerQuery.trim().toLowerCase();
    return this.pickerEntries.filter((entry: LibraryEntry): boolean => {
      if (entry.group !== 'page') return false;
      if (query === '') return true;
      return entry.name.toLowerCase().includes(query) || entry.path.toLowerCase().includes(query);
    });
  }

  private visibleLibraryFiles(): LibraryEntry[] {
    const query = this.pickerQuery.trim().toLowerCase();
    return this.pickerEntries.filter((entry: LibraryEntry): boolean => {
      if (entry.group !== 'raw') return false;
      if (query === '') return true;
      return entry.name.toLowerCase().includes(query) || entry.path.toLowerCase().includes(query);
    });
  }

  private toggleLibraryPick(path: string): void {
    const index = this.pickerPicked.indexOf(path);
    if (index >= 0) {
      this.pickerPicked = this.pickerPicked.filter((item: string): boolean => item !== path);
    } else {
      this.pickerPicked = this.pickerPicked.concat([path]);
    }
  }

  private confirmLibraryPick(): void {
    const merged: LibraryRef[] = this.libraryFiles.slice(0);
    for (const entry of this.pickerEntries) {
      if (this.pickerPicked.indexOf(entry.path) < 0) continue;
      let exists = false;
      for (const file of merged) {
        if (file.path === entry.path) {
          exists = true;
          break;
        }
      }
      if (!exists) merged.push({ path: entry.path, name: entry.name, kind: entry.kind });
      if (merged.length >= 20) break;
    }
    this.libraryFiles = merged;
    this.showLibraryPicker = false;
    this.pickerPicked = [];
  }

  private removeLibraryFile(path: string): void {
    this.libraryFiles = this.libraryFiles.filter((file: LibraryRef): boolean => file.path !== path);
  }

  private pageTypeLabel(type: string): string {
    if (type === 'concept') return '概念';
    if (type === 'entity') return '实体';
    if (type === 'person') return '人物';
    if (type === 'customer') return '客户';
    if (type === 'org') return '组织';
    if (type === 'project') return '项目';
    if (type === 'query') return '查询';
    return '页面';
  }

  private async loadSessions(openId: string): Promise<void> {
    this.loading = true;
    this.error = '';
    try {
      const overview = await Repo.session.hub.sessionsOverview();
      this.sessions = overview.sessions;
      this.groups = Array.isArray(overview.sessionGroups) ? overview.sessionGroups : [];
      if (overview.sessionPolicy !== undefined && overview.sessionPolicy !== null) {
        this.policyDays = overview.sessionPolicy.autoArchiveDays;
      }
      if (openId !== '') {
        const found = this.sessions.find((session: ChatSession): boolean => session.id === openId);
        if (found === undefined) {
          await this.openById(openId);
        } else {
          await this.openSession(found);
        }
      }
    } catch (e) {
      this.error = e instanceof Error ? e.message : '会话加载失败';
    } finally {
      this.loading = false;
    }
  }

  private sections(): SessionSection[] {
    const sections: SessionSection[] = [];
    const query = this.sessionQuery.trim().toLowerCase();
    let active = this.sessions.filter((session: ChatSession): boolean => session.archived !== true);
    if (query !== '') {
      active = active.filter((session: ChatSession): boolean => session.title.toLowerCase().includes(query));
    }
    const pinned = active.filter((session: ChatSession): boolean => session.pinned === true);
    if (pinned.length > 0) {
      sections.push({ key: 'pinned', title: '置顶', sessions: pinned });
    }
    const rest = active.filter((session: ChatSession): boolean => session.pinned !== true);
    const grouped = new Set<string>();
    for (const group of this.groups) {
      const members = rest.filter((session: ChatSession): boolean => session.groupId === group.id);
      if (members.length > 0) {
        sections.push({ key: 'group:' + group.id, title: group.name, sessions: members });
        grouped.add(group.id);
      }
    }
    const ungrouped = rest.filter((session: ChatSession): boolean => {
      if (session.groupId === undefined || session.groupId === '') return true;
      return !grouped.has(session.groupId);
    });
    if (ungrouped.length > 0) {
      sections.push({
        key: 'ungrouped',
        title: this.groups.length > 0 ? '未分组' : '',
        sessions: ungrouped
      });
    }
      if (this.showArchived) {
        let archived = this.sessions.filter((session: ChatSession): boolean => session.archived === true);
        if (query !== '') {
          archived = archived.filter((session: ChatSession): boolean => session.title.toLowerCase().includes(query));
        }
        if (archived.length > 0) {
          sections.push({ key: 'archived', title: '已归档', sessions: archived });
        }
      }
    return sections;
  }

  private archivedCount(): number {
    return this.sessions.filter((session: ChatSession): boolean => session.archived === true).length;
  }

  private sessionLine(session: ChatSession): string {
    const parts: string[] = [];
    if (session.running === true) parts.push('正在回复');
    parts.push(this.modelLabelOf(session));
    parts.push(this.relative(session.updatedAt));
    return parts.join(' · ');
  }

  private policyLabel(): string {
    if (this.policyDays <= 0) return '自动归档已关闭';
    return this.policyDays.toString() + ' 天无消息自动归档';
  }

  private async createSession(): Promise<void> {
    try {
      const session = await Repo.session.hub.createSession('新对话');
      this.sessions = [session].concat(this.sessions);
      await this.openSession(session);
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '创建会话失败');
    }
  }

  private async openById(id: string): Promise<void> {
    this.busyText = '';
    this.messages = [];
    this.toolCalls = [];
    this.subagents = [];
    this.questions = [];
    try {
      const text = await Repo.session.hub.sessionMessages(id);
      const snapshot = JSON.parse(text) as SnapshotPayload;
      this.applySnapshot(snapshot);
      void this.attachActiveRun();
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '会话加载失败');
      this.active = null;
    }
  }

  private async openSession(session: ChatSession): Promise<void> {
    this.active = session;
    this.messages = [];
    this.toolCalls = [];
    this.subagents = [];
    this.questions = [];
    this.busyText = '';
    try {
      const text = await Repo.session.hub.sessionMessages(session.id);
      const snapshot = JSON.parse(text) as SnapshotPayload;
      this.applySnapshot(snapshot);
      void this.attachActiveRun();
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '会话加载失败');
    }
  }

  private applySnapshot(snapshot: SnapshotPayload): void {
    if (snapshot.session.title !== '') this.active = snapshot.session;
    this.messages = snapshot.messages;
    this.toolCalls = snapshot.toolCalls === undefined ? [] : snapshot.toolCalls;
    this.subagents = snapshot.subagents === undefined ? [] : snapshot.subagents;
    const incoming: ChatQuestion[] = snapshot.questions === undefined ? [] : snapshot.questions;
    for (const question of incoming) {
      if (question.status !== 'pending') continue;
      const known = this.questions.find((item: ChatQuestion): boolean => item.id === question.id);
      if (known === undefined) void Notify.question(question);
    }
    this.questions = incoming;
    if (this.active !== null) this.mergeSession(this.active);
  }

  private mergeSession(session: ChatSession): void {
    let changed = false;
    const next: ChatSession[] = [];
    for (const item of this.sessions) {
      if (item.id === session.id) {
        next.push(session);
        changed = true;
      } else {
        next.push(item);
      }
    }
    if (!changed) next.unshift(session);
    this.sessions = next;
  }

  private closeSession(): void {
    this.closeStream();
    this.stopPoll();
    this.active = null;
    this.messages = [];
    this.toolCalls = [];
    this.subagents = [];
    this.questions = [];
    this.sending = false;
    this.busyText = '';
    void this.loadSessions('');
  }

  private async send(): Promise<void> {
    const text = this.input.trim();
    const files = this.libraryFiles.slice(0);
    const message = text !== '' ? text : this.defaultLibraryMessage(files);
    if (message === '' || this.sending || this.active === null) return;
    const session = this.active;
    this.sending = true;
    this.input = '';
    this.busyText = '正在交给中枢…';
    const userMessage: SnapshotMessage = {
      id: 'local-' + Date.now().toString(),
      role: 'user',
      content: message,
      createdAt: new Date().toISOString()
    };
    if (files.length > 0) userMessage.metadata = { libraryFiles: files };
    this.messages = this.messages.concat([userMessage]);
    try {
      const body: RunBody = { message: message };
      if (files.length > 0) body.context = { libraryFiles: files };
      const textResponse = await Repo.session.hub.json(http.RequestMethod.POST,
        '/api/assistant/sessions/' + encodeURIComponent(session.id) + '/runs', body);
      const parsed = JSON.parse(textResponse) as RunResponse;
      this.lastRunId = parsed.run.id;
      this.canRetry = false;
      this.busyText = parsed.queued === true ? '已排队，等上一轮结束…' : 'Agent 正在回复…';
      this.libraryFiles = [];
      this.listen(parsed.run.id);
      this.startPoll();
    } catch (e) {
      this.sending = false;
      this.busyText = '';
      this.messages = this.messages.filter((item: SnapshotMessage): boolean => item.id !== userMessage.id);
      this.input = text;
      UI.toast(e instanceof Error ? e.message : '发送失败');
    }
  }

  private defaultLibraryMessage(files: LibraryRef[]): string {
    if (files.length === 0) return '';
    return '我引用了知识库里的 ' + files.length.toString() +
      ' 份文件。请先通读，并简要说明每份文件讲了什么；等我进一步安排。';
  }

  private async stopRun(): Promise<void> {
    if (this.lastRunId === '') return;
    try {
      await Repo.session.hub.cancelRun(this.lastRunId);
      UI.toast('已停止');
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '停止失败');
    }
    this.closeStream();
    this.stopPoll();
    this.sending = false;
    this.busyText = '';
    this.canRetry = true;
    await this.refreshSnapshot();
  }

  private async retryLast(): Promise<void> {
    if (this.lastRunId === '' || this.sending) return;
    this.sending = true;
    this.busyText = '正在重试…';
    try {
      const parsed = await Repo.session.hub.retryRun(this.lastRunId);
      this.lastRunId = parsed.run.id;
      this.canRetry = false;
      this.busyText = parsed.queued === true ? '已排队，等上一轮结束…' : 'Agent 正在回复…';
      this.listen(parsed.run.id);
      this.startPoll();
    } catch (e) {
      this.sending = false;
      this.busyText = '';
      this.canRetry = true;
      UI.toast(e instanceof Error ? e.message : '重试失败');
    }
  }

  private async ingestLast(): Promise<void> {
    if (this.lastRunId === '' || this.ingesting) return;
    this.ingesting = true;
    try {
      const path = await Repo.session.hub.ingestRun(this.lastRunId);
      this.showSessionSheet = false;
      UI.toast(path === '' ? '已沉淀到知识库' : '已写入 ' + path);
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '沉淀失败');
    } finally {
      this.ingesting = false;
    }
  }

  private listen(runId: string): void {
    this.closeStream();
    this.stream = Repo.session.hub.streamGet(
      '/api/assistant/runs/' + encodeURIComponent(runId) + '/events',
      {
        onEvent: (event: string, data: string): void => {
          if (event === 'snapshot') {
            try {
              const snapshot = JSON.parse(data) as SnapshotPayload;
              this.applySnapshot(snapshot);
            } catch (e) {
              // 快照解析失败时保留现有消息
            }
          } else if (event === 'delta') {
            try {
              const delta = JSON.parse(data) as DeltaPayload;
              this.appendDelta(delta);
            } catch (e) {
              // 忽略不完整事件
            }
          } else if (event === 'status') {
            try {
              const status = JSON.parse(data) as StatusPayload;
              this.busyText = status.text;
            } catch (e) {
              // 忽略
            }
          } else if (event === 'question') {
            try {
              const question = JSON.parse(data) as ChatQuestion;
              this.upsertQuestion(question);
            } catch (e) {
              // 下一次快照会补齐
            }
          } else if (event === 'completed' || event === 'error') {
            this.sending = false;
            this.busyText = '';
            if (event === 'error') this.canRetry = true;
            void this.refreshSnapshot();
            this.stopPoll();
          }
        },
        onDone: (): void => {
          this.sending = false;
          this.busyText = '';
          this.stopPoll();
          void this.refreshSnapshot();
        },
        onError: (message: string): void => {
          this.canRetry = true;
          this.busyText = '事件流中断，正在用快照兜底';
          this.startPoll();
        }
      });
  }

  private appendDelta(delta: DeltaPayload): void {
    this.busyText = '';
    let found = false;
    const next: SnapshotMessage[] = [];
    for (const message of this.messages) {
      if (message.id === delta.messageId) {
        found = true;
        next.push({
          id: message.id,
          role: message.role,
          content: message.content + delta.text,
          createdAt: message.createdAt,
          metadata: message.metadata
        });
      } else {
        next.push(message);
      }
    }
    if (!found) {
      const meta: MessageMeta = { kind: delta.kind === undefined ? '' : delta.kind };
      next.push({
        id: delta.messageId,
        role: 'assistant',
        content: delta.text,
        createdAt: new Date().toISOString(),
        metadata: meta
      });
    }
    this.messages = next;
  }

  private upsertQuestion(question: ChatQuestion): void {
    const next: ChatQuestion[] = [];
    let known = false;
    for (const item of this.questions) {
      if (item.id !== question.id) next.push(item);
      else known = true;
    }
    if (question.status === 'pending') next.push(question);
    this.questions = next;
    if (!known && question.status === 'pending') void Notify.question(question);
  }

  private async attachActiveRun(): Promise<void> {
    if (this.active === null) return;
    const sessionId = this.active.id;
    try {
      const runs = await Repo.session.hub.activeRuns();
      const found = runs.find((run: AgentRunInfo): boolean => run.sessionId === sessionId &&
        (run.status === 'running' || run.status === 'queued'));
      if (found !== undefined) {
        this.lastRunId = found.id;
        this.sending = true;
        this.busyText = found.status === 'queued' ? '已排队，等上一轮结束…' : '正在接上运行中的回复…';
        this.listen(found.id);
        this.startPoll();
      }
    } catch (e) {
      // 接不上事件流时仍可手动刷新
    }
  }

  private async refreshSnapshot(): Promise<void> {
    if (this.active === null) return;
    try {
      const text = await Repo.session.hub.sessionMessages(this.active.id);
      const snapshot = JSON.parse(text) as SnapshotPayload;
      this.applySnapshot(snapshot);
    } catch (e) {
      // 刷新失败保留当前内容
    }
  }

  private startPoll(): void {
    if (this.pollTimer >= 0) return;
    this.pollTimer = setInterval((): void => {
      void this.pollSnapshot();
    }, 3000);
  }

  private stopPoll(): void {
    if (this.pollTimer >= 0) {
      clearInterval(this.pollTimer);
      this.pollTimer = -1;
    }
  }

  private async pollSnapshot(): Promise<void> {
    if (this.active === null) {
      this.stopPoll();
      return;
    }
    try {
      const text = await Repo.session.hub.sessionMessages(this.active.id);
      const snapshot = JSON.parse(text) as SnapshotPayload;
      this.applySnapshot(snapshot);
      if (this.active !== null && this.active.running !== true) {
        this.stopPoll();
        if (this.busyText !== '' && this.questions.length === 0) {
          this.sending = false;
          this.busyText = '';
        }
      }
    } catch (e) {
      // 下一次再试
    }
  }

  private async patchSession(body: SessionPatchBody): Promise<void> {
    const session = this.selectedSession;
    if (session === null || this.actionBusy) return;
    this.actionBusy = true;
    try {
      const updated = await Repo.session.hub.patchSession(session.id, body);
      this.mergeSession(updated);
      if (this.active !== null && this.active.id === updated.id) this.active = updated;
      this.selectedSession = updated;
      this.deleteArmed = false;
      this.showSessionSheet = false;
      if (body.archived !== undefined) this.showArchived = body.archived !== true;
      UI.toast(body.archived === true ? '已归档' : (body.pinned !== undefined ? '已更新' : '已保存'));
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '操作失败');
    } finally {
      this.actionBusy = false;
    }
  }

  private async renameSession(): Promise<void> {
    const session = this.selectedSession;
    const title = this.renameText.trim();
    if (session === null || title === '' || this.actionBusy) return;
    this.actionBusy = true;
    try {
      const updated = await Repo.session.hub.patchSession(session.id, { title: title });
      this.mergeSession(updated);
      if (this.active !== null && this.active.id === updated.id) this.active = updated;
      this.selectedSession = updated;
      this.showRenameSheet = false;
      UI.toast('已重命名');
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '重命名失败');
    } finally {
      this.actionBusy = false;
    }
  }

  private async deleteSession(session: ChatSession): Promise<void> {
    if (this.actionBusy) return;
    this.actionBusy = true;
    try {
      await Repo.session.hub.deleteSession(session.id);
      this.sessions = this.sessions.filter((item: ChatSession): boolean => item.id !== session.id);
      if (this.active !== null && this.active.id === session.id) {
        this.closeSession();
      }
      this.showSessionSheet = false;
      this.deleteArmed = false;
      UI.toast('会话已删除');
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '删除失败');
    } finally {
      this.actionBusy = false;
    }
  }

  private async openModelSheet(): Promise<void> {
    this.showModelSheet = true;
    if (this.modelOptions.length > 0) return;
    this.modelsLoading = true;
    try {
      const payload = await Repo.session.hub.assistantModels();
      this.defaultModel = payload.default;
      this.modelOptions = payload.options;
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '模型列表加载失败');
    } finally {
      this.modelsLoading = false;
    }
  }

  private async pickModel(provider: string, model: string): Promise<void> {
    const session = this.active !== null ? this.active : this.selectedSession;
    if (session === null || this.actionBusy) return;
    this.actionBusy = true;
    try {
      let route: AgentModelRoute | null = null;
      if (provider !== '' && model !== '') {
        route = { provider: provider, model: model };
      }
      const updated = await Repo.session.hub.patchSession(session.id, { model: route });
      if (this.active !== null && this.active.id === updated.id) this.active = updated;
      this.selectedSession = updated;
      this.mergeSession(updated);
      this.showModelSheet = false;
      UI.toast(provider === '' ? '已跟随默认模型' : '已切换本对话模型');
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '切换模型失败');
    } finally {
      this.actionBusy = false;
    }
  }

  private groupNameOf(session: ChatSession): string {
    if (session.groupId === undefined || session.groupId === null || session.groupId === '') return '未分组';
    for (const group of this.groups) {
      if (group.id === session.groupId) return group.name;
    }
    return '未分组';
  }

  private dropOnSession(target: ChatSession): void {
    const sourceId = this.dragSessionId;
    this.dragSessionId = '';
    if (sourceId === '' || sourceId === target.id) return;
    const source = this.sessions.find((item: ChatSession): boolean => item.id === sourceId);
    if (source === undefined) return;
    const groupId = target.groupId === undefined || target.groupId === null ? '' : target.groupId;
    const sourceGroup = source.groupId === undefined || source.groupId === null ? '' : source.groupId;
    if (sourceGroup !== groupId) {
      UI.toast('只能在同一分组内拖动排序');
      return;
    }
    const peers: ChatSession[] = this.sessions.filter((item: ChatSession): boolean => {
      if (item.archived === true) return false;
      if (item.systemKey !== undefined && item.systemKey !== null && item.systemKey !== '') return false;
      const itemGroup = item.groupId === undefined || item.groupId === null ? '' : item.groupId;
      return itemGroup === groupId;
    });
    const from = peers.findIndex((item: ChatSession): boolean => item.id === sourceId);
    const to = peers.findIndex((item: ChatSession): boolean => item.id === target.id);
    if (from < 0 || to < 0) return;
    const next = peers.slice(0);
    const moved = next.splice(from, 1)[0];
    next.splice(to, 0, moved);
    const ids: string[] = [];
    for (const item of next) ids.push(item.id);
    void this.persistSessionOrder(ids, groupId);
  }

  private async persistSessionOrder(ids: string[], groupId: string): Promise<void> {
    try {
      const result = await Repo.session.hub.reorderSessions(ids, groupId);
      this.sessions = result.sessions;
      this.groups = result.sessionGroups;
      UI.toast('顺序已更新');
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '排序失败');
    }
  }

  private async moveSessionOrder(session: ChatSession, delta: number): Promise<void> {
    const groupId = session.groupId === undefined || session.groupId === null ? '' : session.groupId;
    const peers: ChatSession[] = this.sessions.filter((item: ChatSession): boolean => {
      if (item.archived === true) return false;
      if (item.systemKey !== undefined && item.systemKey !== null && item.systemKey !== '') return false;
      const itemGroup = item.groupId === undefined || item.groupId === null ? '' : item.groupId;
      return itemGroup === groupId;
    });
    const index = peers.findIndex((item: ChatSession): boolean => item.id === session.id);
    if (index < 0) return;
    const target = index + delta;
    if (target < 0 || target >= peers.length) {
      UI.toast(delta < 0 ? '已经在最前面' : '已经在最后面');
      return;
    }
    const next = peers.slice(0);
    const moved = next.splice(index, 1)[0];
    next.splice(target, 0, moved);
    const ids: string[] = [];
    for (const item of next) ids.push(item.id);
    try {
      const result = await Repo.session.hub.reorderSessions(ids, groupId);
      this.sessions = result.sessions;
      this.groups = result.sessionGroups;
      this.selectedSession = result.sessions.find((item: ChatSession): boolean => item.id === session.id) || session;
      this.showSessionSheet = false;
      UI.toast('顺序已更新');
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '排序失败');
    }
  }

  private async moveToGroup(groupId: string, force: boolean = false): Promise<void> {
    const session = this.selectedSession;
    if (session === null || (this.groupSaving && !force)) return;
    this.groupSaving = true;
    try {
      const result = await Repo.session.hub.arrangeSession(session.id, groupId);
      this.sessions = result.sessions;
      this.groups = result.sessionGroups;
      const updated = result.sessions.find((item: ChatSession): boolean => item.id === session.id);
      if (updated !== undefined) {
        this.selectedSession = updated;
        if (this.active !== null && this.active.id === updated.id) this.active = updated;
      }
      this.showGroupSheet = false;
      UI.toast(groupId === '' ? '已移出分组' : '已移动到分组');
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '移动失败');
    } finally {
      this.groupSaving = false;
    }
  }

  private async createGroup(): Promise<void> {
    const session = this.selectedSession;
    const name = this.groupName.trim();
    if (session === null || name === '' || this.groupSaving) return;
    this.groupSaving = true;
    try {
      const draft: SessionGroup = { id: '', name: name, order: this.groups.length };
      const saved = await Repo.session.hub.saveSessionGroups(this.groups.concat([draft]));
      this.groups = saved;
      const created = saved.find((group: SessionGroup): boolean => group.name === name);
      if (created === undefined) throw new Error('分组创建失败');
      await this.moveToGroup(created.id, true);
      UI.toast('已新建分组并移入');
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '新建分组失败');
    } finally {
      this.groupSaving = false;
    }
  }

  private async pickPolicy(days: number): Promise<void> {
    if (this.actionBusy) return;
    this.actionBusy = true;
    try {
      const policy: SessionPolicy = await Repo.session.hub.saveSessionPolicy(days);
      this.policyDays = policy.autoArchiveDays;
      this.showPolicySheet = false;
      UI.toast(policy.autoArchiveDays === 0 ? '已关闭自动归档' : '已设置自动归档');
      await this.loadSessions('');
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '保存失败');
    } finally {
      this.actionBusy = false;
    }
  }

  private beginAnswer(question: ChatQuestion): void {
    this.activeQuestion = question;
    this.questionSelected = question.selected.slice(0);
    this.questionCustom = question.custom;
    this.showQuestionSheet = true;
  }

  private toggleOption(label: string): void {
    if (this.activeQuestion === null) return;
    const index = this.questionSelected.indexOf(label);
    if (this.activeQuestion.multiSelect) {
      if (index >= 0) {
        this.questionSelected = this.questionSelected.filter((item: string): boolean => item !== label);
      } else {
        this.questionSelected = this.questionSelected.concat([label]);
      }
    } else {
      this.questionSelected = [label];
    }
  }

  private async answerQuestion(): Promise<void> {
    const question = this.activeQuestion;
    if (question === null || this.actionBusy) return;
    if (this.questionSelected.length === 0 && this.questionCustom.trim() === '') return;
    this.actionBusy = true;
    try {
      await Repo.session.hub.answerQuestion(question.id, this.questionSelected, this.questionCustom.trim());
      this.questions = this.questions.filter((item: ChatQuestion): boolean => item.id !== question.id);
      this.showQuestionSheet = false;
      this.activeQuestion = null;
      UI.toast('答复已提交');
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '提交失败');
    } finally {
      this.actionBusy = false;
    }
  }

  private sessionUsesDefault(): boolean {
    const session = this.active !== null ? this.active : this.selectedSession;
    if (session === null) return true;
    return session.model === undefined || session.model === null;
  }

  private sessionUsesModel(option: ChatModelOption): boolean {
    const session = this.active !== null ? this.active : this.selectedSession;
    if (session === null || session.model === undefined || session.model === null) return false;
    return session.model.provider === option.provider && session.model.model === option.model;
  }

  private activeModelLabel(): string {
    return this.modelLabelOf(this.active);
  }

  private modelLabelOf(session: ChatSession | null): string {
    if (session === null) return '默认模型';
    if (session.model === undefined || session.model === null) {
      return this.defaultModel === null ? '默认模型' : '默认 · ' + this.defaultModelLabel();
    }
    for (const option of this.modelOptions) {
      if (option.provider === session.model.provider && option.model === session.model.model) {
        return option.label;
      }
    }
    return session.model.provider + ' / ' + session.model.model;
  }

  private defaultModelLabel(): string {
    if (this.defaultModel === null) return '';
    for (const option of this.modelOptions) {
      if (option.provider === this.defaultModel.provider && option.model === this.defaultModel.model) {
        return option.label;
      }
    }
    return this.defaultModel.provider + ' / ' + this.defaultModel.model;
  }

  private activitySummary(): string {
    const parts: string[] = [];
    if (this.toolCalls.length > 0) parts.push('工具 ' + this.toolCalls.length.toString());
    if (this.subagents.length > 0) parts.push('子代理 ' + this.subagents.length.toString());
    return resultJoin(parts);
  }

  private recentTools(): ChatToolCall[] {
    if (this.toolCalls.length <= 8) return this.toolCalls;
    return this.toolCalls.slice(this.toolCalls.length - 8);
  }

  private recentSubagents(): ChatSubagent[] {
    if (this.subagents.length <= 4) return this.subagents;
    return this.subagents.slice(this.subagents.length - 4);
  }

  private subagentStatus(sub: ChatSubagent): string {
    if (sub.status === 'completed') return '完成';
    if (sub.status === 'failed') return '失败';
    if (sub.status === 'background') return '后台';
    return '运行中';
  }

  private closeStream(): void {
    if (this.stream !== null) {
      this.stream.destroy();
      this.stream = null;
    }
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

function resultJoin(parts: string[]): string {
  let out = '';
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) out += ' · ';
    out += parts[i];
  }
  return out;
}
