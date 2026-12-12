import { AppIcon } from './AppIcon';
import { FS, R, S, T } from '../theme/Tokens';

/** 轻提示：AppRoot 统一渲染，页面只调用 UI.toast。 */
export class UI {
  static toast(text: string): void {
    const id = Date.now();
    AppStorage.setOrCreate('toast', text);
    AppStorage.setOrCreate('toastId', id);
    setTimeout((): void => {
      if (AppStorage.get<number>('toastId') === id) {
        AppStorage.setOrCreate('toast', '');
      }
    }, 2600);
  }

  static confirmSheet(title: string, message: string): void {
    AppStorage.setOrCreate('confirmTitle', title);
    AppStorage.setOrCreate('confirmMessage', message);
    AppStorage.setOrCreate('confirmOpen', true);
  }
}

export enum ButtonKind {
  Primary = 'primary',
  Secondary = 'secondary',
  Ghost = 'ghost',
  Danger = 'danger'
}

@Component
export struct AppButton {
  @Prop label: string = '';
  @Prop kind: string = 'secondary';
  @Prop icon: string = '';
  @Prop disabled: boolean = false;
  @Prop wide: boolean = false;
  @StorageProp('dark') dark: boolean = false;
  onTap: () => void = (): void => {};

  build() {
    Row({ space: 6 }) {
      if (this.icon !== '') {
        AppIcon({
          name: this.icon,
          iconSize: 16,
          color: this.kind === 'primary' ? T.onAction(this.dark) : T.ink(this.dark),
          weight: 1.8
        })
      }
      Text(this.label)
        .fontSize(FS.body)
        .fontWeight(600)
        .fontColor(this.kind === 'primary' ? T.onAction(this.dark) : (this.kind === 'danger' ? T.danger(this.dark) : T.ink(this.dark)))
        .maxLines(1)
    }
    .justifyContent(FlexAlign.Center)
    .height(38)
    .padding({ left: 14, right: 14 })
    .backgroundColor(this.kind === 'primary' ? T.action(this.dark)
      : (this.kind === 'danger' ? T.dangerSoft(this.dark)
        : (this.kind === 'ghost' ? 'rgba(0,0,0,0)' : T.pane(this.dark))))
    .borderRadius(R.control)
    .border({
      width: this.kind === 'primary' || this.kind === 'ghost' ? 0 : 1,
      color: this.kind === 'danger' ? T.dangerSoft(this.dark) : T.rule(this.dark)
    })
    .opacity(this.disabled ? 0.45 : 1)
    .width(this.wide ? '100%' : undefined)
    .onClick((): void => {
      if (!this.disabled) this.onTap();
    })
  }
}

@Component
export struct AppInput {
  @Prop placeholder: string = '';
  @Prop value: string = '';
  @Prop password: boolean = false;
  @Prop multiline: boolean = false;
  @Prop rows: number = 4;
  @StorageProp('dark') dark: boolean = false;
  onChange: (value: string) => void = (): void => {};

  build() {
    if (this.multiline) {
      TextArea({ placeholder: this.placeholder, text: this.value })
        .fontSize(FS.body)
        .fontColor(T.ink(this.dark))
        .placeholderColor(T.ink3(this.dark))
        .caretColor(T.clay(this.dark))
        .backgroundColor(T.composer(this.dark))
        .borderRadius(R.control)
        .border({ width: 1, color: T.rule(this.dark) })
        .padding(S.md)
        .height(this.rows * 24)
        .onChange((value: string): void => this.onChange(value))
    } else {
      TextInput({ placeholder: this.placeholder, text: this.value })
        .type(this.password ? InputType.Password : InputType.Normal)
        .fontSize(FS.body)
        .fontColor(T.ink(this.dark))
        .placeholderColor(T.ink3(this.dark))
        .caretColor(T.clay(this.dark))
        .backgroundColor(T.composer(this.dark))
        .borderRadius(R.control)
        .border({ width: 1, color: T.rule(this.dark) })
        .padding({ left: S.md, right: S.md })
        .height(40)
        .onChange((value: string): void => this.onChange(value))
    }
  }
}

@Component
export struct EngramPanel {
  @Prop pad: number = 14;
  @StorageProp('dark') dark: boolean = false;
  @BuilderParam content: () => void = this.empty;

  @Builder
  empty(): void {
  }

  build() {
    Column() {
      this.content()
    }
    .padding(this.pad)
    .backgroundColor(T.pane(this.dark))
    .borderRadius(R.card)
    .border({ width: 1, color: T.rule(this.dark) })
    .width('100%')
  }
}

@Component
export struct SectionLabel {
  @Prop text: string = '';
  @StorageProp('dark') dark: boolean = false;

  build() {
    Text(this.text)
      .fontSize(FS.caption)
      .fontWeight(650)
      .letterSpacing(1.6)
      .textCase(TextCase.UpperCase)
      .fontColor(T.ink3(this.dark))
      .padding({ left: 2, top: 2, bottom: 6 })
  }
}

@Component
export struct Chip {
  @Prop text: string = '';
  @Prop tone: string = 'slate';
  @StorageProp('dark') dark: boolean = false;

  build() {
    Text(this.text)
      .fontSize(FS.caption)
      .fontWeight(600)
      .fontColor(this.tone === 'clay' ? T.clayDeep(this.dark)
        : (this.tone === 'pine' ? T.pine(this.dark) : T.slate(this.dark)))
      .backgroundColor(this.tone === 'clay' ? T.claySoft(this.dark)
        : (this.tone === 'pine' ? T.pineSoft(this.dark) : T.slateSoft(this.dark)))
      .borderRadius(R.pill)
      .padding({ left: 8, right: 8, top: 2, bottom: 2 })
  }
}

@Component
export struct EmptyState {
  @Prop icon: string = 'inbox';
  @Prop title: string = '';
  @Prop detail: string = '';
  @StorageProp('dark') dark: boolean = false;

  build() {
    Column({ space: 10 }) {
      AppIcon({ name: this.icon, iconSize: 34, color: T.ink3(this.dark), weight: 1.5 })
      Text(this.title)
        .fontSize(FS.bodyLg)
        .fontWeight(600)
        .fontColor(T.ink(this.dark))
      if (this.detail !== '') {
        Text(this.detail)
          .fontSize(FS.small)
          .fontColor(T.ink3(this.dark))
          .textAlign(TextAlign.Center)
          .maxLines(3)
      }
    }
    .width('100%')
    .padding({ top: 42, bottom: 42, left: 24, right: 24 })
    .justifyContent(FlexAlign.Center)
  }
}

@Component
export struct DividerLine {
  @StorageProp('dark') dark: boolean = false;

  build() {
    Divider()
      .color(T.rule(this.dark))
      .strokeWidth(1)
      .margin({ top: S.sm, bottom: S.sm })
  }
}

@Component
export struct LoadingRow {
  @Prop text: string = '加载中…';
  @StorageProp('dark') dark: boolean = false;

  build() {
    Row({ space: 10 }) {
      LoadingProgress()
        .width(20)
        .height(20)
        .color(T.clay(this.dark))
      Text(this.text)
        .fontSize(FS.small)
        .fontColor(T.ink3(this.dark))
    }
    .width('100%')
    .padding({ top: S.xl, bottom: S.xl })
    .justifyContent(FlexAlign.Center)
  }
}
