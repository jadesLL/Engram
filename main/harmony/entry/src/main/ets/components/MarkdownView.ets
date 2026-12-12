import { FS, R, S, T } from '../theme/Tokens';

interface MdBlock {
  kind: string; // h1 h2 h3 paragraph quote bullet ordered code hr image table
  text: string;
  level: number;
  lang: string;
}

/** 轻量 Markdown 渲染：标题/段落/列表/引用/代码块/分隔线/图片占位。
 *  刻意不引第三方解析器：ArkUI 原生文本组件足够承载 Engram 的阅读场景，
 *  复杂语法（表格、脚注）先按纯文本显示，后续按需补齐。 */
export class MarkdownParser {
  static parse(source: string): MdBlock[] {
    const lines = source.replace(/\r\n/g, '\n').split('\n');
    const out: MdBlock[] = [];
    let i = 0;
    while (i < lines.length) {
      const raw = lines[i];
      const line = raw.trimEnd();
      if (line.trim() === '') {
        i += 1;
        continue;
      }
      if (line.startsWith('```')) {
        const lang = line.substring(3).trim();
        const body: string[] = [];
        i += 1;
        while (i < lines.length && !lines[i].trim().startsWith('```')) {
          body.push(lines[i]);
          i += 1;
        }
        i += 1;
        out.push({ kind: 'code', text: body.join('\n'), level: 0, lang: lang });
        continue;
      }
      if (line.startsWith('---') && line.trim() === '---') {
        out.push({ kind: 'hr', text: '', level: 0, lang: '' });
        i += 1;
        continue;
      }
      const heading = line.match(/^(#{1,6})\s+(.*)$/);
      if (heading !== null) {
        out.push({
          kind: 'h' + heading[1].length.toString(),
          text: heading[2],
          level: heading[1].length,
          lang: ''
        });
        i += 1;
        continue;
      }
      if (line.startsWith('>')) {
        const body: string[] = [];
        while (i < lines.length && lines[i].trim().startsWith('>')) {
          body.push(lines[i].trim().substring(1).trim());
          i += 1;
        }
        out.push({ kind: 'quote', text: body.join('\n'), level: 0, lang: '' });
        continue;
      }
      const bullet = line.match(/^\s*([-*+])\s+(.*)$/);
      if (bullet !== null) {
        out.push({ kind: 'bullet', text: bullet[2], level: Math.floor((line.length - line.trimStart().length) / 2), lang: '' });
        i += 1;
        continue;
      }
      const ordered = line.match(/^\s*(\d+)[.)]\s+(.*)$/);
      if (ordered !== null) {
        out.push({
          kind: 'ordered', text: ordered[2], level: 0,
          lang: ordered[1]
        });
        i += 1;
        continue;
      }
      const image = line.match(/^!\[([^\]]*)\]\(([^)]+)\)\s*$/);
      if (image !== null) {
        out.push({ kind: 'image', text: image[1] === '' ? image[2] : image[1], level: 0, lang: image[2] });
        i += 1;
        continue;
      }
      if (line.startsWith('|')) {
        const rows: string[] = [];
        while (i < lines.length && lines[i].trim().startsWith('|')) {
          if (!/^\|[\s:|-]+\|?$/.test(lines[i].trim())) rows.push(lines[i].trim());
          i += 1;
        }
        out.push({ kind: 'table', text: rows.join('\n'), level: 0, lang: '' });
        continue;
      }
      const para: string[] = [line];
      i += 1;
      while (i < lines.length) {
        const next = lines[i];
        if (next.trim() === '' || next.startsWith('#') || next.startsWith('```') ||
          next.startsWith('>') || next.startsWith('|') ||
          /^\s*([-*+]|\d+[.)])\s+/.test(next)) break;
        para.push(next.trim());
        i += 1;
      }
      out.push({ kind: 'paragraph', text: para.join('\n'), level: 0, lang: '' });
    }
    return out;
  }

  /** 去掉行内标记：加粗/斜体/行内代码/双链/链接，保留可读文字。 */
  static inline(text: string): string {
    let value = text;
    value = value.replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1');
    value = value.replace(/\[\[([^\]|]+)\|?([^\]]*)\]\]/g, (_m: string, a: string, b: string): string => b === '' ? a : b);
    value = value.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
    value = value.replace(/`([^`]+)`/g, '$1');
    value = value.replace(/\*\*([^*]+)\*\*/g, '$1');
    value = value.replace(/\*([^*]+)\*/g, '$1');
    value = value.replace(/~~([^~]+)~~/g, '$1');
    return value;
  }
}

@Component
export struct MarkdownView {
  @Prop content: string = '';
  @Prop textScale: number = 1;
  @StorageProp('dark') dark: boolean = false;

  build() {
    Column({ space: 10 }) {
      ForEach(MarkdownParser.parse(this.content), (block: MdBlock, index: number) => {
        if (block.kind === 'h1') {
          Text(MarkdownParser.inline(block.text))
            .fontSize(26 * this.textScale).fontWeight(650).fontColor(T.ink(this.dark))
            .lineHeight(34 * this.textScale).width('100%').margin({ top: index === 0 ? 0 : 12 })
        } else if (block.kind === 'h2') {
          Text(MarkdownParser.inline(block.text))
            .fontSize(21 * this.textScale).fontWeight(650).fontColor(T.ink(this.dark))
            .lineHeight(29 * this.textScale).width('100%').margin({ top: index === 0 ? 0 : 12 })
        } else if (block.kind === 'h3' || block.kind === 'h4' || block.kind === 'h5' || block.kind === 'h6') {
          Text(MarkdownParser.inline(block.text))
            .fontSize(17 * this.textScale).fontWeight(650).fontColor(T.ink(this.dark))
            .lineHeight(24 * this.textScale).width('100%').margin({ top: index === 0 ? 0 : 8 })
        } else if (block.kind === 'code') {
          Column({ space: 4 }) {
            if (block.lang !== '') {
              Text(block.lang)
                .fontSize(FS.caption).fontColor(T.ink3(this.dark)).letterSpacing(0.8)
            }
            Text(block.text)
              .fontSize(12.5 * this.textScale).fontColor(T.ink(this.dark)).fontFamily('monospace')
              .lineHeight(20 * this.textScale).width('100%').textAlign(TextAlign.Start)
          }
          .alignItems(HorizontalAlign.Start)
          .padding(S.md)
          .backgroundColor(T.track(this.dark))
          .borderRadius(R.control)
          .width('100%')
        } else if (block.kind === 'quote') {
          Row({ space: 10 }) {
            Column().width(2).height('100%').backgroundColor(T.rule2(this.dark)).borderRadius(1)
            Text(MarkdownParser.inline(block.text))
              .fontSize(FS.body * this.textScale).fontColor(T.ink2(this.dark)).lineHeight(23 * this.textScale)
              .layoutWeight(1)
          }
          .alignItems(VerticalAlign.Top)
          .padding({ left: 10, right: 8, top: 4, bottom: 4 })
          .width('100%')
        } else if (block.kind === 'bullet') {
          Row({ space: 8 }) {
            Text('•').fontSize(FS.body * this.textScale).fontColor(T.ink3(this.dark))
            Text(MarkdownParser.inline(block.text))
              .fontSize(FS.body * this.textScale).fontColor(T.ink(this.dark)).lineHeight(23 * this.textScale).layoutWeight(1)
          }
          .alignItems(VerticalAlign.Top)
          .padding({ left: 4 + block.level * 14 })
          .width('100%')
        } else if (block.kind === 'ordered') {
          Row({ space: 8 }) {
            Text(block.lang + '.').fontSize(FS.body * this.textScale).fontColor(T.ink3(this.dark))
            Text(MarkdownParser.inline(block.text))
              .fontSize(FS.body * this.textScale).fontColor(T.ink(this.dark)).lineHeight(23 * this.textScale).layoutWeight(1)
          }
          .alignItems(VerticalAlign.Top)
          .padding({ left: 4 })
          .width('100%')
        } else if (block.kind === 'image') {
          Row({ space: 8 }) {
            Text('[图片]').fontSize(FS.caption).fontColor(T.clayDeep(this.dark))
              .borderRadius(4).padding({ left: 5, right: 5, top: 1, bottom: 1 })
              .backgroundColor(T.claySoft(this.dark))
            Text(block.text).fontSize(FS.small).fontColor(T.ink3(this.dark)).layoutWeight(1).maxLines(2)
          }
          .width('100%')
          .padding({ top: 2, bottom: 2 })
        } else if (block.kind === 'table') {
          Text(block.text)
            .fontSize(12.5 * this.textScale).fontColor(T.ink2(this.dark)).fontFamily('monospace')
            .lineHeight(20 * this.textScale).width('100%')
        } else if (block.kind === 'hr') {
          Divider().color(T.rule(this.dark)).strokeWidth(1).margin({ top: 6, bottom: 6 })
        } else {
          Text(MarkdownParser.inline(block.text))
            .fontSize(FS.bodyLg * this.textScale)
            .fontColor(T.ink(this.dark))
            .lineHeight(26 * this.textScale)
            .width('100%')
        }
      }, (block: MdBlock, index: number): string => index.toString() + block.kind)
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
  }
}
