import { AppButton, AppInput, UI } from './Ui';
import { Repo } from '../data/Repo';
import { PageMeta } from '../data/Models';
import { FS, R, S, T } from '../theme/Tokens';

interface TypeOption {
  key: string;
  label: string;
  dir: string;
}

const TYPE_OPTIONS: TypeOption[] = [
  { key: 'concept', label: '概念', dir: 'Wiki/概念' },
  { key: 'entity', label: '实体', dir: 'Wiki/实体' },
  { key: 'note', label: '笔记', dir: 'Wiki' },
  { key: 'query', label: '查询', dir: 'Wiki/查询' }
];

@Component
export struct NewPageOverlay {
  @StorageProp('dark') dark: boolean = false;
  @State title: string = '';
  @State type: string = 'concept';
  @State busy: boolean = false;
  @State error: string = '';
  onClose: () => void = (): void => {};
  onCreated: (meta: PageMeta) => void = (): void => {};

  build() {
    Stack({ alignContent: Alignment.Bottom }) {
      Column()
        .width('100%')
        .height('100%')
        .backgroundColor('rgba(20,20,19,0.42)')
        .onClick((): void => this.onClose())

      Column({ space: 14 }) {
        Row() {
          Text('新建页面')
            .fontSize(FS.title)
            .fontWeight(650)
            .fontColor(T.ink(this.dark))
            .layoutWeight(1)
          Text('取消')
            .fontSize(FS.body)
            .fontColor(T.ink3(this.dark))
            .padding(6)
            .onClick((): void => this.onClose())
        }
        .width('100%')

        AppInput({
          placeholder: '页面标题',
          value: this.title,
          onChange: (value: string): void => { this.title = value; }
        })

        Row({ space: 8 }) {
          ForEach(TYPE_OPTIONS, (opt: TypeOption) => {
            Text(opt.label)
              .fontSize(FS.small)
              .fontWeight(this.type === opt.key ? 650 : 500)
              .fontColor(this.type === opt.key ? T.clayDeep(this.dark) : T.ink3(this.dark))
              .backgroundColor(this.type === opt.key ? T.claySoft(this.dark) : T.track(this.dark))
              .borderRadius(R.pill)
              .padding({ left: 12, right: 12, top: 6, bottom: 6 })
              .onClick((): void => { this.type = opt.key; })
          }, (opt: TypeOption): string => opt.key)
        }
        .width('100%')

        if (this.error !== '') {
          Text(this.error).fontSize(FS.small).fontColor(T.danger(this.dark)).width('100%')
        }

        AppButton({
          label: '创建',
          kind: 'primary',
          wide: true,
          disabled: this.busy,
          onTap: (): void => { void this.submit(); }
        })
      }
      .alignItems(HorizontalAlign.Start)
      .padding({ left: 20, right: 20, top: 18, bottom: 26 })
      .backgroundColor(T.pane(this.dark))
      .borderRadius({ topLeft: 22, topRight: 22 })
      .border({ width: 1, color: T.rule(this.dark) })
      .width('100%')
    }
    .width('100%')
    .height('100%')
  }

  private async submit(): Promise<void> {
    if (this.title.trim() === '') {
      this.error = '请填写标题';
      return;
    }
    this.busy = true;
    this.error = '';
    const opt = TYPE_OPTIONS.find((item: TypeOption): boolean => item.key === this.type);
    try {
      const meta = await Repo.createPage(opt === undefined ? 'Wiki/概念' : opt.dir, this.title.trim(),
        this.type === 'query' ? 'note' : this.type);
      this.onCreated(meta);
      this.onClose();
      UI.toast('已创建「' + meta.title + '」');
    } catch (error) {
      this.error = error instanceof Error ? error.message : '创建失败';
    } finally {
      this.busy = false;
    }
  }
}
