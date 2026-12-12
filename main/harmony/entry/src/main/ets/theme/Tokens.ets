/**
 * Engram 设计令牌（鸿蒙端）
 *
 * 单一来源：web/src/styles/claude-code.css 的 --cc-* 令牌。
 * 暖纸底 + 墨色文字 + 陶土点缀 + 松针绿成功色；深色档只换 --cc-* 那一组。
 * 这里不引入新的色值语义；新增颜色先回 Web 主题加令牌，再同步到这里。
 */
export class T {
  // —— 画布与面板 ——
  static canvas(dark: boolean): string {
    return dark ? '#141413' : '#F7F5EF';
  }

  static pane(dark: boolean): string {
    return dark ? '#191817' : '#FBFAF6';
  }

  static composer(dark: boolean): string {
    return dark ? '#1D1C1A' : '#FFFDF8';
  }

  static track(dark: boolean): string {
    return dark ? '#262420' : '#ECE7D9';
  }

  static hover(dark: boolean): string {
    return dark ? 'rgba(255,246,228,0.055)' : 'rgba(122,106,78,0.07)';
  }

  // —— 文字 ——
  static ink(dark: boolean): string {
    return dark ? '#E9E5DA' : '#1F1E1B';
  }

  static ink2(dark: boolean): string {
    return dark ? '#B3ADA0' : '#565247';
  }

  static ink3(dark: boolean): string {
    return dark ? '#837D71' : '#736E60';
  }

  static muted(dark: boolean): string {
    return dark ? '#8A8478' : '#6F6A5F';
  }

  // —— 线条 ——
  static rule(dark: boolean): string {
    return dark ? '#2B2925' : '#E3DFD2';
  }

  static rule2(dark: boolean): string {
    return dark ? '#3B3830' : '#D2CCBA';
  }

  // —— 点缀与语义 ——
  static clay(dark: boolean): string {
    return dark ? '#E08A6A' : '#D97757';
  }

  static clayDeep(dark: boolean): string {
    return dark ? '#F0A184' : '#AD4A27';
  }

  static claySoft(dark: boolean): string {
    return dark ? 'rgba(217,119,87,0.16)' : 'rgba(217,119,87,0.11)';
  }

  static pine(dark: boolean): string {
    return dark ? '#7FAE8C' : '#33694D';
  }

  static pineSoft(dark: boolean): string {
    return dark ? 'rgba(127,174,140,0.16)' : 'rgba(51,105,77,0.10)';
  }

  static slate(dark: boolean): string {
    return dark ? '#8E9AA6' : '#5A6570';
  }

  static slateSoft(dark: boolean): string {
    return dark ? 'rgba(142,154,166,0.16)' : 'rgba(90,101,112,0.14)';
  }

  static danger(dark: boolean): string {
    return dark ? '#F07167' : '#C42B1C';
  }

  static dangerSoft(dark: boolean): string {
    return dark ? 'rgba(240,113,103,0.16)' : 'rgba(196,43,28,0.08)';
  }

  static warn(dark: boolean): string {
    return dark ? '#E5B545' : '#8A5200';
  }

  static warnSoft(dark: boolean): string {
    return dark ? 'rgba(229,181,69,0.16)' : 'rgba(157,93,0,0.10)';
  }

  // —— 墨色主操作（确认 / 保存 / 提交） ——
  static action(dark: boolean): string {
    return dark ? '#E9E5DA' : '#1F1E1B';
  }

  static onAction(dark: boolean): string {
    return dark ? '#141413' : '#FFFDF8';
  }

  static actionHover(dark: boolean): string {
    return dark ? '#F5F1E7' : '#35322B';
  }

  static actionPressed(dark: boolean): string {
    return dark ? '#D8D3C6' : '#131210';
  }

  // —— 内容类型徽标 ——
  static badgeColor(kind: string, dark: boolean): string {
    if (kind === 'idea') return dark ? '#E5B545' : '#A15C07';
    if (kind === 'concept') return dark ? '#8CA8FF' : '#2E4CB8';
    if (kind === 'entity') return T.pine(dark);
    return T.slate(dark);
  }

  static badgeSoft(kind: string, dark: boolean): string {
    if (kind === 'idea') return dark ? 'rgba(229,181,69,0.16)' : '#FBF0DD';
    if (kind === 'concept') return dark ? 'rgba(124,156,245,0.18)' : '#E9EFFF';
    if (kind === 'entity') return T.pineSoft(dark);
    return T.slateSoft(dark);
  }

  static fileColor(ext: string, dark: boolean): string {
    const e = ext.toLowerCase();
    if (e === 'md' || e === 'markdown') return dark ? '#B9AEDB' : '#756AA6';
    if (e === 'doc' || e === 'docx') return dark ? '#8DB6E0' : '#356CA5';
    if (e === 'xls' || e === 'xlsx' || e === 'csv') return dark ? '#7FC49A' : '#2F8255';
    if (e === 'ppt' || e === 'pptx') return dark ? '#E3A180' : '#B9653E';
    if (e === 'pdf') return dark ? '#E58C8C' : '#BF4B4B';
    return T.ink3(dark);
  }
}

/** 字号（vp）。对齐 Web：caption 11 / small 12 / body 14 / title 17 / headline 22。 */
export class FS {
  static caption: number = 11;
  static small: number = 12;
  static body: number = 14;
  static bodyLg: number = 15;
  static title: number = 17;
  static headline: number = 22;
  static display: number = 28;
}

/** 圆角与间距。面板 10，控件 8，胶囊 999。 */
export class R {
  static card: number = 10;
  static control: number = 8;
  static pill: number = 999;
  static sheet: number = 20;
}

export class S {
  static xs: number = 4;
  static sm: number = 8;
  static md: number = 12;
  static lg: number = 16;
  static xl: number = 24;
  static xxl: number = 32;
}

/** 壳层断点：与 Web windowSizeClass 的 600 / 840 保持一致。 */
export class BP {
  static medium: number = 600;
  static expanded: number = 840;
}

export class FONT {
  static mono: string = 'HarmonyOS Sans SC';
  static display: string = 'HarmonyOS Sans SC';
}

/** 常用透明色。 */
export const TRANSPARENT: string = 'rgba(0,0,0,0)';
