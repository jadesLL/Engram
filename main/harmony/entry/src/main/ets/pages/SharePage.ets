import { common, Want } from '@kit.AbilityKit';
import { systemShare } from '@kit.ShareKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { AppIcon } from '../components/AppIcon';
import { AppButton, LoadingRow } from '../components/Ui';
import { FS, R, S, T } from '../theme/Tokens';
import { Session } from '../data/Session';
import {
  IncomingShareBundle,
  ShareIntake,
  ShareIntakeOutcomeItem,
  ShareIntakeResult
} from '../data/ShareIntake';
import { analyzeSharedText, ExtractedShareLink } from '../data/ShareLinks';
import { ShareExtensionStore, ShareSessionBinding } from '../shareextension/ShareExtensionAbility';

const DOMAIN: number = 0x0001;
const TAG: string = 'EngramSharePage';

const pageStorage: LocalStorage = LocalStorage.getShared();

@Entry(pageStorage)
@Component
struct SharePage {
  @LocalStorageProp('shareSessionId') sessionId: string = '';
  @State dark: boolean = false;
  /** loading | choose-link | done | error */
  @State phase: string = 'loading';
  @State statusText: string = '正在存入 Engram 收集箱…';
  @State errorMessage: string = '';
  @State result: ShareIntakeResult | null = null;
  @State candidateLinks: ExtractedShareLink[] = [];
  @State selectedLinkUrl: string = '';
  @State previewText: string = '';
  @State unconfiguredHint: boolean = false;
  @State modeLabel: string = '本机收集箱';
  private binding: ShareSessionBinding | null = null;
  private bundle: IncomingShareBundle | null = null;

  aboutToAppear(): void {
    this.binding = ShareExtensionStore.get(this.sessionId);
    if (this.binding !== null) {
      this.dark = this.binding.dark;
    }
    void this.startIntake();
  }

  onBackPress(): boolean {
    this.closeSheet(systemShare.ShareAbilityResultCode.BACK);
    return true;
  }

  private async startIntake(): Promise<void> {
    if (this.binding === null) {
      this.phase = 'error';
      this.errorMessage = '未能读取本次分享会话，请重试。';
      return;
    }
    this.phase = 'loading';
    this.statusText = '正在读取分享内容…';
    this.errorMessage = '';
    try {
      const ctx = getContext(this) as common.Context;
      await ShareIntake.ensureRuntime(ctx);
      this.dark = Session.instance.dark;
      this.unconfiguredHint = !Session.instance.configured;
      this.modeLabel = this.resolveModeLabel();

      const bundle = await ShareIntake.parseWant(this.binding.want);
      this.bundle = bundle;
      if (bundle.items.length === 0) {
        this.phase = 'error';
        this.errorMessage = '未识别到可保存的文字、链接或文件。';
        return;
      }

      // 仅含一条文本且文本内存在多条不同链接时，展示轻量点选卡，避免误抓次要链接
      if (bundle.items.length === 1 && bundle.items[0].kind === 'text') {
        const analysis = analyzeSharedText(bundle.items[0].text, bundle.items[0].title);
        if (analysis.links.length >= 2) {
          this.candidateLinks = analysis.links;
          this.selectedLinkUrl = analysis.links[0].url;
          this.previewText = bundle.items[0].text.trim();
          this.phase = 'choose-link';
          return;
        }
      }

      await this.runIngest(bundle, undefined, false);
    } catch (e) {
      this.phase = 'error';
      this.errorMessage = e instanceof Error ? e.message : String(e);
    }
  }

  private resolveModeLabel(): string {
    if (!Session.instance.configured) return '本机收集箱（待初始化）';
    if (Session.instance.mode === 'hub') return '中枢收集箱';
    if (Session.instance.mode === 'member') return '同步收集箱（已绑定中枢）';
    return '本机收集箱';
  }

  private async runIngest(bundle: IncomingShareBundle, forcedUrl: string | undefined,
    forceNote: boolean): Promise<void> {
    this.phase = 'loading';
    this.statusText = bundle.items.length > 1
      ? '正在保存 ' + bundle.items.length.toString() + ' 项内容…'
      : (forcedUrl !== undefined && forcedUrl !== '' ? '正在抓取所选链接…' : '正在存入收集箱…');
    try {
      const res = await ShareIntake.ingestBundle(bundle, {
        forcedFetchUrl: forcedUrl,
        forceSaveAsNote: forceNote
      });
      this.result = res;
      this.phase = 'done';
    } catch (e) {
      this.phase = 'error';
      this.errorMessage = e instanceof Error ? e.message : String(e);
    }
  }

