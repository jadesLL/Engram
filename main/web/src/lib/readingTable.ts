/**
 * 阅读态 Markdown 表格（含 Excel 转换表）的列宽分类与桌面宽表铺展计算。
 *
 * 背景：Vditor 默认给 th/td 写了 `white-space: nowrap`，长句列会把表格自然宽度撑到
 * 2000px+，再触发 `fitWideBlocks()` 把整表按 0.6 倍缩成蚂蚁字。
 * 放开自动换行后，如果直接交给浏览器自由挤压，短列（「序号」「共识等级」等）又会被长句列
 * 压成一字一行的竖排；这里按每列文本长度分成 compact / medium / wide 三档，配合桌面宽表
 * 自动利用正文两侧留白，让高密度 Excel 转换表既保住可读字号又不碎字。
 */

export type TableColumnKind = 'compact' | 'medium' | 'wide';

export type TableColumnPlan = {
  kind: TableColumnKind;
  headerLen: number;
  maxCellLen: number;
  /** 窄列（序号/组数/短标签）单行展示，防止被长列挤成一字一行 */
  cellNowrap: boolean;
  /** 短表头（≤6 等效汉字）保持单行 */
  headerNowrap: boolean;
  /** 桌面档列宽下限（em），防止中等列被长句列过度压缩 */
  minWidthEm: number;
  /** 按 15px 表内字号估算的桌面舒适列宽（px） */
  desiredPxAt15: number;
};

export type DesktopTableBleedInput = {
  articleWidth: number;
  availableWidth: number;
  desiredWidth: number;
  columnCount: number;
  /** 用户手动点开「宽幅展开」时，直接铺满正文可用区 */
  expanded: boolean;
};

const MAX_SAMPLED_ROWS = 200;
const BASE_FONT_PX = 15;
const CELL_HORIZONTAL_CHROME_PX = 26;

/**
 * 估算文本的视觉宽度（以全角汉字为 1 单位，ASCII/半角为 0.55）。
 * 连续空白折成单空格，避免原表多余空格虚高列宽。
 */
export function weightedTextLength(raw: string): number {
  const normalized = raw.replace(/\s+/g, ' ').trim();
  if (!normalized) return 0;
  let units = 0;
  for (const ch of normalized) {
    const code = ch.codePointAt(0) ?? 0;
    // CJK、全角标点、假名、韩文按 1 算；拉丁/数字/半角标点按 0.55 算
    const wide =
      (code >= 0x1100 && code <= 0x11ff) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6);
    units += wide ? 1 : 0.55;
  }
  return Math.round(units * 10) / 10;
}

/**
 * 根据表头与数据行内容，为每一列规划排版档位与桌面舒适宽度。
 */
export function classifyTableColumns(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
): TableColumnPlan[] {
  const colCount = Math.max(
    headers.length,
    rows.reduce((max, row) => Math.max(max, row.length), 0),
  );
  if (colCount === 0) return [];

  const sampled = rows.length > MAX_SAMPLED_ROWS ? rows.slice(0, MAX_SAMPLED_ROWS) : rows;
  const plans: TableColumnPlan[] = [];

  for (let c = 0; c < colCount; c += 1) {
    const headerLen = weightedTextLength(headers[c] ?? '');
    let maxCellLen = 0;
    for (const row of sampled) {
      const len = weightedTextLength(row[c] ?? '');
      if (len > maxCellLen) maxCellLen = len;
    }

    const headerNowrap = headerLen > 0 && headerLen <= 6;
    if (headerLen <= 5 && maxCellLen <= 6) {
      const charBasis = Math.max(headerLen, maxCellLen, 2);
      plans.push({
        kind: 'compact',
        headerLen,
        maxCellLen,
        cellNowrap: true,
        headerNowrap,
        minWidthEm: 0,
        desiredPxAt15: Math.round(charBasis * BASE_FONT_PX + CELL_HORIZONTAL_CHROME_PX),
      });
    } else if (maxCellLen <= 22) {
      const basis = Math.max(headerLen, maxCellLen);
      const minWidthEm = Math.min(11, Math.max(6, Math.ceil(Math.min(basis, 15) * 0.68)));
      const charBasis = Math.min(16, Math.max(basis, 6));
      plans.push({
        kind: 'medium',
        headerLen,
        maxCellLen,
        cellNowrap: false,
        headerNowrap,
        minWidthEm,
        desiredPxAt15: Math.round(charBasis * BASE_FONT_PX + CELL_HORIZONTAL_CHROME_PX),
      });
    } else {
      const minWidthEm = Math.min(18, Math.max(12, Math.ceil(Math.min(maxCellLen, 36) * 0.45)));
      const charBasis = Math.min(28, Math.max(18, maxCellLen * 0.52));
      plans.push({
        kind: 'wide',
        headerLen,
        maxCellLen,
        cellNowrap: false,
        headerNowrap,
        minWidthEm,
        desiredPxAt15: Math.round(charBasis * BASE_FONT_PX + CELL_HORIZONTAL_CHROME_PX),
      });
    }
  }

  return plans;
}

/** 汇总所有列在 15px 基准字号下的理想桌面宽度 */
export function estimateDesktopTableWidth(plans: readonly TableColumnPlan[]): number {
  return plans.reduce((sum, plan) => sum + plan.desiredPxAt15, 0);
}

/**
 * 计算桌面端宽表向正文列左右对称扩展的单侧外扩像素（bleed）。
 *
 * - 常规窄表（理想宽度不超过正文列宽）保持 `0`，与上下文段落左对齐不跳动；
 * - 宽表自动利用 `.reading-main` 两侧空闲留白，最多铺满 `availableWidth`（绝不压右侧目录）；
 * - 用户手动切换「宽幅展开」时，直接铺满 `availableWidth`。
 */
export function computeDesktopTableBleed(input: DesktopTableBleedInput): number {
  const { articleWidth, availableWidth, desiredWidth, columnCount, expanded } = input;
  if (articleWidth <= 0 || availableWidth <= articleWidth + 16) return 0;

  const maxBleed = Math.floor((availableWidth - articleWidth) / 2);
  if (maxBleed <= 0) return 0;

  if (expanded) return maxBleed;

  // 列数少且内容本就能在正文列舒适放下，维持正文对齐
  if (columnCount < 4 && desiredWidth <= articleWidth + 12) return 0;
  if (desiredWidth <= articleWidth + 12) return 0;

  const targetWidth = Math.min(availableWidth, Math.ceil(desiredWidth));
  return Math.max(0, Math.min(maxBleed, Math.floor((targetWidth - articleWidth) / 2)));
}
