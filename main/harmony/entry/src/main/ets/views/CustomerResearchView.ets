import { AppIcon } from '../components/AppIcon';
import { AppButton, EmptyState, LoadingRow, SectionLabel, UI } from '../components/Ui';
import { SegmentedTabs, SheetOverlay, SegmentOption } from '../components/SheetOverlay';
import { MarkdownView } from '../components/MarkdownView';
import { Nav } from '../app/Nav';
import { Repo } from '../data/Repo';
import { ExistingReport, ResearchRules, ResearchTask } from '../data/Models';
import { FS, R, S, T } from '../theme/Tokens';

interface ResearchFilter {
  key: string;
  label: string;
}

const FILTERS: ResearchFilter[] = [
  { key: 'all', label: '全部' },
  { key: 'active', label: '进行中' },
  { key: 'draft', label: '待保存' },
  { key: 'saved', label: '已入库' }
];

const SCOPES: SegmentOption[] = [
  { key: 'knowledge-web', label: '知识库 + 公开资料' },
  { key: 'knowledge-only', label: '仅知识库' }
];

@Component
export struct CustomerResearchView {
  @StorageProp('dark') dark: boolean = false;
  @StorageProp('authMode') mode: string = 'local';
  @State loading: boolean = true;
  @State error: string = '';
  @State tasks: ResearchTask[] = [];
  @State rules: ResearchRules | null = null;
  @State filter: string = 'all';
  @State selected: ResearchTask | null = null;
  @State showStart: boolean = false;
  @State customer: string = '';
  @State scope: string = 'knowledge-web';
  @State starting: boolean = false;
  @State startError: string = '';
  @State existingReports: ExistingReport[] = [];
  @State pickedPath: string = '';
  @State pendingCustomer: string = '';
  @State showExisting: boolean = false;
  @State confirmDelete: boolean = false;
  @State acting: boolean = false;
  @State showRules: boolean = false;
  @State rulesSaving: boolean = false;
  @State rulesError: string = '';
  @State rulesWorkflow: string = '';
  @State rulesTitles: string[] = [];
  @State showEvidence: boolean = false;
  @State evidenceTask: ResearchTask | null = null;
  private timer: number = -1;

  aboutToAppear(): void {
    void this.load();
  }

  aboutToDisappear(): void {
    this.stopPoll();
  }

  async load(): Promise<void> {
    if (this.mode === 'local') {
      this.loading = false;
      return;
    }
    this.loading = true;
    this.error = '';
    try {
      const payload = await Repo.session.hub.researchTasks();
      this.tasks = payload.tasks;
      this.rules = payload.rules;
      if (this.selected !== null) {
        const found = payload.tasks.find((task: ResearchTask): boolean => task.id === this.selected!.id);
        this.selected = found === undefined ? null : found;
      }
      if (this.hasActive()) this.startPoll();
      else this.stopPoll();
    } catch (e) {
      this.error = e instanceof Error ? e.message : '客户调研加载失败';
    } finally {
      this.loading = false;
    }
  }

  private hasActive(): boolean {
    return this.tasks.some((task: ResearchTask): boolean => this.isActive(task));
  }

  private isActive(task: ResearchTask): boolean {
    return task.status === 'running' || task.status === 'queued' || task.status === 'pending';
  }

  private startPoll(): void {
    if (this.timer >= 0) return;
    this.timer = setInterval((): void => {
      void this.poll();
    }, 3000);
  }

  private stopPoll(): void {
    if (this.timer >= 0) {
      clearInterval(this.timer);
      this.timer = -1;
    }
  }

  private async poll(): Promise<void> {
    try {
      const payload = await Repo.session.hub.researchTasks();
      this.tasks = payload.tasks;
      if (this.selected !== null) {
        const found = payload.tasks.find((task: ResearchTask): boolean => task.id === this.selected!.id);
        if (found !== undefined) this.selected = found;
      }
      if (!this.hasActive()) this.stopPoll();
    } catch (e) {
      // 网络抖动时保留当前内容
    }
  }

