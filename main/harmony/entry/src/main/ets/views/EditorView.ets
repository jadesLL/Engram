import { http } from '@kit.NetworkKit';
import { common } from '@kit.AbilityKit';
import { AppButton, AppInput, LoadingRow, UI } from '../components/Ui';
import { SheetOverlay } from '../components/SheetOverlay';
import { Nav } from '../app/Nav';
import { Repo } from '../data/Repo';
import { Session } from '../data/Session';
import { VoiceRecorder } from '../data/VoiceRecorder';
import { SseHandlers } from '../data/HubClient';
import { PageDetail } from '../data/Models';
import { FS, R, S, T } from '../theme/Tokens';

interface AiTurn {
  role: string;
  content: string;
}

interface AiBody {
  task: string;
  instruction?: string;
  title?: string;
  document?: string;
  selection?: string;
  before?: string;
  after?: string;
  history?: AiTurn[];
}

interface AiEventPayload {
  text?: string;
  error?: string;
  truncated?: boolean;
}

interface AiResult {
  text?: string;
  error?: string;
}

interface TaskOption {
  key: string;
  label: string;
  hint: string;
}

interface TypeOption {
  key: string;
  label: string;
}

const AI_TASKS: TaskOption[] = [
  { key: 'insert', label: '在此处插入', hint: '在光标位置写一段新内容' },
  { key: 'rewrite', label: '改写选中', hint: '把选中的文字改写后替换原处' },
  { key: 'continue', label: '接着写', hint: '从光标/选中内容之后继续写' },
  { key: 'beautify', label: '全文美化', hint: '只整理 Markdown 结构，不改写事实' }
];

const TYPE_OPTIONS: TypeOption[] = [
  { key: 'concept', label: '概念' },
  { key: 'entity', label: '实体' },
  { key: 'note', label: '笔记' },
  { key: 'query', label: '查询' }
];

const INSERT_PRESETS: string[] = ['写一段背景说明', '列出三条要点', '补一个具体例子'];
const REWRITE_PRESETS: string[] = ['改写成更专业、克制的书面表达', '改写成 Markdown 要点列表', '只修正错别字与病句'];
const CONTINUE_PRESETS: string[] = ['按上文风格继续写', '写出下一步行动清单'];

@Component
export struct EditorView {
  @Prop pageId: string = '';
  @StorageProp('dark') dark: boolean = false;
  @State detail: PageDetail | null = null;
  @State title: string = '';
  @State content: string = '';
  @State tags: string[] = [];
  @State pageType: string = 'note';
  @State loading: boolean = true;
  @State saving: boolean = false;
  @State dirty: boolean = false;
  @State error: string = '';
  @State addingTag: boolean = false;
  @State tagInput: string = '';
  @State showTypeSheet: boolean = false;
  @State showAi: boolean = false;
  @State aiTask: string = 'insert';
  @State aiInstruction: string = '';
  @State aiRunning: boolean = false;
  @State aiStatus: string = '';
  @State aiError: string = '';
  @State aiHistory: AiTurn[] = [];
  @State aiUndo: string = '';
  @State recording: boolean = false;
  @State transcribing: boolean = false;
  @State recordSeconds: number = 0;
  @State selectionStart: number = 0;
  @State selectionEnd: number = 0;
  @StorageLink('editorAgentDock') agentDock: boolean = false;
  private controller: TextAreaController = new TextAreaController();
  private saveTimer: number = -1;
  private savedTitle: string = '';
  private savedContent: string = '';
  private savedType: string = 'note';
  private savedTagsJson: string = '[]';
  private aiStream: http.HttpRequest | null = null;
  private aiBaseBefore: string = '';
  private aiBaseAfter: string = '';
  private aiAnchorStart: number = 0;
  private aiAnchorEnd: number = 0;
  private aiAccum: string = '';
  private aiPendingInstruction: string = '';
  private recordTimer: number = -1;

  aboutToAppear(): void {
    void this.load();
  }

  aboutToDisappear(): void {
    if (this.saveTimer >= 0) {
      clearTimeout(this.saveTimer);
      this.saveTimer = -1;
    }
    this.stopRecordTimer();
    if (this.recording) {
      this.recording = false;
      void VoiceRecorder.cancel();
    }
    this.closeAiStream();
    AppStorage.setOrCreate('editorDirty', false);
  }

