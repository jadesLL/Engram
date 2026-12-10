import { http } from '@kit.NetworkKit';
import { AppIcon } from '../components/AppIcon';
import { AppButton, EmptyState, LoadingRow, UI } from '../components/Ui';
import { Nav } from '../app/Nav';
import { Repo } from '../data/Repo';
import { ChatSession } from '../data/Models';
import { Session } from '../data/Session';
import { FS, R, S, T } from '../theme/Tokens';

interface SnapshotMessage {
  id: string;
  role: string;
  content: string;
  createdAt: string;
}

interface SnapshotPayload {
  session: ChatSession;
  messages: SnapshotMessage[];
}

interface RunInfo {
  id: string;
  status: string;
}

interface RunResponse {
  run: RunInfo;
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
}

@Component
export struct AgentView {
  @StorageProp('dark') dark: boolean = false;
  @StorageProp('authMode') mode: string = 'local';
  @State sessions: ChatSession[] = [];
  @State messages: SnapshotMessage[] = [];
  @State active: ChatSession | null = null;
  @State loading: boolean = true;
  @State sending: boolean = false;
  @State busyText: string = '';
  @State input: string = '';
  @State error: string = '';
  private stream: http.HttpRequest | null = null;

  aboutToAppear(): void {
    void this.loadSessions();
  }

  aboutToDisappear(): void {
    this.closeStream();
  }

  build() {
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
  }

