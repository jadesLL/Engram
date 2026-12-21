/**
 * PDF 文字层版面还原（基于 pdfjs getTextContent 文本项坐标）。
 *
 * 解决旧版 `item.str + hasEOL` 顺序拼接的四个痛点：
 *  1. 双栏排版（论文/研报/简报）左右栏混在同一行 → 识别纵向栏沟，先左栏再右栏；
 *  2. 同一行碎片乱序或黏连 → 按 y 容差聚类成行、行内按 x 排序、跨显著列间距插分隔；
 *  3. 页眉/页脚/纯页码混入正文 → 多页比对首尾重复短行并剥离；
 *  4. 每页强插 `## 第 N 页` 腰斩跨页段落 → 仅在无文字层页保留占位提示，正常页自然衔接。
 */

export interface PdfTextItem {
  str?: string;
  hasEOL?: boolean;
  width?: number;
  height?: number;
  transform?: number[];
}

interface PositionedItem {
  str: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface TextLine {
  y: number;
  minX: number;
  maxX: number;
  height: number;
  items: PositionedItem[];
}

function toPositioned(items: PdfTextItem[]): PositionedItem[] {
  const out: PositionedItem[] = [];
  for (const item of items || []) {
    const str = typeof item?.str === 'string' ? item.str : '';
    if (!str.trim()) continue;
    const t = Array.isArray(item.transform) && item.transform.length >= 6 ? item.transform : null;
    if (!t) continue;
    const x = Number(t[4]) || 0;
    const y = Number(t[5]) || 0;
    const height = Math.abs(Number(item.height) || Number(t[3]) || Number(t[0]) || 12) || 12;
    const width = Math.max(0, Number(item.width) || str.length * height * 0.5);
    out.push({ str, x, y, width, height });
  }
  return out;
}

function clusterIntoLines(items: PositionedItem[]): TextLine[] {
  if (!items.length) return [];
  // PDF 坐标系 y 向上增大：从大到小即从上到下
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const lines: TextLine[] = [];
  for (const item of sorted) {
    const tol = Math.max(2.5, item.height * 0.45);
    let target: TextLine | null = null;
    for (let i = lines.length - 1; i >= Math.max(0, lines.length - 6); i -= 1) {
      if (Math.abs(lines[i].y - item.y) <= tol) {
        target = lines[i];
        break;
      }
    }
    if (!target) {
      lines.push({
        y: item.y,
        minX: item.x,
        maxX: item.x + item.width,
        height: item.height,
        items: [item],
      });
    } else {
      target.items.push(item);
      target.minX = Math.min(target.minX, item.x);
      target.maxX = Math.max(target.maxX, item.x + item.width);
      target.height = Math.max(target.height, item.height);
    }
  }
  for (const line of lines) {
    line.items.sort((a, b) => a.x - b.x);
  }
  lines.sort((a, b) => b.y - a.y);
  return lines;
}

function joinLineItems(items: PositionedItem[], fontSize: number): string {
  if (!items.length) return '';
  let out = items[0].str;
  let prevEnd = items[0].x + items[0].width;
  const charUnit = Math.max(4, fontSize * 0.5);
  for (let i = 1; i < items.length; i += 1) {
    const cur = items[i];
    const gap = cur.x - prevEnd;
    if (gap > charUnit * 3.2) {
      // 显著横向列间距（常见于表格/多列对齐数据），用制表分隔提示列边界
      out += ' \t ' + cur.str;
    } else if (gap > charUnit * 0.35 && !out.endsWith(' ') && !cur.str.startsWith(' ')) {
      out += ' ' + cur.str;
    } else {
      out += cur.str;
    }
    prevEnd = Math.max(prevEnd, cur.x + cur.width);
  }
  return out.replace(/[ \t]+$/g, '').trim();
}

/**
 * 双栏检测：统计所有文本项在页面水平中带（38%–62%）的跨越情况。
 * 若左右两侧各有 ≥4 行短块、且跨越中线的文本项占比极低，则认定为双栏版面。
 */
function detectTwoColumnSplit(items: PositionedItem[]): number | null {
  if (items.length < 10) return null;
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  for (const item of items) {
    minX = Math.min(minX, item.x);
    maxX = Math.max(maxX, item.x + item.width);
  }
  const pageWidth = maxX - minX;
  if (pageWidth < 260) return null;

  const mid = minX + pageWidth * 0.5;
  const gutterHalf = Math.max(6, pageWidth * 0.03);
  const leftBound = mid - gutterHalf;
  const rightBound = mid + gutterHalf;

  let leftCount = 0;
  let rightCount = 0;
  let crossCount = 0;
  for (const item of items) {
    const endX = item.x + item.width;
    if (endX <= rightBound) leftCount += 1;
    else if (item.x >= leftBound) rightCount += 1;
    else crossCount += 1;
  }
  if (leftCount < 4 || rightCount < 4) return null;
  if (crossCount / items.length > 0.15) return null;
  return mid;
}

function linesToParagraphs(lines: TextLine[]): string[] {
  if (!lines.length) return [];
  const heights = lines.map((l) => l.height).sort((a, b) => a - b);
  const medianH = heights[Math.floor(heights.length / 2)] || 12;
  const out: string[] = [];
  let buf = '';
  let prevY = lines[0].y;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const text = joinLineItems(line.items, line.height);
    if (!text) continue;

    // 表格风格行（含 \t 分隔的对齐列）单独成行
    if (text.includes('\t')) {
      if (buf) {
        out.push(buf);
        buf = '';
      }
      out.push('| ' + text.split(/\s*\t\s*/).map((c) => c.trim()).join(' | ') + ' |');
      prevY = line.y;
      continue;
    }

    const gapY = i === 0 ? 0 : prevY - line.y;
    const isHeadingLike = line.height >= medianH * 1.25 && text.length <= 80;
    const isListLike = /^(?:[-•·▪●]|\d+[.)、]|[（(]\d+[)）])\s*/.test(text);
    const isParagraphBreak = i === 0 || gapY > medianH * 1.65 || isHeadingLike || isListLike;

