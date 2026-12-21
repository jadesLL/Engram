import mammoth from 'mammoth';

export interface DocxEmbeddedImage {
  buffer: Buffer;
  contentType: string;
  index: number;
}

export interface ExtractDocxOptions {
  /**
   * Word 内嵌图片回调：返回要写入 Markdown 的地址（例如 `/media/<id>/<file>`）；
   * 返回 null/空串则忽略该图。不传此回调时跳过图片，避免把巨大 base64 塞进文本。
   */
  onImage?: (image: DocxEmbeddedImage) => string | null;
}

export interface ExtractedDocx {
  text: string;
  warnings: string[];
}

function decodeEntities(value: string): string {
  return value
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : _;
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : _;
    });
}

function parseAttrs(rawTag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const body = rawTag.replace(/^<\s*\/?[^\s>]*/, '').replace(/\/?\s*>$/, '');
  const re = /([^\s=<>"'/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(body))) {
    const key = match[1].toLowerCase();
    const val = match[2] ?? match[3] ?? match[4] ?? '';
    if (!(key in attrs)) attrs[key] = decodeEntities(val);
  }
  return attrs;
}

function renderTable(rows: string[][]): string {
  if (!rows.length) return '';
  const columns = Math.max(...rows.map((r) => r.length));
  if (!columns) return '';
  const line = (row: string[]) =>
    '| ' +
    Array.from({ length: columns }, (_, i) => (row[i] || '').replace(/\|/g, '/').replace(/\s*\n\s*/g, ' ').trim()).join(' | ') +
    ' |';
  const header = line(rows[0]);
  const separator = '| ' + Array.from({ length: columns }, () => '---').join(' | ') + ' |';
  return [header, separator, ...rows.slice(1).map(line)].join('\n');
}

/**
 * 把 mammoth 产出的规整 HTML 转成结构完整的 Markdown：
 * - 表格保留行列与标准 `| --- |` 分隔行（单元格内的 `<p>` 折为空格，不再拆散表格）；
 * - 保留标题、有序/无序列表、引用块、代码块、粗体、链接与（可选的）内嵌图片。
 */
export function mammothHtmlToMarkdown(html: string): string {
  const blocks: string[] = [];
  let buffer = '';
  let headingLevel = 0;
  let quoteDepth = 0;
  let preDepth = 0;
  const listStack: Array<{ ordered: boolean; count: number }> = [];
  let listPrefix = '';
  let table: string[][] | null = null;
  let row: string[] | null = null;
  let cell: string | null = null;
  const linkStack: Array<{ start: number; href: string }> = [];

  const appendText = (text: string) => {
    if (cell !== null) cell += text;
    else buffer += text;
  };

  const flush = () => {
    if (cell !== null) {
      if (buffer.trim()) cell += (cell.trim() ? ' ' : '') + buffer.trim();
      buffer = '';
      return;
    }
    if (preDepth > 0) {
      const code = buffer.replace(/^\n+/, '').replace(/\s+$/, '');
      buffer = '';
      if (code) blocks.push('```\n' + code + '\n```');
      return;
    }
    const text = buffer
      .split('\n')
      .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim())
      .filter((line, idx, arr) => line !== '' || (idx > 0 && idx < arr.length - 1))
      .join('\n')
      .trim();
    buffer = '';
    if (!text) {
      headingLevel = 0;
      listPrefix = '';
      return;
    }
    let out = headingLevel ? '#'.repeat(Math.min(headingLevel, 6)) + ' ' + text : listPrefix + text;
    if (quoteDepth > 0) {
      const q = '> '.repeat(quoteDepth);
      out = out.split('\n').map((line) => q + line).join('\n');
    }
    blocks.push(out);
    headingLevel = 0;
    listPrefix = '';
  };

  const tokenRe = /<[^>]+>|[^<]+/g;
  for (const match of html.matchAll(tokenRe)) {
    const raw = match[0];
    if (!raw.startsWith('<')) {
      appendText(decodeEntities(raw));
      continue;
    }
    const tagMatch = /^<\s*(\/?)\s*([a-zA-Z0-9]+)/.exec(raw);
    if (!tagMatch) continue;
    const closing = Boolean(tagMatch[1]);
    const name = tagMatch[2].toLowerCase();

    if (/^h[1-6]$/.test(name)) {
      if (closing) flush();
      else {
        flush();
        headingLevel = Number(name[1]);
      }
      continue;
    }
    if (name === 'br') {
      if (cell !== null) cell += ' ';
      else buffer += '\n';
      continue;
    }
    if (name === 'img' && !closing) {
      const attrs = parseAttrs(raw);
      const src = (attrs.src || '').trim();
      const alt = (attrs.alt || '图片').replace(/[\[\]]/g, '').trim() || '图片';
      if (src && !/^data:/i.test(src)) {
        const md = `![${alt}](${src})`;
        if (cell !== null) cell += (cell.trim() ? ' ' : '') + md;
        else {
          if (buffer.trim()) flush();
          blocks.push(md);
        }
      }
      continue;
    }
    if (name === 'a') {
      if (!closing) {
        const href = (parseAttrs(raw).href || '').trim();
        linkStack.push({ start: cell !== null ? cell.length : buffer.length, href });
      } else {
        const link = linkStack.pop();
        if (link && /^https?:\/\//i.test(link.href)) {
          if (cell !== null && link.start <= cell.length) {
            const label: string = cell.slice(link.start).trim();
            if (label && !label.startsWith('[')) {
              cell = cell.slice(0, link.start) + `[${label}](${link.href})`;
            }
          } else if (cell === null && link.start <= buffer.length) {
            const label: string = buffer.slice(link.start).trim();
            if (label && !label.startsWith('[')) {
              buffer = buffer.slice(0, link.start) + `[${label}](${link.href})`;
            }
          }
        }
      }
      continue;
    }
    if (name === 'strong' || name === 'b') {
      if (preDepth === 0 && !headingLevel) appendText('**');
      continue;
    }
    if (name === 'code' && preDepth === 0) {
      appendText('`');
      continue;
    }
    if (name === 'pre') {
      if (closing) {
        flush();
        preDepth = Math.max(0, preDepth - 1);
      } else {
        flush();
        preDepth += 1;
      }
      continue;
    }
    if (name === 'blockquote') {
      flush();
      quoteDepth = closing ? Math.max(0, quoteDepth - 1) : quoteDepth + 1;
      continue;
    }
    if (name === 'ul' || name === 'ol') {
      if (closing) {
        flush();
        listStack.pop();
      } else {
        flush();
        listStack.push({ ordered: name === 'ol', count: 0 });
      }
      continue;
    }
    if (name === 'li') {
      if (closing) flush();
      else {
        flush();
        const top = listStack[listStack.length - 1];
        const indent = '  '.repeat(Math.max(0, listStack.length - 1));
        if (top?.ordered) {
          top.count += 1;
          listPrefix = `${indent}${top.count}. `;
        } else {
          listPrefix = `${indent}- `;
        }
      }
      continue;
    }
    if (name === 'table') {
      if (!closing) {
        flush();
        table = [];
      } else if (table) {
        flush();
        if (table.length) blocks.push(renderTable(table));
        table = null;
      }
      continue;
    }
    if (name === 'tr') {
      if (!closing) {
        row = [];
      } else if (row) {
        if (row.some((c) => c !== '')) (table ||= []).push(row);
        row = null;
      }
      continue;
    }
    if (name === 'td' || name === 'th') {
      if (!closing) {
        cell = '';
      } else {
        if (cell !== null && row) row.push(cell.replace(/[\s\u00a0]+/g, ' ').trim());
        cell = null;
      }
      continue;
    }
    if (name === 'p' || name === 'div') {
      if (cell !== null) {
        if (closing && cell.trim()) cell += ' ';
      } else {
        flush();
      }
      continue;
    }
  }
  flush();

  return blocks
    .map((b) => b.replace(/\*\*\s*\*\*/g, '').replace(/``/g, '').trim())
    .filter(Boolean)
    .join('\n\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** docx → 结构完整的 Markdown 文本；保留标题、列表、标准表格、引用与（可选的）内嵌图片。 */
export async function extractDocx(buffer: Buffer, options: ExtractDocxOptions = {}): Promise<ExtractedDocx> {
  let imageIndex = 0;
  const convertImage = mammoth.images.imgElement(async (image) => {
    if (!options.onImage) return { src: '' };
    imageIndex += 1;
    try {
      const imgBuffer = await image.readAsBuffer();
      const src = options.onImage({
        buffer: imgBuffer,
        contentType: image.contentType || 'image/png',
        index: imageIndex,
      });
      return { src: src || '' };
    } catch {
      return { src: '' };
    }
  });
  const result = await mammoth.convertToHtml({ buffer }, { convertImage });
  return {
    text: mammothHtmlToMarkdown(result.value),
    warnings: result.messages.map((message: { message: string }) => message.message),
  };
}

/** docx → 文本（兼容既有调用） */
export async function docxToText(buffer: Buffer, options: ExtractDocxOptions = {}): Promise<string> {
  return (await extractDocx(buffer, options)).text;
}