  @Builder
  sessionList(): void {
    Column() {
      Row() {
        Column({ space: 4 }) {
          Text('Agent')
            .fontSize(25)
            .fontWeight(650)
            .fontColor(T.ink(this.dark))
          Text('与中枢内置 Agent 对话')
            .fontSize(FS.small)
            .fontColor(T.ink2(this.dark))
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)
        AppButton({
          label: '新对话',
          icon: 'plus',
          kind: 'primary',
          onTap: (): void => { void this.createSession(); }
        })
      }
      .width('100%')
      .padding({ left: S.lg, right: S.lg, top: S.lg, bottom: S.sm })

      if (this.loading) {
        LoadingRow({ text: '正在读取会话…' })
      } else if (this.error !== '') {
        Text(this.error).fontSize(FS.small).fontColor(T.danger(this.dark)).padding(S.lg)
      } else if (this.sessions.length === 0) {
        EmptyState({ icon: 'agent', title: '还没有对话', detail: '点「新对话」开始。' })
      } else {
        Scroll() {
          Column() {
            ForEach(this.sessions, (session: ChatSession, index: number) => {
              Column() {
                Row({ space: 10 }) {
                  AppIcon({ name: 'agent', iconSize: 18, color: T.clay(this.dark), weight: 1.6 })
                  Column({ space: 3 }) {
                    Text(session.title)
                      .fontSize(FS.body)
                      .fontWeight(550)
                      .fontColor(T.ink(this.dark))
                      .maxLines(1)
                      .textOverflow({ overflow: TextOverflow.Ellipsis })
                      .width('100%')
                    Text(this.relative(session.updatedAt))
                      .fontSize(FS.caption)
                      .fontColor(T.ink3(this.dark))
                  }
                  .layoutWeight(1)
                  .alignItems(HorizontalAlign.Start)
                  if (session.running === true) {
                    LoadingProgress().width(16).height(16).color(T.clay(this.dark))
                  }
                }
                .width('100%')
                .padding({ left: 12, right: 12, top: 11, bottom: 11 })
                .onClick((): void => { void this.openSession(session); })
                if (index < this.sessions.length - 1) {
                  Divider().color(T.rule(this.dark)).strokeWidth(1).margin({ left: 40 })
                }
              }
            }, (session: ChatSession): string => session.id)
          }
          .backgroundColor(T.pane(this.dark))
          .borderRadius(R.card)
          .border({ width: 1, color: T.rule(this.dark) })
          .margin({ left: S.lg, right: S.lg, bottom: S.lg })
        }
        .layoutWeight(1)
        .scrollBar(BarState.Off)
        .width('100%')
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
        Text(this.active === null ? '对话' : this.active.title)
          .fontSize(FS.body)
          .fontWeight(650)
          .fontColor(T.ink(this.dark))
          .layoutWeight(1)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
        if (this.sending) {
          Text('回复中').fontSize(FS.caption).fontColor(T.clayDeep(this.dark))
        }
      }
      .width('100%')
      .height(50)
      .padding({ left: S.sm, right: S.md })
      .border({ width: { bottom: 1 }, color: T.rule(this.dark) })

      Scroll() {
        Column({ space: 10 }) {
          if (this.messages.length === 0) {
            EmptyState({ icon: 'agent', title: '开始对话', detail: '消息会交给中枢的内置 Agent 处理。' })
          }
          ForEach(this.messages, (message: SnapshotMessage) => {
            Row() {
              if (message.role === 'user') {
                Blank()
                Text(message.content)
                  .fontSize(FS.body)
                  .fontColor(T.onAction(this.dark))
                  .backgroundColor(T.action(this.dark))
                  .borderRadius({ topLeft: 12, topRight: 12, bottomLeft: 12, bottomRight: 4 })
                  .padding({ left: 12, right: 12, top: 9, bottom: 9 })
                  .constraintSize({ maxWidth: '82%' })
              } else {
                Text(message.content)
                  .fontSize(FS.body)
                  .fontColor(T.ink(this.dark))
                  .backgroundColor(T.pane(this.dark))
                  .borderRadius({ topLeft: 12, topRight: 12, bottomLeft: 4, bottomRight: 12 })
                  .border({ width: 1, color: T.rule(this.dark) })
                  .padding({ left: 12, right: 12, top: 9, bottom: 9 })
                  .constraintSize({ maxWidth: '82%' })
                Blank()
              }
            }
            .width('100%')
          }, (message: SnapshotMessage): string => message.id)
          if (this.busyText !== '') {
            Row({ space: 8 }) {
              LoadingProgress().width(16).height(16).color(T.clay(this.dark))
              Text(this.busyText).fontSize(FS.caption).fontColor(T.ink3(this.dark))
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

      Row({ space: 8 }) {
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
      .padding({ left: 12, right: 10, top: 6, bottom: 6 })
      .backgroundColor(T.composer(this.dark))
      .borderRadius(R.card)
      .border({ width: 1, color: T.rule(this.dark) })
      .margin({ left: S.md, right: S.md, bottom: S.md })
    }
    .width('100%')
    .height('100%')
  }

  private async loadSessions(): Promise<void> {
    this.loading = true;
    this.error = '';
    try {
      this.sessions = await Repo.session.hub.assistantSessions();
    } catch (e) {
      this.error = e instanceof Error ? e.message : '会话加载失败';
    } finally {
      this.loading = false;
    }
  }

  private async createSession(): Promise<void> {
    try {
      const session = await Repo.session.hub.createSession('新对话');
      this.sessions.unshift(session);
      await this.openSession(session);
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '创建会话失败');
    }
  }

  private async openSession(session: ChatSession): Promise<void> {
    this.active = session;
    this.messages = [];
    this.busyText = '';
    try {
      const text = await Repo.session.hub.sessionMessages(session.id);
      const snapshot = JSON.parse(text) as SnapshotPayload;
      this.messages = snapshot.messages;
      if (snapshot.session.title !== '') this.active = snapshot.session;
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '会话加载失败');
    }
  }

  private closeSession(): void {
    this.closeStream();
    this.active = null;
    this.messages = [];
    this.sending = false;
    this.busyText = '';
    void this.loadSessions();
  }

  private async send(): Promise<void> {
    const text = this.input.trim();
    if (text === '' || this.sending || this.active === null) return;
    const session = this.active;
    this.sending = true;
    this.input = '';
    this.busyText = '正在交给中枢…';
    const userMessage: SnapshotMessage = {
      id: 'local-' + Date.now().toString(),
      role: 'user',
      content: text,
      createdAt: new Date().toISOString()
    };
    this.messages = this.messages.concat([userMessage]);
    try {
      const body: RunBody = { message: text };
      const textResponse = await Repo.session.hub.json(http.RequestMethod.POST,
        '/api/assistant/sessions/' + encodeURIComponent(session.id) + '/runs', body);
      const parsed = JSON.parse(textResponse) as RunResponse;
      this.busyText = 'Agent 正在回复…';
      this.listen(parsed.run.id);
    } catch (e) {
      this.sending = false;
      this.busyText = '';
      UI.toast(e instanceof Error ? e.message : '发送失败');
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
              this.messages = snapshot.messages;
              if (snapshot.session.title !== '') this.active = snapshot.session;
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
          } else if (event === 'completed' || event === 'error') {
            this.sending = false;
            this.busyText = '';
            void this.refreshSnapshot();
          }
        },
        onDone: (): void => {
          this.sending = false;
          this.busyText = '';
        },
        onError: (message: string): void => {
          this.sending = false;
          this.busyText = '';
          UI.toast('事件流中断：' + message);
        }
      });
  }

  private appendDelta(delta: DeltaPayload): void {
    let found = false;
    const next: SnapshotMessage[] = [];
    for (const message of this.messages) {
      if (message.id === delta.messageId) {
        found = true;
        next.push({
          id: message.id,
          role: message.role,
          content: message.content + delta.text,
          createdAt: message.createdAt
        });
      } else {
        next.push(message);
      }
    }
    if (!found) {
      next.push({
        id: delta.messageId,
        role: 'assistant',
        content: delta.text,
        createdAt: new Date().toISOString()
      });
    }
    this.messages = next;
  }

  private async refreshSnapshot(): Promise<void> {
    if (this.active === null) return;
    try {
      const text = await Repo.session.hub.sessionMessages(this.active.id);
      const snapshot = JSON.parse(text) as SnapshotPayload;
      this.messages = snapshot.messages;
      this.active = snapshot.session;
    } catch (e) {
      // 刷新失败保留当前内容
    }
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
