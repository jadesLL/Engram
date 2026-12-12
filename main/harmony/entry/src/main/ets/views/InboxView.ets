import { picker, fileIo as fs } from '@kit.CoreFileKit';
import { AppIcon } from '../components/AppIcon';
import { AppButton, EmptyState, LoadingRow, UI } from '../components/Ui';
import { SheetOverlay } from '../components/SheetOverlay';
import { MarkdownView } from '../components/MarkdownView';
import { Nav } from '../app/Nav';
import { Repo } from '../data/Repo';
import { SharedPayload } from '../data/AppLinks';
import {
  InboxAgentTaskResult, InboxConvertResult, InboxCounts, InboxDerived, InboxItem
} from '../data/Models';
import { FS, R, S, T } from '../theme/Tokens';

interface FilterOption {
  key: string;
  label: string;
  count: number;
}

const EMPTY_COUNTS: InboxCounts = {
  all: 0, pending: 0, converted: 0, adopted: 0, converting: 0, failed: 0
};

@Component
export struct InboxView {
  @StorageProp('dark') dark: boolean = false;
  @StorageProp('authMode') mode: string = 'local';
  @State items: InboxItem[] = [];
  @State counts: InboxCounts = EMPTY_COUNTS;
  @State filter: string = 'all';
  @State loading: boolean = true;
  @State error: string = '';
  @State capture: string = '';
  @State sending: boolean = false;
  @State busyPath: string = '';
  @State uploading: boolean = false;
  @State selected: InboxItem | null = null;
  @State showMenu: boolean = false;
  @State deleteArmed: boolean = false;
  @State showDerived: boolean = false;
  @State derivedLoading: boolean = false;
  @State derivedTitle: string = '';
  @State derivedMarkdown: string = '';
  @State derivedPath: string = '';
  @State showUrlSheet: boolean = false;
  @State urlInput: string = '';
  @State urlLoading: boolean = false;
  @State convertingAll: boolean = false;
  @State batchMode: boolean = false;
  @State selectedPaths: string[] = [];
  @State batchBusy: boolean = false;
  @State batchDeleteArmed: boolean = false;
  @StorageProp('pendingShare') @Watch('onPendingShare') pendingShare: string = '';
  private timer: number = -1;

  aboutToAppear(): void {
    void this.load();
    this.consumeShare(this.pendingShare);
  }

  onPendingShare(): void {
    this.consumeShare(this.pendingShare);
  }

  /** 系统分享：有链接就先开「收链接」确认，纯文本直接落成一条收集箱稿件。 */
  private consumeShare(raw: string): void {
    if (raw === '') return;
    AppStorage.setOrCreate('pendingShare', '');
    try {
      const payload = JSON.parse(raw) as SharedPayload;
      if (payload.url !== '') {
        this.urlInput = payload.url;
        this.showUrlSheet = true;
        return;
      }
      if (payload.text !== '') void this.saveSharedText(payload);
    } catch (e) {
      UI.toast('分享内容解析失败');
    }
  }

