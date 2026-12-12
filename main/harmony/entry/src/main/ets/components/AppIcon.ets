/**
 * Engram 线性图标（24×24 viewBox，1.7 描边）。
 * 单一来源：web/src/components/Icon.vue；新增图标先补 Web 再同步这里。
 * 用 Path commands 绘制，避免为每枚图标引一份位图，也不依赖第三方图标库。
 */
export class IconPath {
  static of(name: string): string {
    switch (name) {
      case 'home':
        return 'M4 10.8 L12 4 L20 10.8 L20 19 A1 1 0 0 1 19 20 L14.5 20 L14.5 14.5 L9.5 14.5 L9.5 20 L5 20 A1 1 0 0 1 4 19 Z';
      case 'book':
        return 'M4 5.5 A1.5 1.5 0 0 1 5.5 4 L11 4 L11 20 L5.5 20 A1.5 1.5 0 0 1 4 18.5 Z M20 5.5 A1.5 1.5 0 0 0 18.5 4 L13 4 L13 20 L18.5 20 A1.5 1.5 0 0 0 20 18.5 Z';
      case 'inbox':
        return 'M4 13 L8 13 L9.5 16 L14.5 16 L16 13 L20 13 M4 13 L6.2 5.6 A2 2 0 0 1 8.1 4 L15.9 4 A2 2 0 0 1 17.8 5.6 L20 13 L20 18 A2 2 0 0 1 18 20 L6 20 A2 2 0 0 1 4 18 Z';
      case 'search':
        return 'M10.5 4 A6.5 6.5 0 1 0 10.5 17 A6.5 6.5 0 0 0 10.5 4 Z M15.2 15.2 L20 20';
      case 'agent':
      case 'sparkles':
        return 'M12 3 L13.8 8.2 L19 10 L13.8 11.8 L12 17 L10.2 11.8 L5 10 L10.2 8.2 Z M18 15.5 L18.8 17.7 L21 18.5 L18.8 19.3 L18 21.5 L17.2 19.3 L15 18.5 L17.2 17.7 Z';
      case 'settings':
        return 'M12 9 A3 3 0 1 0 12 15 A3 3 0 0 0 12 9 Z M19.4 13.5 A7.7 7.7 0 0 0 19.4 10.5 L21 9 L19 6 L16.6 7 A8 8 0 0 0 14 5.5 L13.6 3 L10.4 3 L10 5.5 A8 8 0 0 0 7.4 7 L5 6 L3 9 L4.6 10.5 A7.7 7.7 0 0 0 4.6 13.5 L3 15 L5 18 L7.4 17 A8 8 0 0 0 10 18.5 L10.4 21 L13.6 21 L14 18.5 A8 8 0 0 0 16.6 17 L19 18 L21 15 Z';
      case 'plus':
        return 'M12 5 L12 19 M5 12 L19 12';
      case 'minus':
        return 'M5 12 L19 12';
      case 'close':
        return 'M6 6 L18 18 M18 6 L6 18';
      case 'check':
        return 'M5 13 L9 17 L19 7';
      case 'arrow-left':
        return 'M15 5 L8 12 L15 19';
      case 'arrow-right':
        return 'M9 5 L16 12 L9 19';
      case 'chevron-right':
        return 'M9 5 L16 12 L9 19';
      case 'chevron-left':
        return 'M15 5 L8 12 L15 19';
      case 'chevron-down':
        return 'M5 9 L12 16 L19 9';
      case 'chevron-up':
        return 'M5 15 L12 8 L19 15';
      case 'more':
        return 'M5 12 L5.01 12 M12 12 L12.01 12 M19 12 L19.01 12';
      case 'sync':
      case 'refresh':
        return 'M20 12 A8 8 0 0 1 6.3 17.6 M4 12 A8 8 0 0 1 17.7 6.4 M20 5 L20 10 L15 10 M4 19 L4 14 L9 14';
      case 'moon':
        return 'M20 14.5 A8.5 8.5 0 0 1 9.5 4 A8.5 8.5 0 1 0 20 14.5 Z';
      case 'sun':
        return 'M12 7 A5 5 0 1 0 12 17 A5 5 0 0 0 12 7 Z M12 2 L12 4 M12 20 L12 22 M4.2 4.2 L5.6 5.6 M18.4 18.4 L19.8 19.8 M2 12 L4 12 M20 12 L22 12 M4.2 19.8 L5.6 18.4 M18.4 5.6 L19.8 4.2';
      case 'user':
        return 'M12 12 A4 4 0 1 0 12 4 A4 4 0 0 0 12 12 Z M4 21 A8 8 0 0 1 20 21';
      case 'logout':
        return 'M9 5 L5 5 A1 1 0 0 0 4 6 L4 18 A1 1 0 0 0 5 19 L9 19 M14 8 L18 12 L14 16 M18 12 L9 12';
      case 'link':
        return 'M10 13 A5 5 0 0 0 17.5 13.5 L19.5 11.5 A5 5 0 0 0 12.5 4.5 L11 6 M14 11 A5 5 0 0 0 6.5 10.5 L4.5 12.5 A5 5 0 0 0 11.5 19.5 L13 18';
      case 'folder':
        return 'M3 7 A2 2 0 0 1 5 5 L9 5 L11 7 L19 7 A2 2 0 0 1 21 9 L21 17 A2 2 0 0 1 19 19 L5 19 A2 2 0 0 1 3 17 Z';
      case 'file':
        return 'M6 3 L14 3 L18 7 L18 21 L6 21 Z M14 3 L14 8 L18 8';
      case 'doc':
        return 'M6 3 L14 3 L18 7 L18 21 L6 21 Z M14 3 L14 8 L18 8 M9 12 L15 12 M9 16 L15 16';
      case 'note':
        return 'M5 4 L19 4 L19 20 L5 20 Z M8 8 L16 8 M8 12 L16 12 M8 16 L13 16';
      case 'attach':
        return 'm21.4 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48';
      case 'send':
        return 'M4 12 L20 5 L13 21 L10.5 14 Z';
      case 'trash':
        return 'M4 7 L20 7 M9 7 L9 4 L15 4 L15 7 M6 7 L7 21 L17 21 L18 7 M10 11 L10 17 M14 11 L14 17';
      case 'edit':
        return 'M4 20 L8 20 L20 8 L16 4 L4 16 Z M13.5 6.5 L17.5 10.5';
      case 'graph':
        return 'M6 7 A2 2 0 1 0 6 3 A2 2 0 0 0 6 7 Z M18 13 A2 2 0 1 0 18 9 A2 2 0 0 0 18 13 Z M8 18 A2 2 0 1 0 8 14 A2 2 0 0 0 8 18 Z M8 7 L16 10 M8 14 L16 11 M7 9 L7 12';
      case 'calendar':
        return 'M4 6 L20 6 L20 20 L4 20 Z M4 10 L20 10 M8 3 L8 7 M16 3 L16 7';
      case 'clock':
        return 'M12 4 A8 8 0 1 0 12 20 A8 8 0 0 0 12 4 Z M12 8 L12 12 L15 14';
      case 'filter':
        return 'M4 5 L20 5 L14 12 L14 18 L10 20 L10 12 Z';
      case 'pin':
        return 'M9 3 L15 3 L14 9 L18 13 L6 13 L10 9 Z M12 13 L12 21';
      case 'tag':
        return 'M4 12 L12 4 L20 4 L20 12 L12 20 Z M15 9 L15.01 9';
      case 'download':
        return 'M12 4 L12 14 M8 10 L12 14 L16 10 M5 19 L19 19';
      case 'upload':
        return 'M12 20 L12 10 M8 14 L12 10 L16 14 M5 5 L19 5';
      case 'wifi':
        return 'M3 9 A14 14 0 0 1 21 9 M6 12.5 A9 9 0 0 1 18 12.5 M9.5 16 A4.5 4.5 0 0 1 14.5 16 M12 20 L12.01 20';
      case 'server':
        return 'M4 4 L20 4 L20 10 L4 10 Z M4 14 L20 14 L20 20 L4 20 Z M8 7 L8.01 7 M8 17 L8.01 17';
      case 'list':
        return 'M8 6 L20 6 M8 12 L20 12 M8 18 L20 18 M4 6 L4.01 6 M4 12 L4.01 12 M4 18 L4.01 18';
      case 'grid':
        return 'M4 4 L10 4 L10 10 L4 10 Z M14 4 L20 4 L20 10 L14 10 Z M4 14 L10 14 L10 20 L4 20 Z M14 14 L20 14 L20 20 L14 20 Z';
      case 'eye':
        return 'M2 12 C5 7 8.5 5 12 5 C15.5 5 19 7 22 12 C19 17 15.5 19 12 19 C8.5 19 5 17 2 12 Z M12 9 A3 3 0 1 0 12 15 A3 3 0 0 0 12 9 Z';
      case 'bookmark':
        return 'M6 3 L18 3 L18 21 L12 16.5 L6 21 Z';
      case 'star':
        return 'M12 3 L14.8 8.7 L21 9.6 L16.5 14 L17.6 20.2 L12 17.2 L6.4 20.2 L7.5 14 L3 9.6 L9.2 8.7 Z';
      case 'flag':
        return 'M5 21 L5 4 L17 4 L14 8.5 L17 13 L5 13';
      case 'info':
        return 'M12 4 A8 8 0 1 0 12 20 A8 8 0 0 0 12 4 Z M12 11 L12 16 M12 8 L12.01 8';
      case 'warning':
        return 'M12 3 L22 20 L2 20 Z M12 9 L12 14 M12 17 L12.01 17';
      case 'copy':
        return 'M8 8 L20 8 L20 20 L8 20 Z M4 16 L4 4 L16 4';
      case 'external':
        return 'M14 4 L20 4 L20 10 M20 4 L11 13 M18 14 L18 20 L4 20 L4 6 L10 6';
      case 'history':
        return 'M4 12 A8 8 0 1 0 6.3 6.3 M4 4 L4 9 L9 9 M12 8 L12 12 L15 14';
      case 'lock':
        return 'M6 11 L18 11 L18 21 L6 21 Z M9 11 L9 7 C9 5.3 10.3 4 12 4 C13.7 4 15 5.3 15 7 L15 11 M12 15 L12 17';
      case 'scan':
        return 'M4 9 L4 4 L9 4 M15 4 L20 4 L20 9 M20 15 L20 20 L15 20 M9 20 L4 20 L4 15 M4 12 L20 12';
      case 'cloud':
        return 'M7 18 A4 4 0 0 1 7 10 A5.5 5.5 0 0 1 17.6 10.2 A3.9 3.9 0 0 1 17 18 Z';
      case 'inbox-arrow':
        return 'M4 13 L8 13 L9.5 16 L14.5 16 L16 13 L20 13 M4 13 L6.2 5.6 A2 2 0 0 1 8.1 4 L15.9 4 A2 2 0 0 1 17.8 5.6 L20 13 L20 18 A2 2 0 0 1 18 20 L6 20 A2 2 0 0 1 4 18 Z M12 7 L12 12 M9.5 9.5 L12 12 L14.5 9.5';
      default:
        return 'M6 3 L14 3 L18 7 L18 21 L6 21 Z M14 3 L14 8 L18 8';
    }
  }