  async load(): Promise<void> {
    this.loading = true;
    this.error = '';
    try {
      const detail = await Repo.page(this.pageId);
      this.detail = detail;
      this.title = detail.meta.title;
      this.content = detail.content;
      this.tags = detail.meta.tags.slice(0);
      this.pageType = detail.meta.type;
      this.savedTitle = detail.meta.title;
      this.savedContent = detail.content;
      this.savedType = detail.meta.type;
      this.savedTagsJson = JSON.stringify(detail.meta.tags);
      this.dirty = false;
      AppStorage.setOrCreate('editorDirty', false);
    } catch (e) {
      this.error = e instanceof Error ? e.message : '页面加载失败';
    } finally {
      this.loading = false;
    }
  }

  build() {
    Stack({ alignContent: Alignment.Bottom }) {
      Column() {
        if (this.loading) {
          LoadingRow({ text: '正在打开编辑器…' })
        } else if (this.error !== '' || this.detail === null) {
          Text(this.error === '' ? '页面不存在' : this.error)
            .fontSize(FS.body).fontColor(T.danger(this.dark)).padding(30)
        } else {
          Row({ space: 8 }) {
            Column() {
              AppInput({
                placeholder: '页面标题',
                value: this.title,
                onChange: (value: string): void => {
                  this.title = value;
                  this.markChanged();
                }
              })
            }
            .layoutWeight(1)
            AppButton({
              label: this.saving ? '保存中…' : (this.dirty ? '保存' : '已保存'),
              kind: 'primary',
              disabled: this.saving,
              onTap: (): void => { void this.save(true); }
            })
          }
          .width('100%')
          .padding({ left: S.md, right: S.md, top: S.sm, bottom: 4 })

          this.metaRow()

          this.mdToolbar()

          if (this.showAi) {
            this.aiPanel()
          }

          TextArea({ placeholder: '开始写…', text: this.content, controller: this.controller })
            .fontSize(15)
            .fontColor(T.ink(this.dark))
            .placeholderColor(T.ink3(this.dark))
            .caretColor(T.clay(this.dark))
            .backgroundColor(T.canvas(this.dark))
            .borderRadius(0)
            .padding({ left: S.lg, right: S.lg, top: S.md, bottom: S.md })
            .layoutWeight(1)
            .width('100%')
            .onChange((value: string): void => {
              this.content = value;
              this.markChanged();
            })
            .onTextSelectionChange((selectionStart: number, selectionEnd: number): void => {
              this.selectionStart = selectionStart;
              this.selectionEnd = selectionEnd;
            })
        }
      }
      .width('100%')
      .height('100%')
      .backgroundColor(T.canvas(this.dark))

      if (this.showTypeSheet) {
        this.typeSheet()
      }
    }
    .width('100%')
    .height('100%')
  }

