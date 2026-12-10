import { AppButton, AppInput, LoadingRow, UI } from '../components/Ui';
import { Nav } from '../app/Nav';
import { Repo } from '../data/Repo';
import { PageDetail } from '../data/Models';
import { FS, R, S, T } from '../theme/Tokens';

@Component
export struct EditorView {
  @Prop pageId: string = '';
  @StorageProp('dark') dark: boolean = false;
  @State detail: PageDetail | null = null;
  @State title: string = '';
  @State content: string = '';
  @State loading: boolean = true;
  @State saving: boolean = false;
  @State dirty: boolean = false;
  @State error: string = '';

  aboutToAppear(): void {
    void this.load();
  }

  async load(): Promise<void> {
    this.loading = true;
    this.error = '';
    try {
      const detail = await Repo.page(this.pageId);
      this.detail = detail;
      this.title = detail.meta.title;
      this.content = detail.content;
    } catch (e) {
      this.error = e instanceof Error ? e.message : '页面加载失败';
    } finally {
      this.loading = false;
    }
  }

  build() {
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
                this.dirty = this.detail !== null && value !== this.detail.meta.title;
              }
            })
          }
          .layoutWeight(1)
          AppButton({
            label: this.saving ? '保存中…' : '保存',
            kind: 'primary',
            disabled: this.saving,
            onTap: (): void => { void this.save(); }
          })
        }
        .width('100%')
        .padding({ left: S.md, right: S.md, top: S.sm, bottom: S.sm })

        Row({ space: 10 }) {
          Text(this.detail.meta.path)
            .fontSize(FS.caption).fontColor(T.ink3(this.dark)).layoutWeight(1)
            .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis })
          Text(this.countWords(this.content).toString() + ' 字')
            .fontSize(FS.caption).fontColor(T.ink3(this.dark))
          if (this.dirty) {
            Text('未保存')
              .fontSize(FS.caption).fontColor(T.clayDeep(this.dark))
          }
        }
        .width('100%')
        .padding({ left: S.md, right: S.md, bottom: 6 })

        Divider().color(T.rule(this.dark)).strokeWidth(1)

        TextArea({ placeholder: '开始写…', text: this.content })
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
            const original = this.detail === null ? '' : this.detail.content;
            this.dirty = value !== original || this.title !== (this.detail === null ? '' : this.detail.meta.title);
          })
      }
    }
    .width('100%')
    .height('100%')
    .backgroundColor(T.canvas(this.dark))
  }

  private async save(): Promise<void> {
    if (this.detail === null || this.saving) return;
    if (this.title.trim() === '') {
      UI.toast('标题不能为空');
      return;
    }
    this.saving = true;
    try {
      const meta = await Repo.savePage(this.pageId, this.title, this.content);
      this.title = meta.title;
      this.dirty = false;
      UI.toast('已保存');
      Nav.back();
    } catch (e) {
      UI.toast(e instanceof Error ? e.message : '保存失败');
    } finally {
      this.saving = false;
    }
  }

  private countWords(text: string): number {
    const cjk = text.match(/[\u3400-\u9fff]/g);
    const cjkCount = cjk === null ? 0 : cjk.length;
    const latin = text.replace(/[\u3400-\u9fff]/g, ' ').split(/\s+/)
      .filter((v: string): boolean => v !== '').length;
    return cjkCount + latin;
  }
}