  private closeSheet(code: systemShare.ShareAbilityResultCode): void {
    const session = this.binding === null ? null : this.binding.session;
    if (session === null) return;
    try {
      session.terminateSelfWithResult({ resultCode: code }).catch((err: Error): void => {
        hilog.warn(DOMAIN, TAG, 'terminateSelfWithResult failed: %{public}s', err.message);
        void session.terminateSelf();
      });
    } catch (e) {
      void session.terminateSelf();
    }
  }

  private openInbox(): void {
    const ctx = getContext(this) as common.UIExtensionContext;
    const target: Want = {
      bundleName: 'com.engram.app',
      abilityName: 'EntryAbility',
      parameters: {
        'engramOpenInbox': '1',
        'engramRoute': '/inbox'
      }
    };
    ctx.startAbility(target).then((): void => {
      this.closeSheet(systemShare.ShareAbilityResultCode.CLOSE);
    }).catch((err: Error): void => {
      hilog.warn(DOMAIN, TAG, 'startAbility EntryAbility failed: %{public}s', err.message);
      this.closeSheet(systemShare.ShareAbilityResultCode.CLOSE);
    });
  }

  private badgeBg(item: ShareIntakeOutcomeItem): string {
    if (!item.ok) return T.dangerSoft(this.dark);
    if (item.offlineQueued) return T.warnSoft(this.dark);
    if (item.badge.indexOf('视频') >= 0 || item.badge.indexOf('网页') >= 0) return T.claySoft(this.dark);
    return T.pineSoft(this.dark);
  }

  private badgeColor(item: ShareIntakeOutcomeItem): string {
    if (!item.ok) return T.danger(this.dark);
    if (item.offlineQueued) return T.warn(this.dark);
    if (item.badge.indexOf('视频') >= 0 || item.badge.indexOf('网页') >= 0) return T.clayDeep(this.dark);
    return T.pine(this.dark);
  }

  private iconForOutcome(item: ShareIntakeOutcomeItem): string {
    if (!item.ok) return 'warning';
    if (item.badge.indexOf('网页') >= 0 || item.badge.indexOf('视频') >= 0 || item.badge.indexOf('链接') >= 0) {
      return 'link';
    }
    if (item.badge.indexOf('笔记') >= 0 || item.badge.indexOf('文本') >= 0) return 'note';
    return 'file';
  }

  build() {
    Column() {
      Column({ space: 14 }) {
        // 顶部栏
        Row({ space: 10 }) {
          Row() {
            AppIcon({ name: 'inbox', iconSize: 18, color: T.clay(this.dark), weight: 1.8 })
          }
          .width(34)
          .height(34)
          .borderRadius(10)
          .backgroundColor(T.claySoft(this.dark))
          .justifyContent(FlexAlign.Center)

          Column({ space: 2 }) {
            Text('保存到 Engram 收集箱')
              .fontSize(FS.title)
              .fontWeight(650)
              .fontColor(T.ink(this.dark))
              .maxLines(1)
            Text(this.modeLabel)
              .fontSize(FS.caption)
              .fontColor(T.ink3(this.dark))
              .maxLines(1)
          }
          .alignItems(HorizontalAlign.Start)
          .layoutWeight(1)

          Row() {
            AppIcon({ name: 'close', iconSize: 18, color: T.ink3(this.dark), weight: 1.8 })
          }
          .width(32)
          .height(32)
          .borderRadius(8)
          .justifyContent(FlexAlign.Center)
          .onClick((): void => {
            this.closeSheet(systemShare.ShareAbilityResultCode.CLOSE);
          })
        }
        .width('100%')

        // 主体状态区
        if (this.phase === 'loading') {
          Column({ space: 12 }) {
            LoadingRow({ text: '' })
            Text(this.statusText)
              .fontSize(FS.body)
              .fontColor(T.ink2(this.dark))
              .textAlign(TextAlign.Center)
          }
          .width('100%')
          .padding({ top: 32, bottom: 32 })
          .justifyContent(FlexAlign.Center)
        } else if (this.phase === 'choose-link') {
          this.chooseLinkBody()
        } else if (this.phase === 'error') {
          this.errorBody()
        } else if (this.result !== null) {
          this.doneBody(this.result)
        }
      }
      .width('100%')
      .constraintSize({ maxWidth: 520 })
      .padding({ left: S.lg, right: S.lg, top: S.lg, bottom: S.lg })
      .backgroundColor(T.canvas(this.dark))
    }
    .width('100%')
    .height('100%')
    .backgroundColor(T.canvas(this.dark))
    .alignItems(HorizontalAlign.Center)
  }

