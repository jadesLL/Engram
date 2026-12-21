import fs from 'node:fs';
import path from 'node:path';
import { db } from '../lib/db.js';
import { safeJoin } from '../lib/vault.js';
import { isAssetFile } from '../lib/pageAssets.js';
import { RAW_ROOT } from '../lib/rawSections.js';
import { distilledSourcePaths } from './sourceLedger.js';

/**
 * 原始资料清单（唯一实现）：CLI `engram files list` 与「梦境思考」的待办统计共用。
 *
 * 图片不算原始资料——它是 md 父项的私有资产（见 lib/pageAssets.ts），这里不出现。
 * 上限 500 条：Agent 按目录分批读取，梦境思考的待办计数也按同一口径。
 */

export interface RawMaterialFile {
  /** vault 相对路径，如 原始资料/文档/xxx.md */
  path: string;
  ext: string;
  size: number;
  /** 文件最近修改时间（ISO 8601） */
  updatedAt: string;
  /** md 是页面（'md页面'）；其余是提取状态（file_extractions.status），没记录时用 '已索引' 兜底 */
  extractionStatus: string | null;
  /** 该来源是否已被提炼过（账本口径，见 sourceLedger.isDistilledPath） */
  distilled: boolean;
  /** 现在就有可读文本（md 页面，或提取文本已就绪）：没有的等提取完再读 */
  readable: boolean;
}

/** 提取文本已就绪的状态：其余（pending/running/blocked/failed/null）表示暂时读不到内容 */
const READY_STATUS = new Set(['completed', 'partial', '已索引']);

export const RAW_FILE_LIMIT = 500;
const RAW_FILE_MAX_LIMIT = 1000;

function relExt(rel: string): string {
  return path.posix.extname(rel).slice(1).toLowerCase();
}

function normalizeRawPrefix(prefix?: string): string {
  const cleaned = String(prefix ?? '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!cleaned || cleaned === RAW_ROOT || cleaned === `${RAW_ROOT}/`) return '';
  if (cleaned.startsWith(`${RAW_ROOT}/`)) return cleaned;
  return `${RAW_ROOT}/${cleaned}`;
}

export function countRawMaterialFiles(): { total: number; pending: number } {
  const distilled = distilledSourcePaths();
  let total = 0;
  let pending = 0;
  const walk = (abs: string, rel: string) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const childAbs = path.join(abs, e.name);
      const childRel = `${rel}/${e.name}`;
      if (e.isDirectory()) {
        walk(childAbs, childRel);
        continue;
      }
      if (isAssetFile(e.name)) continue;
      total += 1;
      if (!distilled.has(childRel)) pending += 1;
    }
  };
  walk(safeJoin(RAW_ROOT), RAW_ROOT);
  return { total, pending };
}

export function listRawMaterialFiles(
  options: { pending?: boolean; prefix?: string; limit?: number } = {},
): RawMaterialFile[] {
  const pending = options.pending === true;
  const prefixFilter = normalizeRawPrefix(options.prefix);
  const limit = Math.min(Math.max(Math.floor(Number(options.limit) || RAW_FILE_LIMIT), 1), RAW_FILE_MAX_LIMIT);
  // 批量查库打标：避免几千份原始资料时出现 N+1 查询
  const distilled = distilledSourcePaths();
  const extractionByPath = new Map<string, string>();
  for (const row of db.prepare(
    `SELECT f.path AS file_path, fe.status FROM file_extractions fe
     JOIN files f ON f.id = fe.file_id
     WHERE f.deleted = 0`,
  ).all() as Array<{ file_path: string; status: string }>) {
    if (row.status) extractionByPath.set(String(row.file_path), String(row.status));
  }
  const hasTextByPath = new Set<string>();
  for (const row of db.prepare(
    `SELECT path FROM files WHERE deleted = 0 AND TRIM(text) <> ''`,
  ).all() as Array<{ path: string }>) {
    hasTextByPath.add(String(row.path));
  }

  const out: RawMaterialFile[] = [];
  const walk = (abs: string, rel: string) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const childAbs = path.join(abs, e.name);
      const childRel = `${rel}/${e.name}`;
      if (e.isDirectory()) {
        if (prefixFilter && !childRel.startsWith(prefixFilter) && !prefixFilter.startsWith(`${childRel}/`)) {
          continue;
        }
        walk(childAbs, childRel);
        continue;
      }
      if (isAssetFile(e.name)) continue;
      if (prefixFilter && !childRel.startsWith(prefixFilter)) continue;
      const isDistilled = distilled.has(childRel);
      if (pending && isDistilled) continue;
      let size = 0;
      let updatedAt = '';
      try {
        const stat = fs.statSync(childAbs);
        size = stat.size;
        updatedAt = stat.mtime.toISOString();
      } catch { /* ignore */ }
      const ext = relExt(childRel);
      let extractionStatus: string | null = null;
      if (['md', 'markdown'].includes(ext)) {
        extractionStatus = 'md页面';
      } else {
        extractionStatus = extractionByPath.get(childRel) ?? (hasTextByPath.has(childRel) ? '已索引' : null);
      }
      out.push({
        path: childRel,
        ext,
        size,
        updatedAt,
        extractionStatus,
        distilled: isDistilled,
        readable: ['md', 'markdown'].includes(ext) || READY_STATUS.has(extractionStatus || ''),
      });
    }
  };
  walk(safeJoin(RAW_ROOT), RAW_ROOT);
  out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.path.localeCompare(b.path));
  return out.slice(0, limit);
}
