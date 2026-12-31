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

/**
 * 侧栏列表默认排序：首次下载/首次打开即按「创建时间（倒序）」排列（最新创建的排在最前）。
 * 用户主动选过其它排序后，以用户选择为最高优先级，跨软件更新、重启与端口变化都保持不变。
 */
export const DEFAULT_SIDEBAR_SORT_MODE: SidebarSortMode = 'created-desc';

/** 参与持久化的四个排序分区（原始资料排序同时作用于文档/对话/灵感碎片）。 */
export const SIDEBAR_SORT_STORAGE_KEYS = {
  concept: 'sortConcept',
  entity: 'sortEntity',
  archived: 'sortArchived',
  files: 'sortFiles',
} as const;

export type SidebarSortBucket = keyof typeof SIDEBAR_SORT_STORAGE_KEYS;
export type SidebarSortPreferences = Record<SidebarSortBucket, SidebarSortMode>;
export type SidebarSortPreferencesPatch = Partial<SidebarSortPreferences>;

export interface SidebarSortStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const SORT_BUCKETS: readonly SidebarSortBucket[] = ['concept', 'entity', 'archived', 'files'];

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

/** 是否为合法的侧栏排序模式字符串（防止 localStorage/服务端残留坏值让排序失效）。 */
export function isSidebarSortMode(value: unknown): value is SidebarSortMode {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(SORT_LABELS, value);
}

export function normalizeSidebarSortMode(
  value: unknown,
  fallback: SidebarSortMode = DEFAULT_SIDEBAR_SORT_MODE
): SidebarSortMode {
  return isSidebarSortMode(value) ? value : fallback;
}

export function defaultSidebarSortPreferences(): SidebarSortPreferences {
  return {
    concept: DEFAULT_SIDEBAR_SORT_MODE,
    entity: DEFAULT_SIDEBAR_SORT_MODE,
    archived: DEFAULT_SIDEBAR_SORT_MODE,
    files: DEFAULT_SIDEBAR_SORT_MODE,
  };
}

/** 把任意部分排序偏好补全为完整四分区偏好：缺省/坏值一律落默认「创建时间倒序」。 */
export function normalizeSidebarSortPreferences(
  patch?: SidebarSortPreferencesPatch | null
): SidebarSortPreferences {
  const out = defaultSidebarSortPreferences();
  if (!patch || typeof patch !== 'object') return out;
  for (const key of SORT_BUCKETS) {
    const v = patch[key];
    if (isSidebarSortMode(v)) out[key] = v;
  }
  return out;
}

/**
 * 解析服务端 `settings.sidebar_sort`（JSON 字符串或对象）。
 * 只返回明确写过的合法字段，不填默认值——这样才能区分「用户主动选了」与「从未设置」。
 */
export function parseSidebarSortPreferences(raw: unknown): SidebarSortPreferencesPatch {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return {};
    try {
      obj = JSON.parse(text);
    } catch {
      return {};
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const out: SidebarSortPreferencesPatch = {};
  for (const key of SORT_BUCKETS) {
    const v = (obj as Record<string, unknown>)[key];
    if (isSidebarSortMode(v)) out[key] = v;
  }
  return out;
}

export function serializeSidebarSortPreferences(prefs: SidebarSortPreferences): string {
  const full = normalizeSidebarSortPreferences(prefs);
  return JSON.stringify({
    concept: full.concept,
    entity: full.entity,
    archived: full.archived,
    files: full.files,
  });
}

/**
 * 读 localStorage 里用户显式存过的排序（仅返回合法字段；兼容早期共用的 sortWiki）。
 * 返回部分对象而非补全后的默认值：上层据此判断哪些字段需要从服务端补齐。
 */
export function readStoredSidebarSortPreferences(
  storage?: SidebarSortStorageLike | null
): SidebarSortPreferencesPatch {
  const out: SidebarSortPreferencesPatch = {};
  if (!storage) return out;
  try {
    const legacy = storage.getItem('sortWiki');
    const legacyMode = isSidebarSortMode(legacy) ? legacy : undefined;
    for (const key of SORT_BUCKETS) {
      const raw = storage.getItem(SIDEBAR_SORT_STORAGE_KEYS[key]);
      if (isSidebarSortMode(raw)) {
        out[key] = raw;
      } else if (key !== 'files' && legacyMode) {
        out[key] = legacyMode;
      }
    }
  } catch {
    /* 隐私模式 / 禁用 localStorage：按无本地记录处理 */
  }
  return out;
}

export function writeStoredSidebarSortPreferences(
  storage: SidebarSortStorageLike | null | undefined,
  prefs: SidebarSortPreferences
): void {
  if (!storage) return;
  const full = normalizeSidebarSortPreferences(prefs);
  try {
    for (const key of SORT_BUCKETS) {
      storage.setItem(SIDEBAR_SORT_STORAGE_KEYS[key], full[key]);
    }
  } catch {
    /* localStorage 不可用时仅靠内存与本地服务端数据库 */
  }
}

/**
 * 合并服务端持久化偏好与本机 localStorage 记录：
 * - 服务端已保存的字段优先级最高：更新软件后即使端口回退（18180→18181）或换了来源导致
 *   localStorage 读不到，也能从本机服务端数据库（wiki.db）恢复原排序；
 * - 服务端没写过的字段，若本机 localStorage 里有用户以前亲手选的值（老版本只存 localStorage），
 *   就继承并回写到服务端完成迁移；两边都没有则回落默认「创建时间倒序」。
 */
export function resolveSidebarSortPreferences(
  serverRaw: unknown,
  local: SidebarSortPreferencesPatch
): { preferences: SidebarSortPreferences; needsServerSync: boolean } {
  const server = parseSidebarSortPreferences(serverRaw);
  const preferences = defaultSidebarSortPreferences();
  let needsServerSync = false;
  for (const key of SORT_BUCKETS) {
    if (server[key] !== undefined) {
      preferences[key] = server[key]!;
    } else if (local[key] !== undefined) {
      preferences[key] = local[key]!;
      needsServerSync = true;
    }
  }
  return { preferences, needsServerSync };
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