    if (isParagraphBreak) {
      if (buf) out.push(buf);
      buf = text;
    } else {
      // 中文行尾直接续接，英文/数字间补空格
      const endsCjk = /[\u4e00-\u9fa5，。！？；：、）】》」』]$/.test(buf);
      const startsCjk = /^[\u4e00-\u9fa5（【《「『]/.test(text);
      if (buf.endsWith('-') && /^[a-zA-Z]/.test(text)) {
        buf = buf.slice(0, -1) + text;
      } else {
        buf += (endsCjk && startsCjk ? '' : ' ') + text;
      }
    }
    prevY = line.y;
  }
  if (buf) out.push(buf);
  return out;
}

/** 单页 PDF 文本项 → 还原行/栏顺序后的段落数组 */
export function layoutPdfPageLines(items: PdfTextItem[]): string[] {
  const positioned = toPositioned(items);
  if (!positioned.length) {
    // 兼容无 transform 坐标的简化测试输入：退回原顺序拼接
    const parts: string[] = [];
    for (const item of items || []) {
      const text = typeof item?.str === 'string' ? item.str : '';
      if (!text) continue;
      parts.push(text);
      if (item?.hasEOL) parts.push('\n');
    }
    return parts
      .join('')
      .replace(/[ \t]+\n/g, '\n')
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean);
  }

  const splitX = detectTwoColumnSplit(positioned);
  if (splitX !== null) {
    // 把全宽标题/页眉（跨越中线）放在最前或按 y 位置保留，再先左栏后右栏
    const headerItems: PositionedItem[] = [];
    const leftItems: PositionedItem[] = [];
    const rightItems: PositionedItem[] = [];
    for (const item of positioned) {
      const endX = item.x + item.width;
      if (item.x < splitX - 10 && endX > splitX + 10) headerItems.push(item);
      else if (item.x + item.width * 0.5 < splitX) leftItems.push(item);
      else rightItems.push(item);
    }
    return [
      ...linesToParagraphs(clusterIntoLines(headerItems)),
      ...linesToParagraphs(clusterIntoLines(leftItems)),
      ...linesToParagraphs(clusterIntoLines(rightItems)),
    ];
  }

  return linesToParagraphs(clusterIntoLines(positioned));
}

function isPurePageNumber(line: string): boolean {
  const s = line.trim();
  if (s.length > 24) return false;
  return /^(?:[-—–·\s]*\d{1,4}[-—–·\s]*|\d{1,4}\s*\/\s*\d{1,4}|第\s*\d{1,4}\s*页(?:\s*共\s*\d{1,4}\s*页)?|page\s+\d{1,4}(?:\s+of\s+\d{1,4})?)$/i.test(s);
}

function normalizeHeaderFooterKey(line: string): string {
  return line.replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
}

/**
 * 合并多页 PDF 段落：
 *  - 多页（≥3 页）时自动识别在顶部/底部重复出现 ≥50% 的页眉页脚与纯页码并剥离；
 *  - 无文字层的扫描页保留明确提示；正常文字页自然衔接，不再每页强插 `## 第 N 页`。
 */
export function assemblePdfPages(pages: string[][]): string {
  if (!pages.length) return '';
  const totalPages = pages.length;
  const repeatedEdges = new Set<string>();

  if (totalPages >= 3) {
    const counts = new Map<string, number>();
    const bump = (line: string | undefined) => {
      if (!line || line.length > 80) return;
      const key = normalizeHeaderFooterKey(line);
      if (!key) return;
      counts.set(key, (counts.get(key) || 0) + 1);
    };
    for (const lines of pages) {
      if (!lines.length) continue;
      bump(lines[0]);
      if (lines.length > 1) bump(lines[lines.length - 1]);
    }
    const threshold = Math.max(2, Math.ceil(totalPages * 0.5));
    for (const [key, count] of counts.entries()) {
      if (count >= threshold) repeatedEdges.add(key);
    }
  }

  const out: string[] = [];
  for (let i = 0; i < pages.length; i += 1) {
    const rawLines = pages[i];
    const filtered = rawLines.filter((line, idx) => {
      const isEdge = idx === 0 || idx === rawLines.length - 1;
      if (isEdge && isPurePageNumber(line)) return false;
      if (isEdge && repeatedEdges.has(normalizeHeaderFooterKey(line))) return false;
      return true;
    });
    if (!filtered.length) {
      out.push(`（第 ${i + 1} 页没有文字层）`);
      continue;
    }
    // 跨页断句衔接：如果上一页末尾没有句末标点且本页首段不是标题/列表/表格，自然合并
    if (
      out.length > 0 &&
      !out[out.length - 1].startsWith('（第 ') &&
      !/[。！？.!?：:”"）)\]|]$/.test(out[out.length - 1]) &&
      !/^(?:#|\||>|[-•·*]|\d+[.)、])/.test(filtered[0])
    ) {
      const prev = out[out.length - 1];
      const next = filtered.shift()!;
      const endsCjk = /[\u4e00-\u9fa5，、；]$/.test(prev);
      const startsCjk = /^[\u4e00-\u9fa5]/.test(next);
      out[out.length - 1] = prev + (endsCjk && startsCjk ? '' : ' ') + next;
    }
    out.push(...filtered);
  }

  return out.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
}
