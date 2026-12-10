import { bundleManager } from '@kit.AbilityKit';
import { AppIcon } from '../components/AppIcon';
import { AppButton, EngramPanel, SectionLabel, UI } from '../components/Ui';
import { Repo } from '../data/Repo';
import { Session } from '../data/Session';
import { SyncService } from '../data/SyncService';
import { LocalStats } from '../data/Models';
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

  aboutToAppear(): void {
    void this.loadStats();
    this.loadVersion();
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

  build() {
    Scroll() {
      Column({ space: 16 }) {
        Column({ space: 4 }) {
          Text('设置')
            .fontSize(25)
            .fontWeight(650)
            .fontColor(T.ink(this.dark))
          Text('连接、同步与外观')
            .fontSize(FS.small)
            .fontColor(T.ink2(this.dark))
        }
        .alignItems(HorizontalAlign.Start)
        .width('100%')

        this.accountCard()
        if (this.mode === 'member') {
          this.syncCard()
        }
        this.appearanceCard()
        this.dataCard(this.statPages, this.statFiles, this.statInbox, this.statWords)
        this.aboutCard(this.version)
        Column().height(24)
      }
      .width('100%')
      .padding({ left: S.lg, right: S.lg, top: S.lg })
    }
    .width('100%')
    .height('100%')
    .scrollBar(BarState.Off)
  }

  @Builder
  accountCard(): void {
    EngramPanel({ pad: 16 }) {
      Column({ space: 12 }) {
        Row({ space: 10 }) {
          Row() {
            AppIcon({
              name: this.mode === 'local' ? 'lock' : 'server',
              iconSize: 19,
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
          this.dataRow('运行形态', 'HarmonyOS NEXT · ArkUI 原生')
          this.dataRow('数据模型', 'Markdown 事实源 + SQLite 索引')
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