  @Builder
  chooseLinkBody(): void {
    Column({ space: 12 }) {
      Text('从分享文案中识别到 ' + this.candidateLinks.length.toString() + ' 条链接，请选择要抓取的目标，或保留整段原文：')
        .fontSize(FS.small)
        .fontColor(T.ink2(this.dark))
        .lineHeight(20)
        .width('100%')

      Scroll() {
        Column({ space: 8 }) {
          ForEach(this.candidateLinks, (link: ExtractedShareLink) => {
            Row({ space: 10 }) {
              Row() {
                if (this.selectedLinkUrl === link.url) {
                  AppIcon({ name: 'check', iconSize: 13, color: T.onAction(this.dark), weight: 2.2 })
                }
              }
              .width(20)
              .height(20)
              .borderRadius(10)
              .justifyContent(FlexAlign.Center)
              .backgroundColor(this.selectedLinkUrl === link.url ? T.clay(this.dark) : 'rgba(0,0,0,0)')
              .border({
                width: this.selectedLinkUrl === link.url ? 0 : 1.5,
                color: T.rule2(this.dark)
              })

              Column({ space: 4 }) {
                Row({ space: 6 }) {
                  Text(link.label)
                    .fontSize(FS.caption)
                    .fontWeight(600)
                    .fontColor(T.clayDeep(this.dark))
                    .backgroundColor(T.claySoft(this.dark))
                    .padding({ left: 6, right: 6, top: 2, bottom: 2 })
                    .borderRadius(4)
                  if (link.videoPlatform !== '') {
                    Text('视频管线')
                      .fontSize(FS.caption)
                      .fontColor(T.pine(this.dark))
                      .backgroundColor(T.pineSoft(this.dark))
                      .padding({ left: 6, right: 6, top: 2, bottom: 2 })
                      .borderRadius(4)
                  }
                }
                Text(link.url)
                  .fontSize(FS.caption)
                  .fontColor(T.ink(this.dark))
                  .maxLines(2)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
              }
              .alignItems(HorizontalAlign.Start)
              .layoutWeight(1)
            }
            .width('100%')
            .padding({ left: 12, right: 12, top: 10, bottom: 10 })
            .backgroundColor(this.selectedLinkUrl === link.url ? T.composer(this.dark) : T.pane(this.dark))
            .borderRadius(R.card)
            .border({
              width: 1,
              color: this.selectedLinkUrl === link.url ? T.clay(this.dark) : T.rule(this.dark)
            })
            .onClick((): void => {
              this.selectedLinkUrl = link.url;
            })
          }, (link: ExtractedShareLink) => link.url)
        }
        .width('100%')
      }
      .constraintSize({ maxHeight: 240 })
      .width('100%')

      if (this.previewText !== '') {
        Text(this.previewText)
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
          .maxLines(2)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .width('100%')
          .padding({ left: 10, right: 10, top: 8, bottom: 8 })
          .backgroundColor(T.pane(this.dark))
          .borderRadius(8)
      }

      Row({ space: 10 }) {
        Column() {
          AppButton({
            label: '保存整段原文',
            kind: 'secondary',
            wide: true,
            onTap: (): void => {
              if (this.bundle !== null) {
                void this.runIngest(this.bundle, undefined, true);
              }
            }
          })
        }
        .layoutWeight(1)

        Column() {
          AppButton({
            label: '抓取选中链接',
            kind: 'primary',
            wide: true,
            disabled: this.selectedLinkUrl === '',
            onTap: (): void => {
              if (this.bundle !== null && this.selectedLinkUrl !== '') {
                void this.runIngest(this.bundle, this.selectedLinkUrl, false);
              }
            }
          })
        }
        .layoutWeight(1)
      }
      .width('100%')
      .margin({ top: 4 })
    }
    .width('100%')
  }

