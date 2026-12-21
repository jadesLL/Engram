import JSZip from 'jszip';
import ExcelJS from 'exceljs';
import { docxToText, type ExtractDocxOptions } from './docx.js';

function decodeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function excelCellText(val: unknown): string {
  if (val == null) return '';
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text;
    if (Array.isArray(obj.richText)) return obj.richText.map((r: any) => String(r?.text ?? '')).join('');
    if ('result' in obj) return excelCellText(obj.result);
    if (typeof obj.error === 'string') return obj.error;
  }
  return String(val);
}

function renderMarkdownTable(rows: string[][]): string {
  if (!rows.length) return '';
  const width = rows.reduce((m, r) => Math.max(m, r.length), 0);
  if (!width) return '';
  const formatRow = (r: string[]) => {
    const padded = r.length < width ? [...r, ...Array(width - r.length).fill('')] : r;
    return `| ${padded.map((c) => c.replace(/\|/g, '/').replace(/\s*\n\s*/g, ' ').trim()).join(' | ')} |`;
  };
  const header = formatRow(rows[0]);
  const separator = `| ${Array(width).fill('---').join(' | ')} |`;
  const body = rows.slice(1).map(formatRow);
  return [header, separator, ...body].join('\n');
}

/** xlsx → 标准 Markdown 表格文本（每个 sheet 一张带表头分隔行的表，供分块重复表头与 AI 提炼） */
export async function xlsxToText(buffer: Buffer): Promise<string> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as any);
  const parts: string[] = [];
  for (const ws of wb.worksheets) {
    let maxCol = ws.columnCount || 0;
    const rawRows: string[][] = [];
    for (let r = 1; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      maxCol = Math.max(maxCol, row.cellCount || 0);
      const cells: string[] = [];
      for (let c = 1; c <= maxCol; c++) {
        cells.push(excelCellText(row.getCell(c).value));
      }
      if (cells.some((cell) => cell.trim() !== '')) {
        rawRows.push(cells);
      }
    }
    if (!rawRows.length) continue;
    const table = renderMarkdownTable(rawRows);
    if (table) parts.push(`## ${ws.name}\n\n${table}`);
  }
  return parts.join('\n\n').trim();
}

/**
 * 从 DrawingML XML 片段按 `<a:p>` 段落还原完整句子：
 * 同一段内的多个 `<a:t>`（常因字号/加粗微调被拆成碎片）直接无缝拼接，`<a:br/>` 才换行。
 */
function extractDrawingParagraphs(xml: string): string[] {
  const paragraphs: string[] = [];
  for (const pMatch of xml.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g)) {
    const body = pMatch[1];
    let text = '';
    for (const token of body.matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>|<a:br\b[^>]*\/?>|<a:tab\b[^>]*\/?>/g)) {
      if (token[1] !== undefined) text += decodeXml(token[1]);
      else if (token[0].startsWith('<a:br')) text += '\n';
      else text += ' ';
    }
    const cleaned = text
      .split('\n')
      .map((line) => line.replace(/[ \t]+/g, ' ').trim())
      .filter(Boolean)
      .join('\n');
    if (cleaned) paragraphs.push(cleaned);
  }
  return paragraphs;
}

/** 从 `<a:tbl>` 解析 PPT 表格为标准 Markdown 表格 */
function extractDrawingTable(tableXml: string): string {
  const rows: string[][] = [];
  for (const tr of tableXml.matchAll(/<a:tr\b[^>]*>([\s\S]*?)<\/a:tr>/g)) {
    const cells: string[] = [];
    for (const tc of tr[1].matchAll(/<a:tc\b[^>]*>([\s\S]*?)<\/a:tc>/g)) {
      const paras = extractDrawingParagraphs(tc[1]);
      cells.push(paras.join(' ').trim());
    }
    if (cells.some((c) => c !== '')) rows.push(cells);
  }
  return renderMarkdownTable(rows);
}