  build() {
    Stack({ alignContent: Alignment.TopStart }) {
    if (this.mode === 'local') {
      Column() {
        EmptyState({
          icon: 'user',
          title: '客户调研由中枢执行',
          detail: '绑定中枢后，可以让内置 Agent 核验客户主体，并基于知识库与公开资料生成调研报告。'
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
      }
      .width('100%')
      .height('100%')
      .justifyContent(FlexAlign.Center)
    } else {
    Stack({ alignContent: Alignment.Bottom }) {
      Column() {
        if (this.selected !== null) {
          this.detailView(this.selected)
        } else {
          this.listView()
        }
      }
      .width('100%')
      .height('100%')

      if (this.showStart) {
        this.startSheet()
      }
      if (this.showExisting) {
        this.existingSheet()
      }
      if (this.showRules) {
        this.rulesSheet()
      }
      if (this.showEvidence) {
        this.evidenceSheet()
      }
    }
    .width('100%')
    .height('100%')
    }
    }
    .width('100%')
    .height('100%')
  }

  @Builder
  listView(): void {
    Column() {
      Scroll() {
        Column({ space: 14 }) {
          Row() {
            Column({ space: 4 }) {
              Text('客户调研')
                .fontSize(25)
                .fontWeight(650)
                .fontColor(T.ink(this.dark))
              Text('核验主体，生成可入库的客户报告')
                .fontSize(FS.small)
                .fontColor(T.ink2(this.dark))
            }
            .alignItems(HorizontalAlign.Start)
            .layoutWeight(1)
            Text('模板')
              .fontSize(FS.caption)
              .fontColor(T.ink3(this.dark))
              .padding({ left: 4, right: 6, top: 4, bottom: 4 })
              .onClick((): void => { this.openRules(); })
            AppButton({
              label: '新调研',
              icon: 'plus',
              kind: 'primary',
              onTap: (): void => this.openStart()
            })
          }
          .width('100%')

          Row({ space: 6 }) {
            ForEach(FILTERS, (opt: ResearchFilter) => {
              Text(opt.label)
                .fontSize(FS.small)
                .fontWeight(this.filter === opt.key ? 650 : 500)
                .fontColor(this.filter === opt.key ? T.ink(this.dark) : T.ink3(this.dark))
                .backgroundColor(this.filter === opt.key ? T.pane(this.dark) : T.track(this.dark))
                .borderRadius(R.pill)
                .padding({ left: 12, right: 12, top: 5, bottom: 5 })
                .onClick((): void => { this.filter = opt.key; })
            }, (opt: ResearchFilter): string => opt.key)
          }
          .width('100%')

          if (this.loading) {
            LoadingRow({ text: '正在读取调研记录…' })
          } else if (this.error !== '') {
            Text(this.error)
              .fontSize(FS.small)
              .fontColor(T.danger(this.dark))
              .backgroundColor(T.dangerSoft(this.dark))
              .borderRadius(R.control)
              .padding(S.sm)
              .width('100%')
          } else if (this.visibleTasks().length === 0) {
            EmptyState({
              icon: 'user',
              title: this.tasks.length === 0 ? '还没有调研记录' : '这个分组没有记录',
              detail: '点右上角「新调研」，输入客户名称后由 Agent 开始核验与检索。'
            })
          } else {
            Column() {
              ForEach(this.visibleTasks(), (task: ResearchTask, index: number) => {
                Column() {
                  Row({ space: 10 }) {
                    Row() {
                      AppIcon({
                        name: task.status === 'saved' ? 'check' : 'user',
                        iconSize: 18,
                        color: task.status === 'saved' ? T.pine(this.dark) : T.clay(this.dark),
                        weight: 1.7
                      })
                    }
                    .width(34).height(34)
                    .borderRadius(8)
                    .backgroundColor(task.status === 'saved' ? T.pineSoft(this.dark) : T.claySoft(this.dark))
                    .justifyContent(FlexAlign.Center)
                    Column({ space: 3 }) {
                      Row({ space: 6 }) {
                        Text(task.customer)
                          .fontSize(FS.body)
                          .fontWeight(600)
                          .fontColor(T.ink(this.dark))
                          .maxLines(1)
                          .textOverflow({ overflow: TextOverflow.Ellipsis })
                          .layoutWeight(1)
                        Text(this.statusLabel(task))
                          .fontSize(FS.caption)
                          .fontColor(this.statusColor(task))
                          .backgroundColor(this.statusSoft(task))
                          .borderRadius(R.pill)
                          .padding({ left: 6, right: 6, top: 1, bottom: 1 })
                      }
                      .width('100%')
                      Text(this.summaryLine(task))
                        .fontSize(FS.caption)
                        .fontColor(T.ink3(this.dark))
                        .maxLines(1)
                        .textOverflow({ overflow: TextOverflow.Ellipsis })
                        .width('100%')
                    }
                    .layoutWeight(1)
                    .alignItems(HorizontalAlign.Start)
                    AppIcon({ name: 'chevron-right', iconSize: 15, color: T.ink3(this.dark) })
                  }
                  .width('100%')
                  .padding({ left: 12, right: 10, top: 11, bottom: 11 })
                  .onClick((): void => {
                    this.selected = task;
                    this.confirmDelete = false;
                  })
                  if (index < this.visibleTasks().length - 1) {
                    Divider().color(T.rule(this.dark)).strokeWidth(1).margin({ left: 44 })
                  }
                }
              }, (task: ResearchTask): string => task.id + ':' + task.status + ':' + task.updatedAt)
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
  }

  @Builder
  detailView(task: ResearchTask): void {
    Column() {
      Row({ space: 8 }) {
        Row() {
          AppIcon({ name: 'arrow-left', iconSize: 18, color: T.ink(this.dark) })
        }
        .width(34).height(34)
        .justifyContent(FlexAlign.Center)
        .borderRadius(7)
        .onClick((): void => {
          this.selected = null;
          this.confirmDelete = false;
        })
        Column({ space: 2 }) {
          Text(task.customer)
            .fontSize(FS.bodyLg)
            .fontWeight(650)
            .fontColor(T.ink(this.dark))
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
          Text(this.scopeLabel(task.scope) + ' · v' + task.version.toString() + ' · ' + this.dateOf(task.updatedAt))
            .fontSize(FS.caption)
            .fontColor(T.ink3(this.dark))
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)
        Text(this.statusLabel(task))
          .fontSize(FS.caption)
          .fontColor(this.statusColor(task))
          .backgroundColor(this.statusSoft(task))
          .borderRadius(R.pill)
          .padding({ left: 7, right: 7, top: 2, bottom: 2 })
      }
      .width('100%')
      .height(56)
      .padding({ left: S.sm, right: S.md })
      .border({ width: { bottom: 1 }, color: T.rule(this.dark) })

      Scroll() {
        Column({ space: 12 }) {
          if (task.verdict !== undefined && task.verdict !== null) {
            this.verdictCard(task)
          }
          if (this.isActive(task)) {
            Row({ space: 8 }) {
              LoadingProgress().width(16).height(16).color(T.clay(this.dark))
              Text(task.status === 'queued' ? '排队等待 Agent 开始…' : 'Agent 正在核验客户并生成报告…')
                .fontSize(FS.caption)
                .fontColor(T.clayDeep(this.dark))
                .layoutWeight(1)
            }
            .width('100%')
            .padding(S.sm)
            .backgroundColor(T.claySoft(this.dark))
            .borderRadius(R.control)
          }
          if (task.error !== '') {
            Text(task.error)
              .fontSize(FS.small)
              .fontColor(T.danger(this.dark))
              .lineHeight(19)
              .width('100%')
              .padding(S.sm)
              .backgroundColor(T.dangerSoft(this.dark))
              .borderRadius(R.control)
          }

          if (task.markdown !== '') {
            MarkdownView({ content: task.markdown })
              .width('100%')
          } else if (this.isActive(task)) {
            EmptyState({
              icon: 'agent',
              title: 'Agent 正在调研',
              detail: '主体核验、检索与写作会持续一段时间，完成后报告会自动出现在这里。'
            })
          } else {
            EmptyState({
              icon: 'note',
              title: '还没有报告',
              detail: task.error !== '' ? '上一次执行失败，可以重新发起调研。' : '这轮调研没有产出报告。'
            })
          }

          Row({ space: 8 }) {
            if (this.isActive(task)) {
              AppButton({
                label: '停止',
                kind: 'secondary',
                disabled: this.acting,
                onTap: (): void => { void this.stopTask(task); }
              })
            }
            if (task.status === 'draft') {
              AppButton({
                label: '存入知识库',
                icon: 'download',
                kind: 'primary',
                disabled: this.acting,
                onTap: (): void => { void this.saveTask(task); }
              })
            }
            if (task.path !== '') {
              AppButton({
                label: '打开报告',
                icon: 'doc',
                kind: 'secondary',
                onTap: (): void => { void this.openReport(task); }
              })
            }
            if (task.sessionId !== null && task.sessionId !== '') {
              AppButton({
                label: '查看过程',
                icon: 'agent',
                kind: 'secondary',
                onTap: (): void => this.openSession(task)
              })
            }
          }
          .width('100%')

          Row() {
            Text(this.confirmDelete ? '再点一次确认清除' : '清除这条调研记录')
              .fontSize(FS.caption)
              .fontColor(T.danger(this.dark))
              .onClick((): void => {
                if (this.confirmDelete) {
                  void this.deleteTask(task);
                } else {
                  this.confirmDelete = true;
                }
              })
            Blank()
            Text('知识库里已保存的报告不会被删除')
              .fontSize(FS.caption)
              .fontColor(T.ink3(this.dark))
          }
          .width('100%')
          .padding({ top: 6 })

          Column().height(20)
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
  }

  @Builder
  verdictCard(task: ResearchTask): void {
    Column({ space: 5 }) {
      Row({ space: 6 }) {
        AppIcon({
          name: task.verdict !== undefined && task.verdict !== null && task.verdict.status === 'not-found' ? 'warning' : 'check',
          iconSize: 16,
          color: this.verdictColor(task),
          weight: 1.8
        })
        Text(this.verdictTitle(task))
          .fontSize(FS.small)
          .fontWeight(650)
          .fontColor(this.verdictColor(task))
          .layoutWeight(1)
      }
      .width('100%')
      if (task.verdict !== undefined && task.verdict !== null && task.verdict.reason !== '') {
        Text(task.verdict.reason)
          .fontSize(FS.caption)
          .fontColor(T.ink2(this.dark))
          .lineHeight(18)
          .width('100%')
      }
      if (task.verdict !== undefined && task.verdict !== null && (task.verdict.webSources > 0 || task.verdict.kbSources > 0)) {
        Text('公开来源 ' + task.verdict.webSources.toString() + ' · 知识库来源 ' + task.verdict.kbSources.toString())
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
      }
      if (task.verdict !== undefined && task.verdict !== null) {
        Text('查看核验证据与尝试记录')
          .fontSize(FS.caption)
          .fontWeight(600)
          .fontColor(this.verdictColor(task))
          .onClick((): void => {
            this.evidenceTask = task;
            this.showEvidence = true;
          })
      }
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
    .padding(11)
    .backgroundColor(this.verdictSoft(task))
    .borderRadius(R.card)
    .border({ width: 1, color: this.verdictColor(task) })
  }

  @Builder
  startSheet(): void {
    SheetOverlay({
      title: '发起客户调研',
      onClose: (): void => {
        if (!this.starting) this.showStart = false;
      }
    }) {
      Column({ space: 12 }) {
        Text('客户名称')
          .fontSize(FS.caption)
          .fontWeight(600)
          .fontColor(T.ink3(this.dark))
        TextInput({ placeholder: '输入公司全称或常用名称', text: this.customer })
          .fontSize(FS.body)
          .fontColor(T.ink(this.dark))
          .placeholderColor(T.ink3(this.dark))
          .caretColor(T.clay(this.dark))
          .backgroundColor(T.composer(this.dark))
          .borderRadius(R.control)
          .border({ width: 1, color: T.rule(this.dark) })
          .height(42)
          .padding({ left: 11, right: 11 })
          .onChange((value: string): void => { this.customer = value; })

        Text('检索范围')
          .fontSize(FS.caption)
          .fontWeight(600)
          .fontColor(T.ink3(this.dark))
        SegmentedTabs({
          options: SCOPES,
          active: this.scope,
          onSelect: (key: string): void => { this.scope = key; }
        })
        Text(this.scope === 'knowledge-web'
          ? '先核验工商/官方渠道，再结合知识库原始资料；完整报告自动存入知识库。'
          : '只使用知识库里的客户资料；外部未核实时会生成资料不足简报，需要手动入库。')
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
          .lineHeight(18)

        if (this.startError !== '') {
          Text(this.startError)
            .fontSize(FS.caption)
            .fontColor(T.danger(this.dark))
            .width('100%')
        }

        AppButton({
          label: this.starting ? '正在发起…' : '开始调研',
          icon: 'sparkles',
          kind: 'primary',
          wide: true,
          disabled: this.starting,
          onTap: (): void => { void this.beginStart(); }
        })
        Column().height(8)
      }
      .width('100%')
    }
  }

  @Builder
  existingSheet(): void {
    SheetOverlay({
      title: '知识库已有该客户的报告',
      onClose: (): void => {
        if (!this.starting) {
          this.showExisting = false;
          this.showStart = true;
        }
      }
    }) {
      Column({ space: 10 }) {
        Text('知识库里已有「' + this.pendingCustomer + '」的调研报告。选择生成新版本，或覆盖其中一份。')
          .fontSize(FS.small)
          .fontColor(T.ink2(this.dark))
          .lineHeight(19)
          .width('100%')
        Column() {
          ForEach(this.existingReports, (report: ExistingReport, index: number) => {
            Column() {
              Row({ space: 8 }) {
                Row() {
                  if (this.pickedPath === report.path) {
                    AppIcon({ name: 'check', iconSize: 13, color: T.onAction(this.dark), weight: 2.2 })
                  }
                }
                .width(20).height(20)
                .borderRadius(10)
                .justifyContent(FlexAlign.Center)
                .border({ width: 1.5, color: this.pickedPath === report.path ? T.action(this.dark) : T.rule2(this.dark) })
                .backgroundColor(this.pickedPath === report.path ? T.action(this.dark) : 'rgba(0,0,0,0)')
                Column({ space: 2 }) {
                  Text(report.title)
                    .fontSize(FS.small)
                    .fontWeight(550)
                    .fontColor(T.ink(this.dark))
                    .maxLines(1)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                    .width('100%')
                  Text(report.reportDate + ' · ' + report.path)
                    .fontSize(FS.caption)
                    .fontColor(T.ink3(this.dark))
                    .maxLines(1)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                    .width('100%')
                }
                .layoutWeight(1)
                .alignItems(HorizontalAlign.Start)
              }
              .width('100%')
              .padding({ left: 10, right: 10, top: 9, bottom: 9 })
              .onClick((): void => { this.pickedPath = report.path; })
              if (index < this.existingReports.length - 1) {
                Divider().color(T.rule(this.dark)).strokeWidth(1).margin({ left: 38 })
              }
            }
          }, (report: ExistingReport): string => report.path)
        }
        .width('100%')
        .backgroundColor(T.composer(this.dark))
        .borderRadius(R.card)
        .border({ width: 1, color: T.rule(this.dark) })

        Row({ space: 8 }) {
          AppButton({
            label: '生成新版本',
            kind: 'secondary',
            disabled: this.starting,
            onTap: (): void => { void this.launch(this.pendingCustomer, 'new', ''); }
          })
          AppButton({
            label: '覆盖所选报告',
            kind: 'primary',
            disabled: this.starting || this.pickedPath === '',
            onTap: (): void => { void this.launch(this.pendingCustomer, 'overwrite', this.pickedPath); }
          })
        }
        .width('100%')
        Column().height(8)
      }
      .width('100%')
    }
  }

  @Builder
  evidenceSheet(): void {
    SheetOverlay({
      title: '核验证据',
      onClose: (): void => { this.showEvidence = false; }
    }) {
      if (this.evidenceTask === null || this.evidenceTask.verdict === undefined || this.evidenceTask.verdict === null) {
        Text('这条调研没有核验记录。').fontSize(FS.small).fontColor(T.ink3(this.dark)).width('100%')
      } else {
        Column({ space: 10 }) {
          Text(this.evidenceTask.customer)
            .fontSize(FS.bodyLg).fontWeight(650).fontColor(T.ink(this.dark)).width('100%')
          this.dataRow('核验状态', this.verdictTitle(this.evidenceTask))
          this.dataRow('检索模式', this.evidenceTask.verdict.mode === 'web' ? '公开资料 + 知识库' :
            (this.evidenceTask.verdict.mode === 'knowledge' ? '仅知识库' : this.evidenceTask.verdict.mode))
          if (this.evidenceTask.verdict.method !== '') {
            this.dataRow('核验方式', this.evidenceTask.verdict.method)
          }
          if (this.evidenceTask.verdict.fullName !== undefined && this.evidenceTask.verdict.fullName !== '') {
            this.dataRow('核定主体', this.evidenceTask.verdict.fullName)
          }
          this.dataRow('来源数量', '公开 ' + this.evidenceTask.verdict.webSources.toString() +
            ' · 知识库 ' + this.evidenceTask.verdict.kbSources.toString())
          if (this.evidenceTask.verdict.reason !== '') {
            Column({ space: 4 }) {
              Text('结论理由').fontSize(FS.caption).fontWeight(650).fontColor(T.ink3(this.dark))
              Text(this.evidenceTask.verdict.reason)
                .fontSize(FS.small).fontColor(T.ink2(this.dark)).lineHeight(19).width('100%')
            }
            .alignItems(HorizontalAlign.Start).width('100%')
          }
          if (this.evidenceTask.verdict.attempts.length > 0) {
            Column({ space: 5 }) {
              Text('核验尝试').fontSize(FS.caption).fontWeight(650).fontColor(T.ink3(this.dark))
              ForEach(this.evidenceTask.verdict.attempts, (attempt: string, index: number) => {
                Row({ space: 7 }) {
                  Text((index + 1).toString() + '.').fontSize(FS.caption).fontColor(T.ink3(this.dark))
                  Text(attempt).fontSize(FS.caption).fontColor(T.ink2(this.dark)).layoutWeight(1)
                }
                .width('100%').alignItems(VerticalAlign.Top)
              }, (attempt: string, index: number): string => index.toString() + ':' + attempt)
            }
            .alignItems(HorizontalAlign.Start).width('100%')
          }
          if (this.evidenceTask.path !== '') {
            Text('报告：' + this.evidenceTask.path)
              .fontSize(FS.caption).fontColor(T.ink3(this.dark)).width('100%')
          }
          Column().height(6)
        }
        .alignItems(HorizontalAlign.Start)
        .width('100%')
      }
    }
  }

  @Builder
  dataRow(label: string, value: string): void {
    Row({ space: 10 }) {
      Text(label).fontSize(FS.caption).fontColor(T.ink3(this.dark)).width(72)
      Text(value).fontSize(FS.small).fontColor(T.ink(this.dark)).layoutWeight(1)
    }
    .width('100%')
    .alignItems(VerticalAlign.Top)
  }

  @Builder
  rulesSheet(): void {
    SheetOverlay({
      title: '调研流程与模板',
      onClose: (): void => {
        if (!this.rulesSaving) this.showRules = false;
      }
    }) {
      Column({ space: 10 }) {
        Text('流程会作为 Agent 的工作说明；章节标题会决定报告目录。保存后新发起的调研按新模板生成。')
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
          .lineHeight(18)
          .width('100%')
        Text('调研流程')
          .fontSize(FS.caption)
          .fontWeight(650)
          .fontColor(T.ink3(this.dark))
          .width('100%')
        TextArea({ placeholder: '描述调研步骤与输出要求…', text: this.rulesWorkflow })
          .fontSize(FS.small)
          .fontColor(T.ink(this.dark))
          .placeholderColor(T.ink3(this.dark))
          .backgroundColor(T.composer(this.dark))
          .borderRadius(R.control)
          .border({ width: 1, color: T.rule(this.dark) })
          .height(170)
          .width('100%')
          .padding(9)
          .enabled(!this.rulesSaving)
          .onChange((value: string): void => { this.rulesWorkflow = value; })
        Text('报告章节')
          .fontSize(FS.caption)
          .fontWeight(650)
          .fontColor(T.ink3(this.dark))
          .width('100%')
        ForEach(this.rulesTitles, (title: string, index: number) => {
          Row({ space: 8 }) {
            Text((index + 1).toString())
              .fontSize(10)
              .fontColor(T.ink3(this.dark))
              .fontFamily('monospace')
              .width(18)
            TextInput({ text: title, placeholder: '章节标题' })
              .fontSize(FS.small)
              .fontColor(T.ink(this.dark))
              .placeholderColor(T.ink3(this.dark))
              .backgroundColor(T.composer(this.dark))
              .borderRadius(R.control)
              .border({ width: 1, color: T.rule(this.dark) })
              .height(36)
              .layoutWeight(1)
              .padding({ left: 8, right: 8 })
              .enabled(!this.rulesSaving)
              .onChange((value: string): void => { this.updateRuleTitle(index, value); })
          }
          .width('100%')
        }, (title: string, index: number): string => index.toString() + ':' + title)
        if (this.rulesError !== '') {
          Text(this.rulesError)
            .fontSize(FS.caption)
            .fontColor(T.danger(this.dark))
            .width('100%')
        }
        Row({ space: 8 }) {
          AppButton({
            label: '放弃修改',
            kind: 'secondary',
            disabled: this.rulesSaving,
            onTap: (): void => { this.showRules = false; }
          })
          AppButton({
            label: this.rulesSaving ? '保存中…' : '保存模板',
            kind: 'primary',
            disabled: this.rulesSaving || this.rulesWorkflow.trim() === '',
            onTap: (): void => { void this.saveRules(); }
          })
        }
        .width('100%')
        .justifyContent(FlexAlign.End)
        Column().height(8)
      }
      .width('100%')
    }
  }

  private openRules(): void {
    if (this.rules !== null) {
      this.rulesWorkflow = this.rules.workflow;
      this.rulesTitles = this.rules.sections.map((item): string => item.title);
    } else {
      this.rulesWorkflow = '';
      this.rulesTitles = [];
    }
    this.rulesError = '';
    this.showRules = true;
  }

  private updateRuleTitle(index: number, value: string): void {
    const next: string[] = [];
    for (let i = 0; i < this.rulesTitles.length; i++) {
      next.push(i === index ? value : this.rulesTitles[i]);
    }
    this.rulesTitles = next;
  }

  private async saveRules(): Promise<void> {
    if (this.rulesSaving) return;
    const titles: string[] = [];
    for (const title of this.rulesTitles) {
      const clean = title.trim();
      if (clean === '') {
        this.rulesError = '章节标题不能为空';
        return;
      }
      titles.push(clean);
    }
    this.rulesSaving = true;
    this.rulesError = '';
    try {
      const saved = await Repo.session.hub.researchSaveRules(this.rulesWorkflow.trim(), titles);
      this.rules = saved;
      this.showRules = false;
      UI.toast('调研模板已保存');
    } catch (e) {
      this.rulesError = e instanceof Error ? e.message : '保存失败';
    } finally {
      this.rulesSaving = false;
    }
  }

  private openStart(): void {
    this.customer = '';
    this.scope = 'knowledge-web';
    this.startError = '';
    this.showStart = true;
  }

  private async beginStart(): Promise<void> {
    const name = this.customer.trim();
    if (name === '' || this.starting) {
      this.startError = '请输入客户名称';
      return;
    }
    this.starting = true;
    this.startError = '';
    try {
      const reports = await Repo.session.hub.researchExisting(name);
      if (reports.length > 0) {
        this.pendingCustomer = name;
        this.existingReports = reports;
        this.pickedPath = reports[0].path;
        this.showStart = false;
        this.showExisting = true;
      } else {
        await this.launch(name, '', '');
      }
    } catch (e) {
      this.startError = e instanceof Error ? e.message : '检查已有报告失败';
    } finally {
      this.starting = false;
    }
  }

  private async launch(customer: string, saveMode: string, overwritePath: string): Promise<void> {
    this.starting = true;
    this.startError = '';
    try {
      await Repo.session.hub.researchStart(customer, this.scope, saveMode, overwritePath);
      this.showStart = false;
      this.showExisting = false;
      this.customer = '';
      this.pendingCustomer = '';
      UI.toast('已开始调研 ' + customer);
      await this.load();
    } catch (e) {
      this.startError = e instanceof Error ? e.message : '启动调研失败';
      this.showExisting = false;
      this.showStart = true;
    } finally {
      this.starting = false;
    }
  }

  private async stopTask(task: ResearchTask): Promise<void> {
    if (this.acting) return;
    this.acting = true;
    try {
      await Repo.session.hub.researchStop(task.id);
      UI.toast('已停止');
      await this.load();
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '停止失败');
    } finally {
      this.acting = false;
    }
  }

  private async saveTask(task: ResearchTask): Promise<void> {
    if (this.acting) return;
    this.acting = true;
    try {
      await Repo.session.hub.researchSave(task.id);
      UI.toast('已存入知识库');
      await this.load();
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '入库失败');
    } finally {
      this.acting = false;
    }
  }

  private async deleteTask(task: ResearchTask): Promise<void> {
    if (this.acting) return;
    this.acting = true;
    try {
      await Repo.session.hub.researchDelete(task.id);
      this.selected = null;
      this.confirmDelete = false;
      UI.toast('已清除调研记录');
      await this.load();
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '清除失败');
    } finally {
      this.acting = false;
    }
  }

  private openSession(task: ResearchTask): void {
    AppStorage.setOrCreate('agentOpenSession', task.sessionId === null ? '' : task.sessionId);
    AppStorage.setOrCreate('agentDraft', '');
    Nav.tab('agent');
  }

  private async openReport(task: ResearchTask): Promise<void> {
    if (task.path === '') return;
    try {
      const pages = await Repo.listPages('');
      const found = pages.find((page): boolean => page.path === task.path);
      if (found !== undefined) {
        Nav.openPage(found.id);
      } else {
        Nav.go('reader-file', task.path);
      }
    } catch (e) {
      Nav.go('reader-file', task.path);
    }
  }

  private visibleTasks(): ResearchTask[] {
    if (this.filter === 'all') return this.tasks;
    return this.tasks.filter((task: ResearchTask): boolean => {
      if (this.filter === 'active') return this.isActive(task);
      if (this.filter === 'draft') return task.status === 'draft' || task.status === 'unverified';
      return task.status === 'saved';
    });
  }

  private statusLabel(task: ResearchTask): string {
    if (task.status === 'saved') return '已入库';
    if (task.status === 'draft') return '待保存';
    if (task.status === 'unverified') return '主体未核实';
    if (task.status === 'failed') return '失败';
    if (task.status === 'running') return '调研中';
    if (task.status === 'queued') return '排队中';
    if (task.status === 'cancelled') return '已停止';
    return '等待开始';
  }

  private statusColor(task: ResearchTask): string {
    if (task.status === 'saved') return T.pine(this.dark);
    if (task.status === 'failed') return T.danger(this.dark);
    if (task.status === 'unverified') return T.warn(this.dark);
    if (this.isActive(task)) return T.clayDeep(this.dark);
    return T.ink3(this.dark);
  }

  private statusSoft(task: ResearchTask): string {
    if (task.status === 'saved') return T.pineSoft(this.dark);
    if (task.status === 'failed') return T.dangerSoft(this.dark);
    if (task.status === 'unverified') return T.warnSoft(this.dark);
    if (this.isActive(task)) return T.claySoft(this.dark);
    return T.track(this.dark);
  }

  private verdictTitle(task: ResearchTask): string {
    if (task.verdict === undefined || task.verdict === null) return '调研结论';
    if (task.verdict.status === 'verified') {
      return task.verdict.fullName === undefined || task.verdict.fullName === ''
        ? '主体已核验' : '主体已核验：' + task.verdict.fullName;
    }
    if (task.verdict.status === 'kb-docs') return '外部未核实 · 有知识库原始资料';
    return '未找到可核实的主体';
  }

  private verdictColor(task: ResearchTask): string {
    if (task.verdict === undefined || task.verdict === null) return T.ink3(this.dark);
    if (task.verdict.status === 'verified') return T.pine(this.dark);
    if (task.verdict.status === 'kb-docs') return T.clayDeep(this.dark);
    return T.warn(this.dark);
  }

  private verdictSoft(task: ResearchTask): string {
    if (task.verdict === undefined || task.verdict === null) return T.track(this.dark);
    if (task.verdict.status === 'verified') return T.pineSoft(this.dark);
    if (task.verdict.status === 'kb-docs') return T.claySoft(this.dark);
    return T.warnSoft(this.dark);
  }

  private summaryLine(task: ResearchTask): string {
    const parts: string[] = [];
    if (task.verdict !== undefined && task.verdict !== null) {
      if (task.verdict.mode === 'full') parts.push('完整报告');
      else if (task.verdict.mode === 'brief') parts.push('资料不足简报');
      else parts.push('主体核验');
    }
    parts.push(this.scopeLabel(task.scope));
    parts.push('v' + task.version.toString());
    parts.push(this.relative(task.updatedAt));
    return parts.join(' · ');
  }

  private scopeLabel(scope: string): string {
    return scope === 'knowledge-only' ? '仅知识库' : '知识库 + 公开资料';
  }

  private dateOf(iso: string): string {
    const time = Date.parse(iso);
    if (Number.isNaN(time)) return iso.substring(0, 10);
    const d = new Date(time);
    return d.getFullYear().toString() + '-' + this.pad(d.getMonth() + 1) + '-' + this.pad(d.getDate());
  }

  private pad(n: number): string {
    return n < 10 ? '0' + n.toString() : n.toString();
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
