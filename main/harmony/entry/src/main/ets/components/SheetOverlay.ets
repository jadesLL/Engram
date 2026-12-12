import { AppIcon } from './AppIcon';
import { FS, R, S, T } from '../theme/Tokens';

/** 底部面板：与「新建页面」同一套交互（scrim 点击关闭、顶部圆角、可滚动内容）。 */
@Component
export struct SheetOverlay {
  @Prop title: string = '';
  @StorageProp('dark') dark: boolean = false;
  onClose: () => void = (): void => {};
  @BuilderParam content: () => void = this.empty;

  @Builder
  empty(): void {
  }

  build() {
    Stack({ alignContent: Alignment.Bottom }) {
      Column()
        .width('100%')
        .height('100%')
        .backgroundColor('rgba(20,20,19,0.42)')
        .onClick((): void => this.onClose())

      Column({ space: 8 }) {
        Row({ space: 8 }) {
          Text(this.title)
            .fontSize(FS.title)
            .fontWeight(650)
            .fontColor(T.ink(this.dark))
            .layoutWeight(1)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
          Row() {
            AppIcon({ name: 'close', iconSize: 17, color: T.ink3(this.dark) })
          }
          .width(32).height(32)
          .justifyContent(FlexAlign.Center)
          .borderRadius(7)
          .onClick((): void => this.onClose())
        }
        .width('100%')
        .padding({ bottom: 4 })

        Scroll() {
          Column({ space: 4 }) {
            this.content()
            Column().height(16)
          }
          .width('100%')
        }
        .constraintSize({ maxHeight: 520 })
        .align(Alignment.Top)
        .scrollBar(BarState.Off)
      }
      .padding({ left: 16, right: 16, top: 16, bottom: 8 })
      .backgroundColor(T.pane(this.dark))
      .borderRadius({ topLeft: R.sheet, topRight: R.sheet })
      .border({ width: 1, color: T.rule(this.dark) })
      .width('100%')
    }
    .width('100%')
    .height('100%')
  }
}

export interface SheetAction {
  icon: string;
  label: string;
  detail: string;
  danger: boolean;
  action: () => void;
}

@Component
export struct SheetActionRow {
  @Prop item: SheetAction;
  @StorageProp('dark') dark: boolean = false;

  build() {
    Row({ space: 10 }) {
      Row() {
        AppIcon({
          name: this.item.icon,
          iconSize: 18,
          color: this.item.danger ? T.danger(this.dark) : T.ink2(this.dark),
          weight: 1.7
        })
      }
      .width(32).height(32)
      .justifyContent(FlexAlign.Center)

      Column({ space: 2 }) {
        Text(this.item.label)
          .fontSize(FS.body)
          .fontWeight(600)
          .fontColor(this.item.danger ? T.danger(this.dark) : T.ink(this.dark))
        if (this.item.detail !== '') {
          Text(this.item.detail)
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
    .onClick((): void => this.item.action())
  }
}

export interface SegmentOption {
  key: string;
  label: string;
}

@Component
export struct SegmentedTabs {
  @Prop options: SegmentOption[] = [];
  @Prop active: string = '';
  @StorageProp('dark') dark: boolean = false;
  onSelect: (key: string) => void = (): void => {};

  build() {
    Row({ space: 2 }) {
      ForEach(this.options, (opt: SegmentOption) => {
        Text(opt.label)
          .fontSize(FS.small)
          .fontWeight(this.active === opt.key ? 650 : 500)
          .fontColor(this.active === opt.key ? T.ink(this.dark) : T.ink3(this.dark))
          .textAlign(TextAlign.Center)
          .layoutWeight(1)
          .height(30)
          .borderRadius(6)
          .backgroundColor(this.active === opt.key ? T.pane(this.dark) : 'rgba(0,0,0,0)')
          .onClick((): void => this.onSelect(opt.key))
      }, (opt: SegmentOption): string => opt.key)
    }
    .padding(3)
    .backgroundColor(T.track(this.dark))
    .borderRadius(R.control)
    .width('100%')
  }
}