  @Builder
  metaRow(): void {
    Column({ space: 5 }) {
      Row({ space: 6 }) {
        Text(this.typeLabel(this.pageType))
          .fontSize(FS.caption)
          .fontWeight(600)
          .fontColor(T.clayDeep(this.dark))
          .backgroundColor(T.claySoft(this.dark))
          .borderRadius(R.pill)
          .padding({ left: 7, right: 7, top: 3, bottom: 3 })
          .onClick((): void => { this.showTypeSheet = true; })
        ForEach(this.tags, (tag: string) => {
          Row({ space: 3 }) {
            Text('#' + tag)
              .fontSize(FS.caption)
              .fontColor(T.ink2(this.dark))
            Row() {
              Text('×')
                .fontSize(12)
                .fontColor(T.ink3(this.dark))
            }
            .width(14).height(16)
            .justifyContent(FlexAlign.Center)
            .onClick((): void => { this.removeTag(tag); })
          }
          .padding({ left: 6, right: 3, top: 2, bottom: 2 })
          .backgroundColor(T.track(this.dark))
          .borderRadius(R.pill)
        }, (tag: string): string => tag)
        if (!this.addingTag) {
          Text('+ 标签')
            .fontSize(FS.caption)
            .fontColor(T.ink3(this.dark))
            .padding({ left: 5, right: 5, top: 3, bottom: 3 })
            .onClick((): void => {
              this.addingTag = true;
              this.tagInput = '';
              setTimeout((): void => { focusControl.requestFocus('editor-tag-input'); }, 50);
            })
        }
        Blank()
        Text(this.countWords(this.content).toString() + ' 字')
          .fontSize(FS.caption).fontColor(T.ink3(this.dark))
        if (this.saving) {
          Text('保存中')
            .fontSize(FS.caption).fontColor(T.ink3(this.dark))
        } else if (this.dirty) {
          Text('未保存')
            .fontSize(FS.caption).fontColor(T.clayDeep(this.dark))
        }
      }
      .width('100%')
      if (this.addingTag) {
        Row({ space: 6 }) {
          TextInput({ placeholder: '输入标签后回车', text: this.tagInput })
            .id('editor-tag-input')
            .fontSize(FS.caption)
            .fontColor(T.ink(this.dark))
            .placeholderColor(T.ink3(this.dark))
            .backgroundColor(T.composer(this.dark))
            .borderRadius(R.control)
            .border({ width: 1, color: T.rule(this.dark) })
            .height(32)
            .padding({ left: 8, right: 8 })
            .layoutWeight(1)
            .enterKeyType(EnterKeyType.Done)
            .onChange((value: string): void => { this.tagInput = value; })
            .onSubmit((): void => { this.commitTag(); })
          Text('添加')
            .fontSize(FS.caption)
            .fontWeight(650)
            .fontColor(T.clayDeep(this.dark))
            .padding({ left: 4, right: 4 })
            .onClick((): void => { this.commitTag(); })
          Text('取消')
            .fontSize(FS.caption)
            .fontColor(T.ink3(this.dark))
            .padding({ left: 4, right: 4 })
            .onClick((): void => { this.addingTag = false; })
        }
        .width('100%')
      }
      Text(this.detail === null ? '' : this.detail.meta.path)
        .fontSize(FS.caption).fontColor(T.ink3(this.dark)).width('100%')
        .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis })
    }
    .width('100%')
    .padding({ left: S.md, right: S.md, bottom: 4 })
  }

  @Builder
  mdToolbar(): void {
    Scroll() {
      Row({ space: 6 }) {
        this.toolButton('H', (): void => { this.insertMarkdown('## ', '', '小标题'); })
        this.toolButton('B', (): void => { this.insertMarkdown('**', '**', '加粗文字'); })
        this.toolButton('I', (): void => { this.insertMarkdown('*', '*', '斜体文字'); })
        this.toolButton('•', (): void => { this.insertMarkdown('- ', '', '列表项'); })
        this.toolButton('❝', (): void => { this.insertMarkdown('> ', '', '引用'); })
        this.toolButton('</>', (): void => { this.insertMarkdown('```\n', '\n```', '代码'); })
        this.toolButton('链接', (): void => { this.insertMarkdown('[', '](https://)', '链接文字'); })
        this.toolButton('双链', (): void => { this.insertMarkdown('[[', ']]', '页面名'); })
        if (this.recording) {
          Text('停止 ' + this.formatDuration(this.recordSeconds))
            .fontSize(FS.caption)
            .fontWeight(650)
            .fontColor(T.onAction(this.dark))
            .backgroundColor(T.danger(this.dark))
            .borderRadius(R.control)
            .padding({ left: 9, right: 9, top: 5, bottom: 5 })
            .onClick((): void => { void this.stopVoice(); })
        } else if (this.transcribing) {
          Row({ space: 4 }) {
            LoadingProgress().width(12).height(12).color(T.clay(this.dark))
            Text('识别中')
              .fontSize(FS.caption)
              .fontColor(T.ink3(this.dark))
          }
          .padding({ left: 9, right: 9, top: 5, bottom: 5 })
        } else {
          this.toolButton('语音', (): void => { void this.startVoice(); })
        }
        Text('Agent')
          .fontSize(FS.caption)
          .fontWeight(600)
          .fontColor(this.agentDock ? T.onAction(this.dark) : T.ink2(this.dark))
          .backgroundColor(this.agentDock ? T.action(this.dark) : T.track(this.dark))
          .borderRadius(R.control)
          .padding({ left: 9, right: 9, top: 5, bottom: 5 })
          .onClick((): void => {
            AppStorage.setOrCreate('editorAgentDock', !this.agentDock);
          })
        Text('AI 写作')
          .fontSize(FS.caption)
          .fontWeight(650)
          .fontColor(T.clayDeep(this.dark))
          .backgroundColor(T.claySoft(this.dark))
          .borderRadius(R.control)
          .padding({ left: 9, right: 9, top: 5, bottom: 5 })
          .onClick((): void => { this.openAi(); })
      }
      .padding({ left: S.md, right: S.md, top: 4, bottom: 6 })
    }
    .scrollable(ScrollDirection.Horizontal)
    .scrollBar(BarState.Off)
    .width('100%')
    .border({ width: { top: 1, bottom: 1 }, color: T.rule(this.dark) })
  }

  @Builder
  toolButton(label: string, action: () => void): void {
    Text(label)
      .fontSize(FS.caption)
      .fontWeight(600)
      .fontColor(T.ink2(this.dark))
      .backgroundColor(T.track(this.dark))
      .borderRadius(R.control)
      .padding({ left: 9, right: 9, top: 5, bottom: 5 })
      .onClick((): void => action())
  }

  @Builder
  aiPanel(): void {
    Column({ space: 7 }) {
      Row({ space: 6 }) {
        Text('AI 写作')
          .fontSize(FS.caption)
          .fontWeight(650)
          .fontColor(T.clayDeep(this.dark))
        if (this.aiRunning) {
          LoadingProgress().width(14).height(14).color(T.clay(this.dark))
        }
        Blank()
        if (this.aiUndo !== '') {
          Text('撤销本次写入')
            .fontSize(FS.caption)
            .fontColor(T.ink3(this.dark))
            .onClick((): void => { this.undoAi(); })
        }
        Text('收起')
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
          .onClick((): void => { this.showAi = false; })
      }
      .width('100%')

      Scroll() {
        Row({ space: 6 }) {
          ForEach(AI_TASKS, (option: TaskOption) => {
            Text(option.label)
              .fontSize(FS.caption)
              .fontWeight(this.aiTask === option.key ? 650 : 500)
              .fontColor(this.aiTask === option.key ? T.onAction(this.dark) : T.ink2(this.dark))
              .backgroundColor(this.aiTask === option.key ? T.action(this.dark) : T.pane(this.dark))
              .borderRadius(R.pill)
              .padding({ left: 9, right: 9, top: 4, bottom: 4 })
              .border({ width: 1, color: this.aiTask === option.key ? T.action(this.dark) : T.rule(this.dark) })
              .onClick((): void => { this.pickAiTask(option.key); })
          }, (option: TaskOption): string => option.key)
        }
      }
      .scrollable(ScrollDirection.Horizontal)
      .scrollBar(BarState.Off)
      .width('100%')

      if (this.aiTask === 'beautify') {
        Row({ space: 8 }) {
          Text('整理整篇 Markdown 的结构与格式，不改写措辞、不增删事实。')
            .fontSize(FS.caption)
            .fontColor(T.ink3(this.dark))
            .layoutWeight(1)
          AppButton({
            label: this.aiRunning ? '停止' : '开始整理',
            kind: 'primary',
            onTap: (): void => {
              if (this.aiRunning) {
                this.stopAi();
              } else {
                void this.generate();
              }
            }
          })
        }
        .width('100%')
      } else {
        Row({ space: 7 }) {
          TextInput({ placeholder: this.aiPlaceholder(), text: this.aiInstruction })
            .fontSize(FS.small)
            .fontColor(T.ink(this.dark))
            .placeholderColor(T.ink3(this.dark))
            .backgroundColor(T.pane(this.dark))
            .borderRadius(R.control)
            .border({ width: 1, color: T.rule(this.dark) })
            .height(36)
            .padding({ left: 9, right: 9 })
            .layoutWeight(1)
            .enabled(!this.aiRunning)
            .onChange((value: string): void => { this.aiInstruction = value; })
            .onSubmit((): void => {
              if (!this.aiRunning) void this.generate();
            })
          AppButton({
            label: this.aiRunning ? '停止' : '生成',
            kind: 'primary',
            onTap: (): void => {
              if (this.aiRunning) {
                this.stopAi();
              } else {
                void this.generate();
              }
            }
          })
        }
        .width('100%')
        Scroll() {
          Row({ space: 6 }) {
            ForEach(this.aiPresets(), (preset: string) => {
              Text(preset)
                .fontSize(10)
                .fontColor(T.ink3(this.dark))
                .backgroundColor(T.track(this.dark))
                .borderRadius(R.pill)
                .padding({ left: 7, right: 7, top: 3, bottom: 3 })
                .onClick((): void => { this.aiInstruction = preset; })
            }, (preset: string): string => preset)
          }
        }
        .scrollable(ScrollDirection.Horizontal)
        .scrollBar(BarState.Off)
        .width('100%')
      }

      if (this.aiHistory.length > 0) {
        Text('已生成 ' + (this.aiHistory.length / 2).toString() + ' 轮，可继续输入要求调整（写入位置保持不变）。')
          .fontSize(10)
          .fontColor(T.ink3(this.dark))
          .width('100%')
      }
      if (this.aiStatus !== '') {
        Text(this.aiStatus)
          .fontSize(FS.caption)
          .fontColor(this.aiError !== '' ? T.danger(this.dark) : T.pine(this.dark))
          .width('100%')
      }
    }
    .width('100%')
    .padding({ left: S.md, right: S.md, top: 8, bottom: 8 })
    .backgroundColor(T.claySoft(this.dark))
    .border({ width: { bottom: 1 }, color: T.clay(this.dark) })
  }

  @Builder
  typeSheet(): void {
    SheetOverlay({
      title: '页面类型',
      onClose: (): void => { this.showTypeSheet = false; }
    }) {
      Column({ space: 2 }) {
        ForEach(TYPE_OPTIONS, (option: TypeOption) => {
          Row({ space: 10 }) {
            Text(option.label)
              .fontSize(FS.body)
              .fontWeight(this.pageType === option.key ? 650 : 550)
              .fontColor(T.ink(this.dark))
              .layoutWeight(1)
            if (this.pageType === option.key) {
              Text('当前')
                .fontSize(FS.caption)
                .fontColor(T.clayDeep(this.dark))
            }
          }
          .width('100%')
          .padding({ left: 8, right: 8, top: 11, bottom: 11 })
          .borderRadius(R.control)
          .backgroundColor(this.pageType === option.key ? T.track(this.dark) : 'rgba(0,0,0,0)')
          .onClick((): void => {
            this.pageType = option.key;
            this.showTypeSheet = false;
            this.markChanged();
          })
        }, (option: TypeOption): string => option.key)
        Column().height(8)
      }
      .width('100%')
    }
  }

  private markChanged(): void {
    this.dirty = this.detail !== null && (
      this.title !== this.savedTitle ||
      this.content !== this.savedContent ||
      this.pageType !== this.savedType ||
      JSON.stringify(this.tags) !== this.savedTagsJson
    );
    AppStorage.setOrCreate('editorDirty', this.dirty);
    if (this.saveTimer >= 0) clearTimeout(this.saveTimer);
    if (this.dirty) {
      this.saveTimer = setTimeout((): void => {
        this.saveTimer = -1;
        void this.save(false);
      }, 2000);
    }
  }

  private async save(manual: boolean): Promise<void> {
    if (this.detail === null || this.saving || !this.dirty) {
      if (manual && !this.dirty) UI.toast('没有需要保存的修改');
      return;
    }
    if (this.title.trim() === '') {
      UI.toast('标题不能为空');
      return;
    }
    this.saving = true;
    try {
      const result = await Repo.savePage(this.pageId, this.title, this.content,
        this.tags, this.pageType, this.savedContent);
      this.title = result.meta.title;
      if (result.content !== undefined && result.content !== this.content) {
        this.content = result.content;
      }
      this.savedTitle = result.meta.title;
      this.savedContent = this.content;
      this.savedType = this.pageType;
      this.savedTagsJson = JSON.stringify(this.tags);
      this.dirty = false;
      AppStorage.setOrCreate('editorDirty', false);
      if (result.mergeApplied === true) {
        this.aiStatus = '检测到其他端的修改，已自动合并到正文，请检查。';
        UI.toast('已自动合并其他端的修改');
      } else if (manual) {
        UI.toast('已保存');
      }
    } catch (e) {
      if (manual) UI.toast(e instanceof Error ? e.message : '保存失败');
      else this.aiStatus = '自动保存失败：' + (e instanceof Error ? e.message : '请稍后重试');
    } finally {
      this.saving = false;
    }
  }

  private insertMarkdown(prefix: string, suffix: string, placeholder: string): void {
    const start = Math.max(0, Math.min(this.selectionStart, this.content.length));
    const end = Math.max(start, Math.min(this.selectionEnd, this.content.length));
    const selected = this.content.substring(start, end);
    const inner = selected !== '' ? selected : placeholder;
    const inserted = prefix + inner + suffix;
    const before = this.content.substring(0, start);
    const after = this.content.substring(end);
    this.content = before + inserted + after;
    const caret = start + prefix.length + inner.length;
    this.markChanged();
    setTimeout((): void => {
      this.controller.caretPosition(caret);
    }, 0);
  }

  private async startVoice(): Promise<void> {
    if (this.recording || this.transcribing) return;
    if (Session.instance.isLocal()) {
      UI.toast('语音转写需要绑定中枢后使用');
      return;
    }
    try {
      const context = getContext(this) as common.UIAbilityContext;
      await VoiceRecorder.start(context);
      this.recording = true;
      this.recordSeconds = 0;
      this.stopRecordTimer();
      this.recordTimer = setInterval((): void => {
        this.recordSeconds += 1;
        if (this.recordSeconds >= 120) {
          void this.stopVoice();
        }
      }, 1000);
      UI.toast('开始录音，再点一次停止');
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '无法开始录音');
    }
  }

  private async stopVoice(): Promise<void> {
    if (!this.recording) return;
    this.recording = false;
    this.stopRecordTimer();
    try {
      const wav = await VoiceRecorder.stop();
      if (wav.byteLength === 0) {
        UI.toast('没有录到声音，请重试');
        return;
      }
      this.transcribing = true;
      const result = await Repo.session.hub.transcribeVoice(wav);
      const text = result.text === undefined ? '' : result.text.trim();
      if (text === '') throw new Error('没有识别到内容');
      this.insertVoiceText(text);
      const label = result.engineLabel === undefined || result.engineLabel === '' ? '' : '（' + result.engineLabel + '）';
      UI.toast('已写入语音' + label);
      if (result.warning !== undefined && result.warning !== '') {
        UI.toast(result.warning);
      }
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '语音识别失败');
    } finally {
      this.transcribing = false;
    }
  }

  private stopRecordTimer(): void {
    if (this.recordTimer >= 0) {
      clearInterval(this.recordTimer);
      this.recordTimer = -1;
    }
  }

  private insertVoiceText(text: string): void {
    const start = Math.max(0, Math.min(this.selectionStart, this.content.length));
    const end = Math.max(start, Math.min(this.selectionEnd, this.content.length));
    const before = this.content.substring(0, start);
    const after = this.content.substring(end);
    const needsSpace = before !== '' && !before.endsWith('\n') && !before.endsWith(' ');
    const prefix = needsSpace ? ' ' : '';
    this.content = before + prefix + text + after;
    const caret = start + prefix.length + text.length;
    this.markChanged();
    setTimeout((): void => {
      this.controller.caretPosition(caret);
    }, 0);
  }

  private formatDuration(seconds: number): string {
    const minute = Math.floor(seconds / 60);
    const rest = seconds % 60;
    return (minute < 10 ? '0' + minute.toString() : minute.toString()) + ':' +
      (rest < 10 ? '0' + rest.toString() : rest.toString());
  }

  private commitTag(): void {
    const tag = this.tagInput.trim().replace(/^#/, '');
    if (tag === '') {
      this.addingTag = false;
      return;
    }
    if (this.tags.indexOf(tag) < 0) {
      this.tags = this.tags.concat([tag]);
      this.markChanged();
    }
    this.tagInput = '';
    this.addingTag = false;
  }

  private removeTag(tag: string): void {
    this.tags = this.tags.filter((item: string): boolean => item !== tag);
    this.markChanged();
  }

  private openAi(): void {
    if (Session.instance.isLocal()) {
      UI.toast('就地 AI 需要绑定中枢后使用');
      return;
    }
    this.showAi = true;
    this.aiError = '';
    this.aiStatus = '';
    if (this.selectionStart !== this.selectionEnd) {
      this.aiTask = 'rewrite';
    } else if (this.aiTask === 'rewrite') {
      this.aiTask = 'insert';
    }
  }

  private pickAiTask(task: string): void {
    if (this.aiRunning) return;
    this.aiTask = task;
    this.aiError = '';
    this.aiStatus = '';
  }

  private aiPlaceholder(): string {
    if (this.aiTask === 'rewrite') return '选中文字后写要求，例如：改写得更有条理';
    if (this.aiTask === 'continue') return '接着当前内容写什么？例如：补下一步计划';
    return '让 AI 在这里写什么？';
  }

  private aiPresets(): string[] {
    if (this.aiTask === 'rewrite') return REWRITE_PRESETS;
    if (this.aiTask === 'continue') return CONTINUE_PRESETS;
    if (this.aiTask === 'insert') return INSERT_PRESETS;
    return [];
  }

  private async generate(): Promise<void> {
    if (this.aiRunning) return;
    const task = this.aiTask;
    if (task === 'beautify') {
      await this.beautify();
      return;
    }
    const instruction = this.aiInstruction.trim();
    if (instruction === '') {
      this.aiError = '先写一句写作要求。';
      this.aiStatus = this.aiError;
      return;
    }
    let start = this.selectionStart;
    let end = this.selectionEnd;
    if (task === 'rewrite') {
      if (start === end) {
        this.aiError = '先在正文里选中要改写的文字。';
        this.aiStatus = this.aiError;
        return;
      }
    } else if (task === 'continue') {
      start = Math.max(start, end);
      end = start;
    } else {
      start = Math.max(start, end);
      end = start;
    }
    start = Math.max(0, Math.min(start, this.content.length));
    end = Math.max(start, Math.min(end, this.content.length));
    this.aiAnchorStart = start;
    this.aiAnchorEnd = end;
    this.aiBaseBefore = this.content.substring(Math.max(0, start - 6000), start);
    this.aiBaseAfter = this.content.substring(end, Math.min(this.content.length, end + 3000));
    this.aiUndo = this.content;
    this.aiAccum = '';
    this.aiPendingInstruction = instruction;
    this.aiRunning = true;
    this.aiError = '';
    this.aiStatus = '正在生成…';
    const body: AiBody = {
      task: task,
      instruction: instruction,
      title: this.title,
      before: this.aiBaseBefore,
      after: this.aiBaseAfter
    };
    if (task === 'rewrite') body.selection = this.content.substring(start, end);
    if (this.aiHistory.length > 0) body.history = this.aiHistory.slice(Math.max(0, this.aiHistory.length - 8));
    const handlers: SseHandlers = {
      onEvent: (event: string, data: string): void => {
        try {
          const payload = JSON.parse(data) as AiEventPayload;
          if (event === 'delta' && payload.text !== undefined) {
            this.aiAccum += payload.text;
            this.applyAiText();
          } else if (event === 'reset' && payload.text !== undefined) {
            this.aiAccum = payload.text;
            this.applyAiText();
          } else if (event === 'done') {
            if (payload.text !== undefined) this.aiAccum = payload.text;
            this.applyAiText();
            this.finishAi(true, payload.truncated === true);
          } else if (event === 'error') {
            if (payload.text !== undefined) this.aiAccum = payload.text;
            this.applyAiText();
            this.aiError = payload.error === undefined ? '生成失败' : payload.error;
            this.finishAi(false, false);
          }
        } catch (e) {
          // 忽略不完整事件
        }
      },
      onDone: (): void => {
        if (this.aiRunning) this.finishAi(true, false);
      },
      onError: (message: string): void => {
        this.aiError = message;
        this.finishAi(false, false);
      }
    };
    this.aiStream = Repo.session.hub.stream('/api/editor/ai/stream', body, handlers);
    if (this.aiStream === null) {
      this.aiError = '无法连接中枢';
      this.finishAi(false, false);
    }
  }

  private applyAiText(): void {
    this.content = this.aiBaseBefore + this.aiAccum + this.aiBaseAfter;
    this.markChanged();
  }

  private finishAi(success: boolean, truncated: boolean): void {
    if (!this.aiRunning && this.aiStream === null) return;
    this.aiRunning = false;
    this.closeAiStream();
    if (this.aiAccum.trim() !== '') {
      this.aiHistory = this.aiHistory.concat([
        { role: 'user', content: this.aiPendingInstruction },
        { role: 'assistant', content: this.aiAccum }
      ]);
      if (this.aiHistory.length > 8) {
        this.aiHistory = this.aiHistory.slice(this.aiHistory.length - 8);
      }
      this.aiAnchorEnd = this.aiAnchorStart + this.aiAccum.length;
    }
    if (!success) {
      this.aiStatus = this.aiError === '' ? '生成失败' : this.aiError;
    } else if (truncated) {
      this.aiStatus = '输出达到上限，已保留写出的部分。';
    } else {
      this.aiStatus = '已写入正文，可继续提要求或撤销。';
    }
    this.aiInstruction = '';
  }

  private stopAi(): void {
    if (!this.aiRunning) return;
    this.closeAiStream();
    this.aiRunning = false;
    if (this.aiAccum.trim() !== '') {
      this.aiHistory = this.aiHistory.concat([
        { role: 'user', content: this.aiPendingInstruction },
        { role: 'assistant', content: this.aiAccum }
      ]);
    }
    this.aiStatus = this.aiAccum === '' ? '已停止，未写入内容。' : '已停止，保留已写入内容。';
  }

  private closeAiStream(): void {
    if (this.aiStream !== null) {
      this.aiStream.destroy();
      this.aiStream = null;
    }
  }

  private undoAi(): void {
    if (this.aiUndo === '') return;
    this.content = this.aiUndo;
    this.aiUndo = '';
    this.aiHistory = [];
    this.aiStatus = '已撤销最近一次 AI 写入。';
    this.markChanged();
  }

  private async beautify(): Promise<void> {
    if (this.content.trim() === '') {
      this.aiError = '正文还是空的，先写一点内容。';
      this.aiStatus = this.aiError;
      return;
    }
    this.aiUndo = this.content;
    this.aiRunning = true;
    this.aiError = '';
    this.aiStatus = '正在整理全文，可能需要一会儿…';
    const body: AiBody = { task: 'beautify', title: this.title, document: this.content };
    try {
      const text = await Repo.session.hub.jsonWithTimeout(http.RequestMethod.POST,
        '/api/editor/ai', body, 190000);
      const result = JSON.parse(text) as AiResult;
      if (result.text === undefined || result.text.trim() === '') {
        throw new Error(result.error === undefined ? '模型没有返回可用内容' : result.error);
      }
      this.content = result.text;
      this.aiHistory = this.aiHistory.concat([
        { role: 'user', content: '全文格式美化' },
        { role: 'assistant', content: result.text }
      ]);
      this.markChanged();
      this.aiStatus = '已整理全文，可撤销。';
    } catch (e) {
      this.aiError = e instanceof Error ? e.message : '整理失败';
      this.aiStatus = this.aiError;
    } finally {
      this.aiRunning = false;
    }
  }

  private typeLabel(type: string): string {
    if (type === 'concept') return '概念';
    if (type === 'entity') return '实体';
    if (type === 'person') return '人物';
    if (type === 'customer') return '客户';
    if (type === 'org') return '组织';
    if (type === 'project') return '项目';
    if (type === 'query') return '查询';
    return '笔记';
  }

  private countWords(text: string): number {
    const cjk = text.match(/[\u3400-\u9fff]/g);
    const cjkCount = cjk === null ? 0 : cjk.length;
    const latin = text.replace(/[\u3400-\u9fff]/g, ' ').split(/\s+/)
      .filter((v: string): boolean => v !== '').length;
    return cjkCount + latin;
  }
}