  private async saveSharedText(payload: SharedPayload): Promise<void> {
    const title = payload.title !== '' ? payload.title : '分享文本';
    const stamp = new Date();
    const name = title.replace(/[\\/:*?"<>|]/g, '-').substring(0, 40) + '-' +
      stamp.getFullYear().toString() + ('0' + (stamp.getMonth() + 1).toString()).slice(-2) +
      ('0' + stamp.getDate().toString()).slice(-2) + '.md';
    try {
      await Repo.saveInboxText(name, payload.text);
      UI.toast('已从分享收进收集箱');
      Nav.tab('inbox');
      await this.load();
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '分享内容保存失败');
    }
  }

  aboutToDisappear(): void {
    this.stopPoll();
  }

  async load(): Promise<void> {
    this.loading = true;
    this.error = '';
    try {
      const payload = await Repo.inboxList();
      this.items = payload.items;
      this.counts = payload.counts;
      if (this.selected !== null) {
        const selectedPath = this.selected.path;
        const found = payload.items.find((item: InboxItem): boolean => item.path === selectedPath);
        if (found !== undefined) this.selected = found;
      }
      if (this.counts.converting > 0 && this.mode !== 'local') this.startPoll();
      else this.stopPoll();
    } catch (e) {
      this.error = e instanceof Error ? e.message : '收集箱加载失败';
    } finally {
      this.loading = false;
    }
  }

  private startPoll(): void {
    if (this.timer >= 0) return;
    this.timer = setInterval((): void => {
      void this.poll();
    }, 2000);
  }

  private stopPoll(): void {
    if (this.timer >= 0) {
      clearInterval(this.timer);
      this.timer = -1;
    }
  }

  private async poll(): Promise<void> {
    try {
      const payload = await Repo.inboxList();
      this.items = payload.items;
      this.counts = payload.counts;
      if (this.selected !== null) {
        const selectedPath = this.selected.path;
        const found = payload.items.find((item: InboxItem): boolean => item.path === selectedPath);
        if (found !== undefined) this.selected = found;
      }
      if (this.selected !== null) {
        const selectedPath = this.selected.path;
        const found = payload.items.find((item: InboxItem): boolean => item.path === selectedPath);
        if (found !== undefined) this.selected = found;
      }
      if (this.counts.converting === 0) this.stopPoll();
    } catch (e) {
      // 下一轮再试
    }
  }

  build() {
    Stack({ alignContent: Alignment.Bottom }) {
    Column() {
      Scroll() {
        Column({ space: 14 }) {
          Row() {
            Column({ space: 4 }) {
              Text('收集箱')
                .fontSize(25)
                .fontWeight(650)
                .fontColor(T.ink(this.dark))
              Text('先收下来，稍后再整理入库')
                .fontSize(FS.small)
                .fontColor(T.ink2(this.dark))
            }
            .alignItems(HorizontalAlign.Start)
            .layoutWeight(1)
            Row({ space: 8 }) {
              Text(this.batchMode
                ? '已选 ' + this.selectedPaths.length.toString()
                : this.counts.all.toString() + ' 项')
                .fontSize(FS.caption)
                .fontColor(this.batchMode ? T.clayDeep(this.dark) : T.ink3(this.dark))
              if (this.mode !== 'local' && this.items.length > 0) {
                Text(this.batchMode ? '取消' : '选择')
                  .fontSize(FS.caption)
                  .fontWeight(600)
                  .fontColor(T.clayDeep(this.dark))
                  .padding({ left: 7, right: 7, top: 4, bottom: 4 })
                  .onClick((): void => {
                    this.batchMode = !this.batchMode;
                    this.selectedPaths = [];
                    this.batchDeleteArmed = false;
                  })
              }
              if (!this.batchMode) {
                if (this.mode !== 'local' && this.counts.pending > 0) {
                  Text(this.convertingAll ? '转换中…' : '全部转换')
                    .fontSize(FS.caption)
                    .fontWeight(600)
                    .fontColor(T.clayDeep(this.dark))
                    .padding({ left: 7, right: 7, top: 4, bottom: 4 })
                    .borderRadius(R.pill)
                    .backgroundColor(T.claySoft(this.dark))
                    .onClick((): void => { void this.convertAll(); })
                }
                if (this.uploading) {
                  LoadingProgress().width(16).height(16).color(T.clay(this.dark))
                } else {
                  Row({ space: 4 }) {
                    AppIcon({ name: 'upload', iconSize: 15, color: T.clayDeep(this.dark), weight: 1.7 })
                    Text('上传')
                      .fontSize(FS.caption)
                      .fontWeight(600)
                      .fontColor(T.clayDeep(this.dark))
                  }
                  .padding({ left: 7, right: 7, top: 4, bottom: 4 })
                  .borderRadius(R.pill)
                  .backgroundColor(T.claySoft(this.dark))
                  .onClick((): void => { void this.pickFiles(); })
                }
              }
            }
          }
          .width('100%')

          this.captureBar()

          Scroll() {
            Row({ space: 6 }) {
              ForEach(this.filters(), (opt: FilterOption) => {
                Text(opt.label + (opt.count > 0 ? ' ' + opt.count.toString() : ''))
                  .fontSize(FS.small)
                  .fontWeight(this.filter === opt.key ? 650 : 500)
                  .fontColor(this.filter === opt.key ? T.ink(this.dark) : T.ink3(this.dark))
                  .backgroundColor(this.filter === opt.key ? T.pane(this.dark) : T.track(this.dark))
                  .borderRadius(R.pill)
                  .padding({ left: 11, right: 11, top: 5, bottom: 5 })
                  .onClick((): void => { this.filter = opt.key; })
              }, (opt: FilterOption): string => opt.key + opt.count.toString())
            }
          }
          .scrollable(ScrollDirection.Horizontal)
          .scrollBar(BarState.Off)
          .width('100%')

          if (this.loading) {
            LoadingRow({ text: '正在读取收集箱…' })
          } else if (this.error !== '') {
            Text(this.error)
              .fontSize(FS.small)
              .fontColor(T.danger(this.dark))
              .backgroundColor(T.dangerSoft(this.dark))
              .borderRadius(R.control)
              .padding(S.sm)
              .width('100%')
          } else if (this.visibleItems().length === 0) {
            EmptyState({
              icon: 'inbox',
              title: this.filter === 'all' ? '收集箱是空的' : '这个分组还没有内容',
              detail: '在首页「记个想法」，或把文件拖进中枢的收集箱。'
            })
          } else {
            Column() {
              ForEach(this.visibleItems(), (item: InboxItem, index: number) => {
                Column() {
                  Row({ space: 10 }) {
                    if (this.batchMode) {
                      Row() {
                        if (this.selectedPaths.indexOf(item.path) >= 0) {
                          AppIcon({ name: 'check', iconSize: 11, color: T.onAction(this.dark), weight: 2.2 })
                        }
                      }
                      .width(20).height(20)
                      .borderRadius(10)
                      .justifyContent(FlexAlign.Center)
                      .border({
                        width: 1.5,
                        color: this.selectedPaths.indexOf(item.path) >= 0 ? T.action(this.dark) : T.rule2(this.dark)
                      })
                      .backgroundColor(this.selectedPaths.indexOf(item.path) >= 0
                        ? T.action(this.dark) : 'rgba(0,0,0,0)')
                    }
                    AppIcon({
                      name: this.iconOf(item),
                      iconSize: 19,
                      color: T.ink2(this.dark),
                      weight: 1.6
                    })
                    Column({ space: 4 }) {
                      Row({ space: 5 }) {
                        Text(item.name)
                          .fontSize(FS.body)
                          .fontWeight(550)
                          .fontColor(T.ink(this.dark))
                          .maxLines(1)
                          .textOverflow({ overflow: TextOverflow.Ellipsis })
                          .layoutWeight(1)
                        if (item.video !== undefined && item.video !== null && item.video.platform !== '') {
                          Text(this.videoLabel(item.video.platform))
                            .fontSize(10)
                            .fontColor(T.clayDeep(this.dark))
                            .backgroundColor(T.claySoft(this.dark))
                            .borderRadius(R.pill)
                            .padding({ left: 5, right: 5, top: 1, bottom: 1 })
                        }
                      }
                      .width('100%')
                      Row({ space: 6 }) {
                        Text(this.statusLabel(item))
                          .fontSize(FS.caption)
                          .fontColor(this.statusColor(item))
                          .backgroundColor(this.statusSoft(item))
                          .borderRadius(R.pill)
                          .padding({ left: 6, right: 6, top: 1, bottom: 1 })
                        Text(this.metaLine(item))
                          .fontSize(FS.caption)
                          .fontColor(T.ink3(this.dark))
                          .layoutWeight(1)
                          .maxLines(1)
                          .textOverflow({ overflow: TextOverflow.Ellipsis })
                      }
                      .width('100%')
                      if (this.hintLine(item) !== '') {
                        Text(this.hintLine(item))
                          .fontSize(FS.caption)
                          .fontColor(item.error !== undefined && item.error !== '' ? T.danger(this.dark) : T.ink3(this.dark))
                          .maxLines(2)
                          .textOverflow({ overflow: TextOverflow.Ellipsis })
                          .width('100%')
                      }
                    }
                    .layoutWeight(1)
                    .alignItems(HorizontalAlign.Start)
                    if (!this.batchMode) {
                      if (this.busyPath === item.path) {
                        LoadingProgress().width(16).height(16).color(T.clay(this.dark))
                      } else if (this.primaryLabel(item) !== '') {
                        Text(this.primaryLabel(item))
                          .fontSize(FS.caption)
                          .fontWeight(650)
                          .fontColor(this.primaryColor(item))
                          .backgroundColor(this.primarySoft(item))
                          .borderRadius(R.pill)
                          .padding({ left: 10, right: 10, top: 7, bottom: 7 })
                          .onClick((): void => { void this.doPrimary(item); })
                      }
                      Row() {
                        AppIcon({ name: 'more', iconSize: 16, color: T.ink3(this.dark) })
                      }
                      .width(26).height(30)
                      .justifyContent(FlexAlign.Center)
                      .onClick((): void => { this.openMenu(item); })
                    }
                  }
                  .width('100%')
                  .padding({ left: 12, right: 8, top: 10, bottom: 10 })
                  .onClick((): void => {
                    if (this.batchMode) {
                      this.toggleBatchItem(item.path);
                    } else {
                      this.openMenu(item);
                    }
                  })
                  .gesture(
                    PanGesture({ direction: PanDirection.Horizontal, distance: 12 })
                      .onActionEnd((event: GestureEvent): void => {
                        if (this.batchMode) return;
                        // 左滑打开整理菜单，右滑直接执行主操作（转换 / 入库）。
                        if (event.offsetX < -60) {
                          this.openMenu(item);
                        } else if (event.offsetX > 60 && this.primaryLabel(item) !== '') {
                          void this.doPrimary(item);
                        }
                      })
                  )
                  if (index < this.visibleItems().length - 1) {
                    Divider().color(T.rule(this.dark)).strokeWidth(1).margin({ left: 40 })
                  }
                }
              }, (item: InboxItem): string =>
              item.path + ':' + this.statusOf(item) + ':' + (item.error === undefined ? '' : item.error))
            }
            .backgroundColor(T.pane(this.dark))
            .borderRadius(R.card)
            .border({ width: 1, color: T.rule(this.dark) })
            .width('100%')
          }
          Column().height(8)
        }
        .width('100%')
        .padding({ left: S.lg, right: S.lg, top: S.sm })
      }
      .layoutWeight(1)
      .width('100%')
      .align(Alignment.Top)
      .scrollBar(BarState.Off)
    }
    .width('100%')
    .height('100%')

    if (this.showMenu && this.selected !== null) {
      this.menuSheet(this.selected)
    }
    if (this.showDerived) {
      this.derivedSheet()
    }
    if (this.showUrlSheet) {
      this.urlSheet()
    }
    if (this.batchMode) {
      this.batchBar()
    }
    }
    .width('100%')
    .height('100%')
  }

  @Builder
  batchBar(): void {
    Column({ space: 6 }) {
      if (this.batchDeleteArmed) {
        Text('再点一次「确认删除」，选中的 ' + this.selectedPaths.length.toString() + ' 项会移入回收站')
          .fontSize(FS.caption)
          .fontColor(T.danger(this.dark))
          .width('100%')
      }
      Row({ space: 8 }) {
        Text('全选')
          .fontSize(FS.caption)
          .fontWeight(600)
          .fontColor(T.ink2(this.dark))
          .onClick((): void => { this.selectAllVisible(); })
        Text('转换')
          .fontSize(FS.caption)
          .fontWeight(600)
          .fontColor(this.selectedPaths.length === 0 || this.batchBusy ? T.ink3(this.dark) : T.clayDeep(this.dark))
          .onClick((): void => { void this.batchConvert(); })
        Text('入库')
          .fontSize(FS.caption)
          .fontWeight(600)
          .fontColor(this.selectedPaths.length === 0 || this.batchBusy ? T.ink3(this.dark) : T.clayDeep(this.dark))
          .onClick((): void => { void this.batchAdopt(); })
        Text(this.batchDeleteArmed ? '确认删除' : '删除')
          .fontSize(FS.caption)
          .fontWeight(600)
          .fontColor(this.selectedPaths.length === 0 || this.batchBusy ? T.ink3(this.dark) : T.danger(this.dark))
          .onClick((): void => { void this.batchDelete(); })
        Blank()
        if (this.batchBusy) {
          LoadingProgress().width(14).height(14).color(T.clay(this.dark))
        }
        Text('退出选择')
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
          .onClick((): void => {
            if (this.batchBusy) return;
            this.batchMode = false;
            this.selectedPaths = [];
            this.batchDeleteArmed = false;
          })
      }
      .width('100%')
    }
    .width('100%')
    .padding({ left: S.lg, right: S.lg, top: 9, bottom: 9 })
    .backgroundColor(T.pane(this.dark))
    .border({ width: { top: 1 }, color: T.rule(this.dark) })
  }

  @Builder
  captureBar(): void {
    Row({ space: 8 }) {
      Text('>').fontSize(15).fontWeight(700).fontColor(T.clay(this.dark)).fontFamily('monospace')
      TextInput({ placeholder: '记下一条…', text: this.capture })
        .fontSize(FS.body)
        .fontColor(T.ink(this.dark))
        .placeholderColor(T.ink3(this.dark))
        .caretColor(T.clay(this.dark))
        .backgroundColor('rgba(0,0,0,0)')
        .padding(0)
        .layoutWeight(1)
        .height(38)
        .enterKeyType(EnterKeyType.Send)
        .onChange((value: string): void => { this.capture = value; })
        .onSubmit((): void => { void this.saveCapture(); })
      if (this.mode !== 'local') {
        Row() {
          AppIcon({ name: 'link', iconSize: 17, color: T.ink3(this.dark) })
        }
        .width(30).height(30)
        .justifyContent(FlexAlign.Center)
        .onClick((): void => {
          this.urlInput = '';
          this.showUrlSheet = true;
        })
      }
      if (this.sending) {
        LoadingProgress().width(18).height(18).color(T.clay(this.dark))
      } else {
        AppIcon({ name: 'send', iconSize: 18, color: T.clayDeep(this.dark) })
          .onClick((): void => { void this.saveCapture(); })
      }
    }
    .padding({ left: 12, right: 12 })
    .backgroundColor(T.composer(this.dark))
    .borderRadius(R.card)
    .border({ width: 1, color: T.rule(this.dark) })
    .width('100%')
  }

  @Builder
  menuSheet(item: InboxItem): void {
    SheetOverlay({
      title: item.name,
      onClose: (): void => {
        this.showMenu = false;
        this.deleteArmed = false;
      }
    }) {
      Column({ space: 4 }) {
        Row({ space: 6 }) {
          Text(this.statusLabel(item))
            .fontSize(FS.caption)
            .fontColor(this.statusColor(item))
            .backgroundColor(this.statusSoft(item))
            .borderRadius(R.pill)
            .padding({ left: 6, right: 6, top: 1, bottom: 1 })
          Text(this.formatSize(item.size) + ' · ' + this.relative(item.updated_at))
            .fontSize(FS.caption)
            .fontColor(T.ink3(this.dark))
            .layoutWeight(1)
        }
        .width('100%')
        .padding({ bottom: 4 })
        if (item.video !== undefined && item.video !== null && item.video.title !== '') {
          Text(item.video.title)
            .fontSize(FS.small)
            .fontColor(T.ink2(this.dark))
            .width('100%')
        }
        if (item.hint !== undefined && item.hint !== '') {
          Text(item.hint)
            .fontSize(FS.caption)
            .fontColor(T.ink3(this.dark))
            .lineHeight(18)
            .width('100%')
        }
        if (item.error !== undefined && item.error !== '') {
          Text(item.error)
            .fontSize(FS.caption)
            .fontColor(T.danger(this.dark))
            .lineHeight(18)
            .width('100%')
        }

        if (this.mode !== 'local' && item.capability === 'video') {
          this.menuAction('sparkles', this.statusOf(item) === 'failed' ? '重新提炼视频' : '提炼视频',
            '使用中枢的视频理解配置生成文稿', false, (): void => { void this.convert(item); });
        } else if (this.mode !== 'local' && this.canConvert(item)) {
          this.menuAction('sparkles', this.statusOf(item) === 'converted' || this.statusOf(item) === 'failed' ? '重新转换' : '转换整理',
            '用内置 Agent 提炼成知识库文稿', false, (): void => { void this.convert(item); });
        }
        if (this.mode !== 'local' && this.canAgent(item)) {
          this.menuAction('agent', '让 Agent 处理',
            item.capability === 'agent-only' ? '图片没有固定转换管线，交给 Agent 理解' : '打开一个会话让 Agent 处理原件', false,
            (): void => { void this.agentTask(item); });
        }
        if (this.hasDerived(item)) {
          this.menuAction('note', '查看整理产物', '预览 Markdown 文稿', false,
            (): void => { void this.openDerived(item); });
        }
        if (this.mode !== 'local' && this.statusOf(item) === 'converted') {
          this.menuAction('download', '存入知识库', '复制到原始资料/文档，原件仍留在收集箱', false,
            (): void => { void this.adopt(item); });
        }
        if (this.hasSession(item)) {
          this.menuAction('eye', '查看转换过程', '打开对应的 Agent 会话', false,
            (): void => this.openAgent(this.sessionIdOf(item)));
        }
        if (this.canPreview(item)) {
          this.menuAction('external', '打开原件', '在本机预览原始文件', false,
            (): void => this.openOriginal(item));
        }
        if (this.mode !== 'local') {
        this.menuAction('trash', this.deleteArmed ? '再点一次确认删除' : '删除原件',
          '移入回收站，可在中枢回收站恢复', true,
          (): void => {
            if (this.deleteArmed) {
              void this.remove(item);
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
  menuAction(icon: string, label: string, detail: string, danger: boolean, action: () => void): void {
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
  derivedSheet(): void {
    SheetOverlay({
      title: this.derivedTitle === '' ? '整理产物' : this.derivedTitle,
      onClose: (): void => { this.showDerived = false; }
    }) {
      Column({ space: 10 }) {
        if (this.derivedLoading) {
          LoadingRow({ text: '正在读取产物…' })
        } else {
          MarkdownView({ content: this.derivedMarkdown })
            .width('100%')
        }
        Column().height(8)
      }
      .width('100%')
    }
  }

  @Builder
  urlSheet(): void {
    SheetOverlay({
      title: '收链接',
      onClose: (): void => {
        if (!this.urlLoading) this.showUrlSheet = false;
      }
    }) {
      Column({ space: 10 }) {
        Text('粘贴网页地址，或 B 站 / 抖音视频链接。视频会先存成链接稿，之后再点「提炼视频」。')
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
          .lineHeight(18)
          .width('100%')
        TextInput({ placeholder: 'https://…', text: this.urlInput })
          .fontSize(FS.body)
          .fontColor(T.ink(this.dark))
          .placeholderColor(T.ink3(this.dark))
          .backgroundColor(T.composer(this.dark))
          .borderRadius(R.control)
          .border({ width: 1, color: T.rule(this.dark) })
          .height(42)
          .padding({ left: 10, right: 10 })
          .enabled(!this.urlLoading)
          .onChange((value: string): void => { this.urlInput = value; })
          .onSubmit((): void => { void this.fetchUrl(); })
        Row({ space: 8 }) {
          AppButton({
            label: '取消',
            kind: 'secondary',
            onTap: (): void => { this.showUrlSheet = false; }
          })
          AppButton({
            label: this.urlLoading ? '抓取中…' : '收下',
            kind: 'primary',
            disabled: this.urlLoading || this.urlInput.trim() === '',
            onTap: (): void => { void this.fetchUrl(); }
          })
        }
        .width('100%')
        .justifyContent(FlexAlign.End)
        Column().height(8)
      }
      .width('100%')
    }
  }

  private toggleBatchItem(path: string): void {
    const index = this.selectedPaths.indexOf(path);
    if (index >= 0) {
      this.selectedPaths = this.selectedPaths.filter((item: string): boolean => item !== path);
    } else {
      this.selectedPaths = this.selectedPaths.concat([path]);
    }
    this.batchDeleteArmed = false;
  }

  private selectAllVisible(): void {
    const paths: string[] = [];
    for (const item of this.visibleItems()) paths.push(item.path);
    this.selectedPaths = paths;
    this.batchDeleteArmed = false;
  }

  private async batchConvert(): Promise<void> {
    if (this.batchBusy || this.selectedPaths.length === 0) return;
    this.batchBusy = true;
    try {
      const result = await Repo.hub().inboxConvert(this.selectedPaths.slice(0), false);
      const count = Array.isArray(result.queued) ? result.queued.length : 0;
      UI.toast(count > 0 ? '已开始转换 ' + count.toString() + ' 项' : '没有可转换的条目');
      this.selectedPaths = [];
      await this.load();
      this.startPoll();
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '批量转换失败');
    } finally {
      this.batchBusy = false;
    }
  }

  private async batchAdopt(): Promise<void> {
    if (this.batchBusy || this.selectedPaths.length === 0) return;
    this.batchBusy = true;
    let done = 0;
    try {
      for (const item of this.items) {
        if (this.selectedPaths.indexOf(item.path) < 0) continue;
        if (this.statusOf(item) !== 'converted') continue;
        try {
          await Repo.hub().inboxAdopt(item.path);
          done += 1;
        } catch (e) {
          // 单项失败继续处理其余条目
        }
      }
      this.selectedPaths = [];
      await this.load();
      UI.toast(done > 0 ? '已入库 ' + done.toString() + ' 项' : '选中的条目里没有已转换的内容');
    } finally {
      this.batchBusy = false;
    }
  }

  private async batchDelete(): Promise<void> {
    if (this.batchBusy || this.selectedPaths.length === 0) return;
    if (!this.batchDeleteArmed) {
      this.batchDeleteArmed = true;
      return;
    }
    this.batchBusy = true;
    let done = 0;
    try {
      for (const path of this.selectedPaths) {
        try {
          await Repo.hub().inboxDelete(path);
          done += 1;
        } catch (e) {
          // 单项失败继续
        }
      }
      this.selectedPaths = [];
      this.batchDeleteArmed = false;
      this.batchMode = false;
      await this.load();
      UI.toast('已删除 ' + done.toString() + ' 项');
    } finally {
      this.batchBusy = false;
    }
  }

  private async fetchUrl(): Promise<void> {
    const url = this.urlInput.trim();
    if (url === '' || this.urlLoading) return;
    this.urlLoading = true;
    try {
      const payload = await Repo.hub().fetchInboxUrl(url);
      this.showUrlSheet = false;
      this.urlInput = '';
      UI.toast(payload.videoLink === undefined ? '已收进收集箱' : '已收下视频链接');
      await this.load();
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '抓取失败');
    } finally {
      this.urlLoading = false;
    }
  }

  private async convertAll(): Promise<void> {
    if (this.convertingAll || this.mode === 'local') return;
    this.convertingAll = true;
    try {
      const result = await Repo.hub().inboxConvert([], true);
      const queued = Array.isArray(result.queued) ? result.queued.length : 0;
      UI.toast(queued > 0 ? '已开始转换 ' + queued.toString() + ' 项' : '没有可转换的条目');
      await this.load();
      this.startPoll();
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '批量转换失败');
    } finally {
      this.convertingAll = false;
    }
  }

  private async pickFiles(): Promise<void> {
    if (this.uploading || this.busyPath !== '') return;
    try {
      const documentPicker = new picker.DocumentViewPicker(getContext(this));
      const uris = await documentPicker.select({ maxSelectNumber: 5 });
      if (uris.length === 0) return;
      this.uploading = true;
      for (const uri of uris) {
        const file = fs.openSync(uri, fs.OpenMode.READ_ONLY);
        try {
          const stat = fs.statSync(file.fd);
          const buffer = new ArrayBuffer(stat.size);
          fs.readSync(file.fd, buffer);
          let name = uri.substring(uri.lastIndexOf('/') + 1);
          try {
            name = decodeURIComponent(name);
          } catch (e) {
            // 保留原始文件名
          }
          await Repo.importInboxFile(name, buffer);
        } finally {
          fs.closeSync(file);
        }
      }
      UI.toast('已上传 ' + uris.length.toString() + ' 个文件');
      await this.load();
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '选择文件失败');
    } finally {
      this.uploading = false;
    }
  }

  private async saveCapture(): Promise<void> {
    const text = this.capture.trim();
    if (text === '' || this.sending) return;
    this.sending = true;
    try {
      const d = new Date();
      const name = '想法-' + d.getFullYear().toString() + this.pad(d.getMonth() + 1) +
        this.pad(d.getDate()) + '-' + this.pad(d.getHours()) + this.pad(d.getMinutes());
      await Repo.saveInboxText(name, text);
      this.capture = '';
      UI.toast('已记到收集箱');
      await this.load();
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '保存失败');
    } finally {
      this.sending = false;
    }
  }

  private filters(): FilterOption[] {
    const out: FilterOption[] = [];
    out.push({ key: 'all', label: '全部', count: this.counts.all });
    out.push({ key: 'pending', label: '待整理', count: this.counts.pending });
    if (this.counts.converting > 0) {
      out.push({ key: 'converting', label: '转换中', count: this.counts.converting });
    }
    if (this.counts.failed > 0) {
      out.push({ key: 'failed', label: '失败', count: this.counts.failed });
    }
    out.push({ key: 'converted', label: '已转换', count: this.counts.converted });
    out.push({ key: 'adopted', label: '已入库', count: this.counts.adopted });
    return out;
  }

  private visibleItems(): InboxItem[] {
    if (this.filter === 'all') return this.items;
    return this.items.filter((item: InboxItem): boolean => this.statusOf(item) === this.filter);
  }

  private statusOf(item: InboxItem): string {
    const status = item.status;
    if (status === undefined || status === '') return 'pending';
    return status;
  }

  private statusLabel(item: InboxItem): string {
    const status = this.statusOf(item);
    if (status === 'converted') return '已转换';
    if (status === 'adopted') return '已入库';
    if (status === 'converting') return '转换中';
    if (status === 'failed') return '失败';
    return '待整理';
  }

  private statusColor(item: InboxItem): string {
    const status = this.statusOf(item);
    if (status === 'converted') return T.pine(this.dark);
    if (status === 'failed') return T.danger(this.dark);
    if (status === 'adopted') return T.slate(this.dark);
    if (status === 'converting') return T.clayDeep(this.dark);
    return T.clayDeep(this.dark);
  }

  private statusSoft(item: InboxItem): string {
    const status = this.statusOf(item);
    if (status === 'converted') return T.pineSoft(this.dark);
    if (status === 'failed') return T.dangerSoft(this.dark);
    if (status === 'adopted') return T.slateSoft(this.dark);
    if (status === 'converting') return T.claySoft(this.dark);
    return T.claySoft(this.dark);
  }

  private primaryLabel(item: InboxItem): string {
    if (this.mode === 'local') return '';
    const status = this.statusOf(item);
    if (status === 'converting') {
      return this.hasSession(item) ? '查看过程' : '转换中';
    }
    if (status === 'failed') return item.capability === 'video' ? '重新提炼' : '重新转换';
    if (status === 'adopted') return '查看产物';
    if (status === 'converted') return '入库';
    if (item.capability === 'agent-only') return 'Agent 处理';
    if (item.capability === 'unsupported') return '';
    return item.capability === 'video' ? '提炼视频' : '转换';
  }

  private primaryColor(item: InboxItem): string {
    if (this.statusOf(item) === 'failed') return T.danger(this.dark);
    if (this.statusOf(item) === 'adopted' || this.statusOf(item) === 'converted') return T.pine(this.dark);
    return T.clayDeep(this.dark);
  }

  private primarySoft(item: InboxItem): string {
    if (this.statusOf(item) === 'failed') return T.dangerSoft(this.dark);
    if (this.statusOf(item) === 'adopted' || this.statusOf(item) === 'converted') return T.pineSoft(this.dark);
    return T.claySoft(this.dark);
  }

  private canConvert(item: InboxItem): boolean {
    const cap = item.capability;
    if (cap === undefined || cap === '') return this.statusOf(item) === 'pending';
    return cap === 'office' || cap === 'pdf' || cap === 'text' || cap === 'video';
  }

  private canAgent(item: InboxItem): boolean {
    return item.capability === 'agent-only' || item.capability === 'unsupported';
  }

  private canPreview(item: InboxItem): boolean {
    const ext = item.ext;
    return ext === 'md' || ext === 'markdown' || ext === 'txt' || ext === 'png' || ext === 'jpg' ||
      ext === 'jpeg' || ext === 'gif' || ext === 'webp' || ext === 'svg' || ext === 'pdf';
  }

  private async doPrimary(item: InboxItem): Promise<void> {
    const label = this.primaryLabel(item);
    if (label === '' || this.busyPath !== '') return;
    if (label === '查看过程') {
      if (this.hasSession(item)) this.openAgent(this.sessionIdOf(item));
      return;
    }
    if (label === '查看产物') {
      await this.openDerived(item);
      return;
    }
    if (label === '入库') {
      await this.adopt(item);
      return;
    }
    if (label === 'Agent 处理') {
      await this.agentTask(item);
      return;
    }
    await this.convert(item);
  }

  private async convert(item: InboxItem): Promise<void> {
    if (this.busyPath !== '') return;
    this.busyPath = item.path;
    try {
      const result: InboxConvertResult = await Repo.inboxConvert(item.path);
      if (result.queued.length > 0) {
        UI.toast(item.capability === 'video' ? '已开始提炼视频' : '已开始转换');
      } else if (result.skipped.length > 0) {
        UI.toast(result.skipped[0].reason);
      } else {
        UI.toast('已提交转换');
      }
      await this.load();
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '转换失败');
    } finally {
      this.busyPath = '';
    }
  }

  private async adopt(item: InboxItem): Promise<void> {
    if (this.busyPath !== '') return;
    this.busyPath = item.path;
    try {
      const result = await Repo.inboxAdopt(item.path);
      UI.toast('已存入知识库：' + result.pageTitle);
      this.showMenu = false;
      await this.load();
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '入库失败');
    } finally {
      this.busyPath = '';
    }
  }

  private async agentTask(item: InboxItem): Promise<void> {
    if (this.busyPath !== '') return;
    this.busyPath = item.path;
    try {
      const result: InboxAgentTaskResult = await Repo.inboxAgentTask(item.path);
      this.showMenu = false;
      UI.toast('已交给 Agent');
      this.openAgent(result.sessionId);
      await this.load();
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '交给 Agent 失败');
    } finally {
      this.busyPath = '';
    }
  }

  private async openDerived(item: InboxItem): Promise<void> {
    this.showMenu = false;
    this.derivedTitle = item.name + ' · 整理产物';
    this.derivedMarkdown = '';
    this.derivedPath = this.derivedPathOf(item);
    this.derivedLoading = true;
    this.showDerived = true;
    try {
      const derived: InboxDerived = await Repo.inboxDerived(item.path);
      this.derivedMarkdown = derived.markdown;
      this.derivedPath = derived.derivedPath;
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '读取产物失败');
      this.showDerived = false;
    } finally {
      this.derivedLoading = false;
    }
  }