  @Builder
  doneBody(res: ShareIntakeResult): void {
    Column({ space: 12 }) {
      // 状态摘要条
      Row({ space: 10 }) {
        Row() {
          AppIcon({
            name: res.failCount === 0 ? 'check' : 'warning',
            iconSize: 16,
            color: res.failCount === 0
              ? T.pine(this.dark)
              : (res.okCount > 0 ? T.warn(this.dark) : T.danger(this.dark)),
            weight: 2.0
          })
        }
        .width(28)
        .height(28)
        .borderRadius(14)
        .justifyContent(FlexAlign.Center)
        .backgroundColor(res.failCount === 0
          ? T.pineSoft(this.dark)
          : (res.okCount > 0 ? T.warnSoft(this.dark) : T.dangerSoft(this.dark)))

        Text(res.summary)
          .fontSize(FS.body)
          .fontWeight(600)
          .fontColor(T.ink(this.dark))
          .maxLines(2)
          .layoutWeight(1)
      }
      .width('100%')
      .padding({ left: 12, right: 12, top: 10, bottom: 10 })
      .backgroundColor(T.composer(this.dark))
      .borderRadius(R.card)
      .border({ width: 1, color: T.rule(this.dark) })

      // 逐条回执清单
      Scroll() {
        Column({ space: 8 }) {
          ForEach(res.items, (item: ShareIntakeOutcomeItem, idx: number) => {
            Row({ space: 10 }) {
              AppIcon({
                name: this.iconForOutcome(item),
                iconSize: 17,
                color: item.ok ? T.ink2(this.dark) : T.danger(this.dark),
                weight: 1.7
              })
              Column({ space: 3 }) {
                Row({ space: 6 }) {
                  Text(item.name)
                    .fontSize(FS.small)
                    .fontWeight(600)
                    .fontColor(T.ink(this.dark))
                    .maxLines(1)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                    .layoutWeight(1)
                  Text(item.badge)
                    .fontSize(FS.caption)
                    .fontWeight(600)
                    .fontColor(this.badgeColor(item))
                    .backgroundColor(this.badgeBg(item))
                    .padding({ left: 6, right: 6, top: 2, bottom: 2 })
                    .borderRadius(4)
                }
                .width('100%')

                if (item.detail !== '') {
                  Text(item.detail)
                    .fontSize(FS.caption)
                    .fontColor(item.ok ? T.ink3(this.dark) : T.danger(this.dark))
                    .maxLines(2)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                    .width('100%')
                }
              }
              .alignItems(HorizontalAlign.Start)
              .layoutWeight(1)
            }
            .width('100%')
            .padding({ left: 12, right: 12, top: 10, bottom: 10 })
            .backgroundColor(T.pane(this.dark))
            .borderRadius(R.card)
            .border({ width: 1, color: T.rule(this.dark) })
          }, (item: ShareIntakeOutcomeItem, idx: number) => idx.toString() + '-' + item.name)
        }
        .width('100%')
      }
      .constraintSize({ maxHeight: 240 })
      .width('100%')

      if (this.unconfiguredHint) {
        Text('已暂存到本机收集箱，打开 Engram 完成初始化或绑定中枢后即可查看与同步。')
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
          .lineHeight(18)
          .width('100%')
      }

      Row({ space: 10 }) {
        if (res.failCount > 0 && this.bundle !== null) {
          Column() {
            AppButton({
              label: '重试',
              kind: 'secondary',
              wide: true,
              onTap: (): void => {
                if (this.bundle !== null) {
                  void this.runIngest(this.bundle, undefined, false);
                }
              }
            })
          }
          .layoutWeight(1)
        } else {
          Column() {
            AppButton({
              label: '打开收集箱',
              kind: 'secondary',
              wide: true,
              onTap: (): void => {
                this.openInbox();
              }
            })
          }
          .layoutWeight(1)
        }

        Column() {
          AppButton({
            label: '完成',
            kind: 'primary',
            wide: true,
            onTap: (): void => {
              this.closeSheet(systemShare.ShareAbilityResultCode.CLOSE);
            }
          })
        }
        .layoutWeight(1)
      }
      .width('100%')
      .margin({ top: 4 })
    }
    .width('100%')
  }

  @Builder
  errorBody(): void {
    Column({ space: 14 }) {
      Row({ space: 10 }) {
        AppIcon({ name: 'warning', iconSize: 20, color: T.danger(this.dark), weight: 1.8 })
        Text(this.errorMessage === '' ? '分享处理失败' : this.errorMessage)
          .fontSize(FS.small)
          .fontColor(T.danger(this.dark))
          .lineHeight(20)
          .layoutWeight(1)
      }
      .width('100%')
      .padding({ left: 12, right: 12, top: 12, bottom: 12 })
      .backgroundColor(T.dangerSoft(this.dark))
      .borderRadius(R.card)

      Row({ space: 10 }) {
        Column() {
          AppButton({
            label: '重试',
            kind: 'secondary',
            wide: true,
            onTap: (): void => {
              void this.startIntake();
            }
          })
        }
        .layoutWeight(1)

        Column() {
          AppButton({
            label: '关闭',
            kind: 'primary',
            wide: true,
            onTap: (): void => {
              this.closeSheet(systemShare.ShareAbilityResultCode.CLOSE);
            }
          })
        }
        .layoutWeight(1)
      }
      .width('100%')
    }
    .width('100%')
  }
}