/** 通过 slide 的 rels 文件找到对应的演讲者备注路径（没有 rels 时按序号兜底） */
async function slideNotesPath(zip: JSZip, slideNumber: number): Promise<string | null> {
  const relsFile = zip.files[`ppt/slides/_rels/slide${slideNumber}.xml.rels`];
  if (relsFile) {
    try {
      const relsXml = await relsFile.async('string');
      const match = /Type="[^"]*\/notesSlide"[^>]*Target="([^"]+)"|Target="([^"]+)"[^>]*Type="[^"]*\/notesSlide"/i.exec(relsXml);
      const target = match?.[1] || match?.[2];
      if (target) {
        const normalized = target.replace(/^(\.\.\/)+/, 'ppt/').replace(/^\/+/, '');
        if (zip.files[normalized]) return normalized;
      }
    } catch {
      /* rels 解析失败时按序号兜底 */
    }
  }
  const fallback = `ppt/notesSlides/notesSlide${slideNumber}.xml`;
  return zip.files[fallback] ? fallback : null;
}

/** pptx → 按页结构化文本（按段落拼接不拆词、保留表格、附演讲者备注） */
export async function pptxToText(buffer: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(buffer);
  const slideNames = Object.keys(zip.files)
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => {
      const na = Number(a.match(/slide(\d+)\.xml$/)![1]);
      const nb = Number(b.match(/slide(\d+)\.xml$/)![1]);
      return na - nb;
    });
  const parts: string[] = [];
  for (const name of slideNames) {
    const slideNumber = Number(name.match(/slide(\d+)\.xml$/)![1]);
    const xml = await zip.files[name].async('string');

    // 先按出现顺序提取表格与非表格段落，避免表格内文本重复出现
    const blocks: string[] = [];
    const tableRe = /<a:tbl\b[^>]*>[\s\S]*?<\/a:tbl>/g;
    let cursor = 0;
    for (const match of xml.matchAll(tableRe)) {
      const start = match.index ?? 0;
      const before = xml.slice(cursor, start);
      blocks.push(...extractDrawingParagraphs(before));
      const mdTable = extractDrawingTable(match[0]);
      if (mdTable) blocks.push(mdTable);
      cursor = start + match[0].length;
    }
    blocks.push(...extractDrawingParagraphs(xml.slice(cursor)));

    // 兜底：极端非标准 slide XML 里没有 <a:p> 时回退取 <a:t>
    if (!blocks.length) {
      const fallbackTexts = [...xml.matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)]
        .map((m) => decodeXml(m[1]).trim())
        .filter(Boolean);
      if (fallbackTexts.length) blocks.push(fallbackTexts.join(' '));
    }

    // 演讲者备注（过滤掉孤立的页码数字）
    const notesPath = await slideNotesPath(zip, slideNumber);
    if (notesPath && zip.files[notesPath]) {
      try {
        const notesXml = await zip.files[notesPath].async('string');
        const notesParas = extractDrawingParagraphs(notesXml).filter((p) => !/^\d{1,4}$/.test(p.trim()));
        if (notesParas.length) {
          blocks.push(notesParas.map((line) => `> 演讲备注：${line}`).join('\n'));
        }
      } catch {
        /* 备注读取失败不影响正文 */
      }
    }

    if (blocks.length) parts.push(`## 第 ${slideNumber} 页\n\n${blocks.join('\n\n')}`);
  }
  return parts.join('\n\n').trim();
}

export interface OfficeToTextOptions {
  /** Word 内嵌图片落盘回调；不传则忽略内嵌图片（保持纯文本行为） */
  onImage?: ExtractDocxOptions['onImage'];
}

/** Office 文件统一文本提取，供上传、在线编辑回写和收集箱转换共用。 */
export async function officeToText(
  ext: string,
  buffer: Buffer,
  options: OfficeToTextOptions = {},
): Promise<string | null> {
  if (ext === 'docx') return docxToText(buffer, options);
  if (ext === 'xlsx') return xlsxToText(buffer);
  if (ext === 'pptx') return pptxToText(buffer);
  return null;
}
