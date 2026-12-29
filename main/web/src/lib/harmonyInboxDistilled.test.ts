import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

/**
 * 鸿蒙端收集箱状态防降级 + 原始资料「已提炼」同步 + 灵感/文本分享回归护栏：
 *   ① InboxStatusMerge.ets 纯逻辑：中枢 > 缓存 > 本地推导，磁盘已有产物/副本永不降回待整理；
 *   ② LocalStore.ets：收集箱扫描跳过 `转换结果/`、按 frontmatter「来源」推导 converted/adopted、
 *      `sync_inbox_status` 持久化缓存、`evidence_snapshots` 表与 `listFiles` 附带 `distilled`；
 *   ③ Repo.ets：合并中枢列表与本地推导+缓存，离线/超时不把已整理打回待整理；
 *   ④ SyncService.ets：消费快照 `distilled` 并同步 `/api/sync/distilled` 与 `/api/sync/evidence`；
 *   ⑤ WebAppScheme.ets & ShareIntake.ets：补齐 `hub` 模式 `/api/ideas/*` 转发、本地 `/api/jobs` 灵感状态、
 *      本地 `/api/pages/:id/evidence`、真实 capability 识别，以及成员模式纯文本优先直传中枢。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const mainRoot = path.resolve(here, '..', '..', '..');
const readMain = (rel: string) => fs.readFileSync(path.join(mainRoot, rel), 'utf8');

const inboxMergeSrc = readMain('harmony/entry/src/main/ets/data/InboxStatusMerge.ets');
const localStore = readMain('harmony/entry/src/main/ets/data/LocalStore.ets');
const repo = readMain('harmony/entry/src/main/ets/data/Repo.ets');
const syncService = readMain('harmony/entry/src/main/ets/data/SyncService.ets');
const webAppScheme = readMain('harmony/entry/src/main/ets/data/WebAppScheme.ets');
const shareIntake = readMain('harmony/entry/src/main/ets/data/ShareIntake.ets');

async function loadInboxMerge() {
  const js = ts.transpileModule(inboxMergeSrc, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));
}

test('① InboxStatusMerge 合并优先级与产物防降级逻辑正确', async () => {
  const mod = await loadInboxMerge();

  // 离线（hub=null）时，已落盘缓存的 adopted 覆盖本地推导的 pending
  {
    const local = [{
      path: '收集箱/报告.pdf', status: 'pending', derivedPath: null, adoptedPath: null,
      error: '', updatedAt: 0, artifactOnDisk: false,
    }];
    const cached = [{
      path: '收集箱/报告.pdf', status: 'adopted', derivedPath: '收集箱/转换结果/报告.md',
      adoptedPath: '原始资料/文档/报告.md', error: '', updatedAt: 1000, artifactOnDisk: false,
    }];
    const merged = mod.mergeInboxStatuses(local, cached, null);
    assert.equal(merged.get('收集箱/报告.pdf').status, 'adopted');
    assert.equal(merged.get('收集箱/报告.pdf').adoptedPath, '原始资料/文档/报告.md');
  }

  // 磁盘存在转换产物时，即使中枢误报 pending 也不降级
  {
    const local = [{
      path: '收集箱/纪要.docx', status: 'converted', derivedPath: '收集箱/转换结果/纪要.md',
      adoptedPath: null, error: '', updatedAt: 0, artifactOnDisk: true,
    }];
    const hub = [{
      path: '收集箱/纪要.docx', status: 'pending', derivedPath: null, adoptedPath: null,
      error: '', updatedAt: 2000, artifactOnDisk: false,
    }];
    const merged = mod.mergeInboxStatuses(local, [], hub);
    assert.equal(merged.get('收集箱/纪要.docx').status, 'converted');
    assert.equal(merged.get('收集箱/纪要.docx').derivedPath, '收集箱/转换结果/纪要.md');
  }

  // 磁盘存在入库副本时，即使中枢只报 converted 也不降回未入库
  {
    const local = [{
      path: '收集箱/视频.md', status: 'adopted', derivedPath: '收集箱/转换结果/旧标题.md',
      adoptedPath: '原始资料/文档/旧标题.md', error: '', updatedAt: 0, artifactOnDisk: true,
    }];
    const hub = [{
      path: '收集箱/视频.md', status: 'converted', derivedPath: '收集箱/转换结果/新标题.md',
      adoptedPath: null, error: '', updatedAt: 3000, artifactOnDisk: false,
    }];
    const merged = mod.mergeInboxStatuses(local, [], hub);
    assert.equal(merged.get('收集箱/视频.md').status, 'adopted');
    assert.equal(merged.get('收集箱/视频.md').adoptedPath, '原始资料/文档/旧标题.md');
    assert.equal(merged.get('收集箱/视频.md').derivedPath, '收集箱/转换结果/新标题.md');
  }

  // stem 归一、转换结果子目录过滤与能力识别
  assert.equal(mod.inboxStemKey('周报 (2)'), '周报');
  assert.equal(mod.inboxStemKey('周报 (草稿)'), '周报 (草稿)');
  assert.equal(mod.isInboxOriginalPath('收集箱/a.pdf'), true);
  assert.equal(mod.isInboxOriginalPath('收集箱/转换结果/a.md'), false);
  assert.equal(mod.inboxCapabilityOfExt('md', true), 'video');
  assert.equal(mod.inboxCapabilityOfExt('md', false), 'text');
  assert.equal(mod.inboxCapabilityOfExt('pdf', false), 'pdf');
  assert.equal(mod.inboxCapabilityOfExt('docx', false), 'office');
  assert.equal(mod.inboxCapabilityOfExt('png', false), 'agent-only');
  assert.equal(mod.inboxCapabilityOfExt('zip', false), 'unsupported');
});

test('② LocalStore 与 Repo 具备磁盘状态推导、状态缓存与防降级合并', () => {
  assert.match(localStore, /if\s*\(depth === 0 && name === '转换结果'\)\s*continue;/, '收集箱扫描必须跳过 转换结果 子目录');
  assert.match(localStore, /deriveInboxStatuses\(/, 'LocalStore 必须按磁盘产物与入库副本推导收集箱状态');
  assert.match(localStore, /inboxStatusCache\(/, 'LocalStore 必须支持读取收集箱持久化状态缓存');
  assert.match(localStore, /saveInboxStatusCache\(/, 'LocalStore 必须支持保存收集箱持久化状态缓存');
  assert.match(localStore, /CREATE TABLE IF NOT EXISTS evidence_snapshots/, 'LocalStore 必须建 evidence_snapshots 表');
  assert.match(localStore, /f\.distilled\s*=\s*distilled\.has\(f\.path\)/, 'LocalStore.listFiles 必须返回 distilled 标记');
  assert.match(repo, /mergeInboxStatuses\(/, 'Repo.inboxList 必须使用防降级合并算法');
  assert.match(repo, /saveInboxStatusCache\(/, 'Repo.inboxList 在中枢成功响应后必须刷新状态缓存');
});

test('③ SyncService 对齐 /api/sync/distilled 与快照 distilled 标记', () => {
  assert.match(syncService, /\/api\/sync\/distilled/, 'SyncService 必须调用 /api/sync/distilled 对齐已提炼清单');
  assert.match(syncService, /\/api\/sync\/evidence\?path=/, 'SyncService 必须按差异项拉取 /api/sync/evidence');
  assert.match(syncService, /entry\.distilled === true/, 'SyncService 全量对账必须消费快照里的 distilled 字段');
  assert.match(syncService, /sync_idea_distill_pending/, 'SyncService 必须持久化灵感提炼队列状态');
});

test('④ WebAppScheme 与 ShareIntake 补齐转发、能力识别与成员模式文本直传', () => {
  assert.match(webAppScheme, /path === '\/api\/ideas' \|\| path\.startsWith\('\/api\/ideas\/'\)/, 'hub 模式必须转发 /api/ideas/*');
  assert.match(webAppScheme, /inboxCapabilityOfExt\(/, 'WebAppScheme 不得再把本地收集箱 capability 写死成 unsupported');
  assert.match(webAppScheme, /localJobsPayload\(/, '本地 /api/jobs 必须按 Web 契约输出 active/recent/queue');
  assert.match(webAppScheme, /LocalStore\.instance\.evidence\(/, '/api/pages/:id/evidence 必须读取本地已同步证据账本');
  assert.match(shareIntake, /if\s*\(ShareIntake\.canUseHub\(\)\)\s*\{\s*try\s*\{\s*const filename =/, '成员模式分享纯文本笔记必须优先直传中枢');
});
