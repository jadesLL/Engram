import { AppIcon } from '../components/AppIcon';
import { AppButton, EmptyState, LoadingRow } from '../components/Ui';
import { Nav } from '../app/Nav';
import { Repo } from '../data/Repo';
import { SearchHit } from '../data/Models';
import { FS, R, S, T } from '../theme/Tokens';

@Component
export struct SearchView {
  @StorageProp('dark') dark: boolean = false;
  @State query: string = '';
  @State hits: SearchHit[] = [];
  @State loading: boolean = false;
  @State searched: boolean = false;
  @State error: string = '';
  @State scope: string = 'all';

  aboutToAppear(): void {
    const initial = AppStorage.get<string>('searchQuery');
    if (initial !== undefined && initial.trim() !== '') {
      this.query = initial.trim();
      AppStorage.setOrCreate('searchQuery', '');
      void this.run();
    }
  }

  build() {
    Column() {
      Row({ space: 8 }) {
        AppIcon({ name: 'search', iconSize: 19, color: T.ink3(this.dark) })
        TextInput({ placeholder: '搜索标题、正文、资料名…', text: this.query })
          .fontSize(FS.body)
          .fontColor(T.ink(this.dark))
          .placeholderColor(T.ink3(this.dark))
          .caretColor(T.clay(this.dark))
          .backgroundColor('rgba(0,0,0,0)')
          .padding(0)
          .layoutWeight(1)
          .height(40)
          .enterKeyType(EnterKeyType.Search)
          .onChange((value: string): void => { this.query = value; })
          .onSubmit((): void => { void this.run(); })
        if (this.query !== '') {
          Row() {
            AppIcon({ name: 'close', iconSize: 15, color: T.ink3(this.dark) })
          }
          .width(28).height(28)
          .justifyContent(FlexAlign.Center)
          .onClick((): void => {
            this.query = '';
            this.hits = [];
            this.searched = false;
          })
        }
      }
      .padding({ left: 12, right: 8 })
      .backgroundColor(T.composer(this.dark))
      .borderRadius(R.card)
      .border({ width: 1, color: T.rule(this.dark) })
      .width('100%')
      .margin({ left: S.lg, right: S.lg, top: S.lg })
      .alignSelf(ItemAlign.Start)

      Row({ space: 6 }) {
        this.scopeChip('all', '全部')
        this.scopeChip('page', '页面')
        this.scopeChip('file', '原始资料')
      }
      .padding({ left: S.lg, right: S.lg, top: 10 })
      .width('100%')

      if (this.loading) {
        LoadingRow({ text: '正在检索…' })
      } else if (this.error !== '') {
        Text(this.error).fontSize(FS.small).fontColor(T.danger(this.dark)).padding(S.lg)
      } else if (!this.searched) {
        EmptyState({
          icon: 'search',
          title: '全库检索',
          detail: '页面正文、原始资料与文件名都会参与匹配。'
        })
      } else if (this.filteredHits().length === 0) {
        EmptyState({ icon: 'search', title: '没有匹配结果', detail: '换个关键词或切换范围试试。' })
      } else {
        Text(this.filteredHits().length.toString() + ' 条结果')
          .fontSize(FS.caption)
          .fontColor(T.ink3(this.dark))
          .width('100%')
          .padding({ left: S.lg + 4, top: S.md, bottom: 6 })
        Scroll() {
          Column() {
            ForEach(this.filteredHits(), (hit: SearchHit, index: number) => {
              Column() {
                Row({ space: 10 }) {
                  AppIcon({
                    name: hit.type === 'page' ? 'book' : 'file',
                    iconSize: 17,
                    color: hit.type === 'page' ? T.clay(this.dark) : T.ink3(this.dark),
                    weight: 1.6
                  })
                  Column({ space: 3 }) {
                    Text(hit.title)
                      .fontSize(FS.body)
                      .fontWeight(600)
                      .fontColor(T.ink(this.dark))
                      .maxLines(1)
                      .textOverflow({ overflow: TextOverflow.Ellipsis })
                      .width('100%')
                    if (hit.snippet !== '') {
                      Text(hit.snippet)
                        .fontSize(FS.small)
                        .fontColor(T.ink2(this.dark))
                        .lineHeight(19)
                        .maxLines(2)
                        .textOverflow({ overflow: TextOverflow.Ellipsis })
                        .width('100%')
                    }
                    Text(hit.path)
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
                .padding({ left: 12, right: 10, top: 10, bottom: 10 })
                .onClick((): void => {
                  if (hit.type === 'page') Nav.openPage(hit.id);
                  else Nav.go('reader-file', hit.path);
                })
                if (index < this.filteredHits().length - 1) {
                  Divider().color(T.rule(this.dark)).strokeWidth(1).margin({ left: 38 })
                }
              }
            }, (hit: SearchHit): string => hit.type + ':' + hit.id)
          }
          .backgroundColor(T.pane(this.dark))
          .borderRadius(R.card)
          .border({ width: 1, color: T.rule(this.dark) })
          .margin({ left: S.lg, right: S.lg, bottom: S.xl })
        }
        .layoutWeight(1)
        .scrollBar(BarState.Off)
        .width('100%')
      }
    }
    .width('100%')
    .height('100%')
    .alignItems(HorizontalAlign.Start)
  }

  private filteredHits(): SearchHit[] {
    if (this.scope === 'all') return this.hits;
    return this.hits.filter((hit: SearchHit): boolean => hit.type === this.scope);
  }

  @Builder
  scopeChip(key: string, label: string): void {
    Text(label)
      .fontSize(FS.caption)
      .fontWeight(this.scope === key ? 650 : 500)
      .fontColor(this.scope === key ? T.ink(this.dark) : T.ink3(this.dark))
      .backgroundColor(this.scope === key ? T.pane(this.dark) : T.track(this.dark))
      .borderRadius(R.pill)
      .padding({ left: 10, right: 10, top: 4, bottom: 4 })
      .onClick((): void => { this.scope = key; })
  }

  private async run(): Promise<void> {
    const q = this.query.trim();
    if (q === '') return;
    this.loading = true;
    this.error = '';
    this.searched = true;
    try {
      this.hits = await Repo.search(q);
    } catch (e) {
      this.error = e instanceof Error ? e.message : '搜索失败';
    } finally {
      this.loading = false;
    }
  }
}