  /**
   * HarmonyOS 7 / API 26 下 Shape.viewPort 对 Path 子节点缩放不稳定：
   * 24×24 的路径会按页面坐标直接绘制，图标变成黑块，甚至有条线穿出按钮
   * （首页截图里那条斜线就是 graph 图标）。这里把路径坐标直接缩放到目标尺寸，
   * 不再依赖 Shape/viewPort。
   */
  static scaled(name: string, size: number): string {
    const raw = IconPath.of(name);
    // Path.commands 的坐标单位是 px，而 iconSize 是 vp；必须先换成物理像素。
    const scale = vp2px(size) / 24;
    const tokens = raw.match(/[A-Za-z]|-?\d*\.?\d+/g);
    if (tokens === null) return raw;
    let out = '';
    let command = '';
    let arcIndex = 0;
    for (const token of tokens) {
      if (/^[A-Za-z]$/.test(token)) {
        command = token;
        arcIndex = 0;
        out += token;
        continue;
      }
      const value = Number(token);
      if (command === 'A' || command === 'a') {
        // A rx ry rotation large-arc-flag sweep-flag x y：只缩放 rx/ry/x/y
        if (arcIndex === 2 || arcIndex === 3 || arcIndex === 4) {
          out += ' ' + token;
        } else {
          out += ' ' + (value * scale).toFixed(4);
        }
        arcIndex = (arcIndex + 1) % 7;
      } else {
        out += ' ' + (value * scale).toFixed(4);
      }
    }
    return out;
  }
}

@Component
export struct AppIcon {
  @Prop name: string = 'file';
  @Prop iconSize: number = 22;
  @Prop color: string = '#565247';
  @Prop weight: number = 1.7;

  build() {
    Path()
      .commands(IconPath.scaled(this.name, this.iconSize))
      .width(this.iconSize)
      .height(this.iconSize)
      .fill(Color.Transparent)
      .fillOpacity(0)
      .stroke(this.color)
      .strokeWidth(this.weight * this.iconSize / 24)
      .strokeLineCap(LineCapStyle.Round)
      .strokeLineJoin(LineJoinStyle.Round)
  }
}