  private async remove(item: InboxItem): Promise<void> {
    if (this.busyPath !== '') return;
    this.busyPath = item.path;
    try {
      await Repo.inboxDelete(item.path);
      UI.toast('已移入回收站');
      this.showMenu = false;
      this.deleteArmed = false;
      await this.load();
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '删除失败');
    } finally {
      this.busyPath = '';
    }
  }

  private openMenu(item: InboxItem): void {
    this.selected = item;
    this.deleteArmed = false;
    this.showMenu = true;
  }

  private openAgent(sessionId: string): void {
    this.showMenu = false;
    this.showDerived = false;
    AppStorage.setOrCreate('agentOpenSession', sessionId);
    AppStorage.setOrCreate('agentDraft', '');
    Nav.tab('agent');
  }

  private openOriginal(item: InboxItem): void {
    this.showMenu = false;
    if (this.canPreview(item)) {
      Nav.go('reader-file', item.path);
    } else {
      UI.toast(item.name);
    }
  }

  private metaLine(item: InboxItem): string {
    const parts: string[] = [];
    parts.push(this.formatSize(item.size));
    if (item.capability !== undefined && item.capability !== null && item.capability !== '') {
      parts.push(this.capabilityLabel(item.capability));
    }
    parts.push(this.relative(item.updated_at));
    return parts.join(' · ');
  }

  private hintLine(item: InboxItem): string {
    if (item.error !== undefined && item.error !== '') return item.error;
    if (item.hint !== undefined && item.hint !== '') return item.hint;
    return '';
  }

  private capabilityLabel(capability: string): string {
    if (capability === 'office') return 'Office';
    if (capability === 'pdf') return 'PDF';
    if (capability === 'text') return '文本';
    if (capability === 'video') return '视频';
    if (capability === 'agent-only') return 'Agent 处理';
    if (capability === 'unsupported') return '不支持转换';
    return capability;
  }

  private videoLabel(platform: string): string {
    if (platform === 'upload') return '本地视频';
    if (platform === 'bilibili') return 'B 站';
    if (platform === 'douyin') return '抖音';
    return platform;
  }

  private iconOf(item: InboxItem): string {
    const kind = item.kind;
    if (item.capability === 'video') return 'star';
    if (kind === 'image') return 'eye';
    if (kind === 'media') return 'star';
    if (kind === 'office') return 'doc';
    if (kind === 'pdf') return 'file';
    if (kind === 'markdown' || kind === 'text') return 'note';
    return 'file';
  }

  private hasDerived(item: InboxItem): boolean {
    return item.derivedPath !== undefined && item.derivedPath !== null && item.derivedPath !== '';
  }

  private hasSession(item: InboxItem): boolean {
    return item.assistantSessionId !== undefined && item.assistantSessionId !== null &&
      item.assistantSessionId !== '';
  }

  private sessionIdOf(item: InboxItem): string {
    if (item.assistantSessionId === undefined || item.assistantSessionId === null) return '';
    return item.assistantSessionId;
  }

  private derivedPathOf(item: InboxItem): string {
    if (item.derivedPath === undefined || item.derivedPath === null) return '';
    return item.derivedPath;
  }

  private pad(n: number): string {
    return n < 10 ? '0' + n.toString() : n.toString();
  }

  private formatSize(size: number): string {
    if (size < 1024) return size.toString() + ' B';
    if (size < 1024 * 1024) return (size / 1024).toFixed(1) + ' KB';
    return (size / 1024 / 1024).toFixed(1) + ' MB';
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
