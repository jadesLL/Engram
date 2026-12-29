/**
 * 侧栏列表排序（概念 / 实体 / 归档 / 原始资料 / AI 整理日志共用）。
 * 时间字段来自多个年代与多条写入链路：ISO、`2026.06.21`、JS Date 的 toString
 * （`Mon Jun 08 2026 08:00:00 GMT+0800`）、数字时间戳都可能出现。按字符串
 * localeCompare 排会把它们放到错误位置，所以统一解析成毫秒时刻再排序。
 */
export type SidebarSortField = 'name' | 'updated' | 'created';
export type SidebarSortDirection = 'asc' | 'desc';
export type SidebarSortMode =
  | 'name-asc'
  | 'name-desc'
  | 'updated-desc'
  | 'updated-asc'
  | 'created-desc'
  | 'created-asc';

export interface SidebarSortFieldMeta {
  key: SidebarSortField;
  label: string;
  /** 首次点选该排序项时的默认方向：名称默认正序（A→Z），时间默认倒序（新→旧）。 */
  defaultDir: SidebarSortDirection;
}

export const SIDEBAR_SORT_FIELDS: readonly SidebarSortFieldMeta[] = [
  { key: 'name', label: '名称', defaultDir: 'asc' },
  { key: 'updated', label: '更新时间', defaultDir: 'desc' },
  { key: 'created', label: '创建时间', defaultDir: 'desc' },
];

const SORT_LABELS: Record<SidebarSortMode, string> = {
  'name-asc': '名称 A→Z',
  'name-desc': '名称 Z→A',
  'updated-desc': '更新时间（倒序）',
  'updated-asc': '更新时间（正序）',
  'created-desc': '创建时间（倒序）',
  'created-asc': '创建时间（正序）',
};

export function parseSidebarSortMode(mode: string): {
  field: SidebarSortField;
  dir: SidebarSortDirection;
} {
  switch (mode) {
    case 'name-asc':
      return { field: 'name', dir: 'asc' };
    case 'name-desc':
      return { field: 'name', dir: 'desc' };
    case 'updated-desc':
      return { field: 'updated', dir: 'desc' };
    case 'updated-asc':
      return { field: 'updated', dir: 'asc' };
    case 'created-desc':
      return { field: 'created', dir: 'desc' };
    case 'created-asc':
      return { field: 'created', dir: 'asc' };
    default:
      return { field: 'name', dir: 'asc' };
  }
}

/**
 * 点击某个排序字段时的状态流转：
 * - 切到新字段：采用该字段默认方向（名称先正序，更新时间/创建时间先倒序）
 * - 再次点击当前字段：在正序与倒序之间翻转
 */
export function toggleSidebarSortField(
  currentMode: string,
  field: SidebarSortField
): SidebarSortMode {
  const parsed = parseSidebarSortMode(currentMode);
  if (parsed.field === field) {
    const nextDir: SidebarSortDirection = parsed.dir === 'asc' ? 'desc' : 'asc';
    return `${field}-${nextDir}`;
  }
  const meta = SIDEBAR_SORT_FIELDS.find((item) => item.key === field) || SIDEBAR_SORT_FIELDS[0];
  return `${meta.key}-${meta.defaultDir}`;
}

export function sidebarSortLabel(mode: string): string {
  const parsed = parseSidebarSortMode(mode);
  return SORT_LABELS[`${parsed.field}-${parsed.dir}`];
}

/** 正序（A→Z / 旧→新）用上箭头，倒序（Z→A / 新→旧）用下箭头。 */
export function sidebarSortDirIcon(dir: SidebarSortDirection): 'arrow-up' | 'arrow-down' {
  return dir === 'asc' ? 'arrow-up' : 'arrow-down';
}

export function sortSidebarList<T extends { title?: string; name?: string }>(
  list: T[],
  mode: string
): T[] {
  const sorted = [...list];
  const nameOf = (x: T) => x.title || x.name || '';
  const timeOf = (value: unknown): number => {
    if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
    const cleaned = String(value || '').trim().replace(/^['"]+|['"]+$/g, '');
    const time = Date.parse(cleaned);
    return Number.isNaN(time) ? 0 : time;
  };
  /** 时间正序时，缺失/无法解析的时间（0）仍沉到底部，不抢占最顶部位置 */
  const ascTime = (ms: number): number => (ms > 0 ? ms : Number.POSITIVE_INFINITY);
  const createdTimeOf = (x: T): number =>
    timeOf((x as any).created_at) || timeOf((x as any).updated_at);
  switch (mode) {
    case 'name-asc':
      return sorted.sort((a, b) => nameOf(a).localeCompare(nameOf(b), 'zh-CN'));
    case 'name-desc':
      return sorted.sort((a, b) => nameOf(b).localeCompare(nameOf(a), 'zh-CN'));
    case 'updated-desc':
      return sorted.sort(
        (a, b) => timeOf((b as any).updated_at) - timeOf((a as any).updated_at)
      );
    case 'updated-asc':
      return sorted.sort(
        (a, b) => ascTime(timeOf((a as any).updated_at)) - ascTime(timeOf((b as any).updated_at))
      );
    case 'created-desc':
      // 旧数据可能没有 created_at（或字段损坏不可解析）：回落到 updated_at，
      // 不能排成固定位置，也不能和「更新时间」共用同一个字段
      return sorted.sort((a, b) => createdTimeOf(b) - createdTimeOf(a));
    case 'created-asc':
      return sorted.sort((a, b) => ascTime(createdTimeOf(a)) - ascTime(createdTimeOf(b)));
    default:
      return sorted;
  }
}
