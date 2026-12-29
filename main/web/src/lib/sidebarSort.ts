/**
 * 侧栏列表排序（概念 / 实体 / 归档 / 原始资料 / AI 整理日志共用）。
 * 时间字段来自多个年代与多条写入链路：ISO、`2026.06.21`、JS Date 的 toString
 * （`Mon Jun 08 2026 08:00:00 GMT+0800`）、数字时间戳都可能出现。按字符串
 * localeCompare 排会把它们放到错误位置，所以统一解析成毫秒时刻再倒序。
 */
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
  switch (mode) {
    case 'name-asc':
      return sorted.sort((a, b) => nameOf(a).localeCompare(nameOf(b), 'zh-CN'));
    case 'name-desc':
      return sorted.sort((a, b) => nameOf(b).localeCompare(nameOf(a), 'zh-CN'));
    case 'updated-desc':
      return sorted.sort(
        (a, b) => timeOf((b as any).updated_at) - timeOf((a as any).updated_at)
      );
    case 'created-desc':
      // 旧数据可能没有 created_at（或字段损坏不可解析）：回落到 updated_at，
      // 不能排成固定位置，也不能和「更新时间」共用同一个字段
      return sorted.sort(
        (a, b) =>
          (timeOf((b as any).created_at) || timeOf((b as any).updated_at)) -
          (timeOf((a as any).created_at) || timeOf((a as any).updated_at))
      );
    default:
      return sorted;
  }
}
