import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 原生内置 Agent 工具集真实 SQLite Schema 回归测试：
 * 锁死 files_list / knowledge_status / pages_evidence / pages_list / pages_write
 * 均严格对齐真实数据库表结构与权威账本，避免手写 SQL 出现列/表不存在的运行时报错。
 */

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-native-tools-'));
process.env.DATA_DIR = temp;

let db: any;
let newId: () => string;
let now: () => string;
let vault: typeof import('../lib/vault.js');
let guide: typeof import('../content/agentGuide.js');
let nativeTools: typeof import('./nativeTools.js');

before(async () => {
  const dbModule = await import('../lib/db.js');
  db = dbModule.db;
  newId = dbModule.newId;
  now = dbModule.now;
  dbModule.migrate();
  vault = await import('../lib/vault.js');
  guide = await import('../content/agentGuide.js');
  nativeTools = await import('./nativeTools.js');
});

beforeEach(() => {
  db.prepare('DELETE FROM edges').run();
  db.prepare('DELETE FROM pages_fts').run();
  db.prepare('DELETE FROM files_fts').run();
  db.prepare('DELETE FROM chunks').run();
  db.prepare('DELETE FROM ingest_facts').run();
  db.prepare('DELETE FROM page_contributions').run();
  db.prepare('DELETE FROM source_versions').run();
  db.prepare('DELETE FROM file_extraction_pages').run();
  db.prepare('DELETE FROM file_extractions').run();
  db.prepare('DELETE FROM files').run();
  db.prepare('DELETE FROM pages').run();
  fs.rmSync(vault.safeJoin('原始资料'), { recursive: true, force: true });
  fs.rmSync(vault.safeJoin('Wiki'), { recursive: true, force: true });
});

after(() => {
  try { db.close(); } catch { /* already closed */ }
  fs.rmSync(temp, { recursive: true, force: true });
});

function writeRaw(rel: string, content: string, mtimeMs?: number): void {
  const abs = vault.safeJoin(rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  if (mtimeMs !== undefined) {
    const dt = new Date(mtimeMs);
    fs.utimesSync(abs, dt, dt);
  }
}

function insertIndexedFile(rel: string, text: string, extractionStatus?: string): string {
  const id = newId();
  const ts = now();
  const ext = path.posix.extname(rel).slice(1).toLowerCase();
  const abs = vault.safeJoin(rel);
  const size = fs.existsSync(abs) ? fs.statSync(abs).size : 0;
  db.prepare(
    `INSERT INTO files (id, path, name, ext, size, text, updated_at, deleted)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
  ).run(id, rel, path.posix.basename(rel), ext, size, text, ts);
  if (extractionStatus) {
    db.prepare(
      `INSERT INTO file_extractions (file_id, source_hash, text_hash, status, method, updated_at)
       VALUES (?, 'h1', 't1', ?, 'pdf', ?)`,
    ).run(id, extractionStatus, ts);
  }
  return id;
}

async function execTool(name: string, args: Record<string, unknown> = {}) {
  const registry = nativeTools.resolveNativeToolRegistry();
  return registry.execute(name, JSON.stringify(args), { supportsImage: false });
}

test('files_list 与 knowledge_status：对齐真实表结构与提炼账本，支持 pending/prefix/limit 筛选', async () => {
  const baseTime = Date.now() - 60_000;
  writeRaw('原始资料/文档/项目复盘.md', '项目复盘正文：交付周期缩短至 14 天。', baseTime + 1000);
  writeRaw('原始资料/文档/年报.pdf', '%PDF-1.4 mock', baseTime + 2000);
  writeRaw('原始资料/对话/客户访谈.md', '客户访谈正文：客户要求支持私有化部署。', baseTime + 3000);
  writeRaw('原始资料/文档/扫描件.pdf', '%PDF-1.4 scan', baseTime + 4000);
  // 图片资产不算原始资料
  writeRaw('原始资料/文档/截图.png', 'fake-png', baseTime + 5000);

  insertIndexedFile('原始资料/文档/年报.pdf', '2026 年度营收增长 35%。', 'completed');
  insertIndexedFile('原始资料/文档/扫描件.pdf', '', 'pending');

  // 将「项目复盘.md」标记为已提炼（active source_version）
  db.prepare(
    `INSERT INTO source_versions (id, path, content_hash, status, created_at, activated_at)
     VALUES (?, ?, 'hash-1', 'active', ?, ?)`,
  ).run(newId(), '原始资料/文档/项目复盘.md', now(), now());

  const allRes = await execTool('files_list');
  assert.equal(allRes.ok, true, allRes.text);
  const allData = JSON.parse(allRes.text);
  assert.equal(allData.count, 4, '应列出 4 份原始资料且排除 png 图片资产');
  assert.deepEqual(
    allData.files.map((f: any) => f.path),
    [
      '原始资料/文档/扫描件.pdf',
      '原始资料/对话/客户访谈.md',
      '原始资料/文档/年报.pdf',
      '原始资料/文档/项目复盘.md',
    ],
    '应按最近修改时间倒序排列',
  );
  const byPath = new Map<string, any>(allData.files.map((f: any) => [f.path, f]));
  assert.equal(byPath.get('原始资料/文档/项目复盘.md').distilled, true);
  assert.equal(byPath.get('原始资料/文档/项目复盘.md').extractionStatus, 'md页面');
  assert.equal(byPath.get('原始资料/文档/年报.pdf').extractionStatus, 'completed');
  assert.equal(byPath.get('原始资料/文档/年报.pdf').readable, true);
  assert.equal(byPath.get('原始资料/文档/扫描件.pdf').extractionStatus, 'pending');
  assert.equal(byPath.get('原始资料/文档/扫描件.pdf').readable, false);

  const pendingRes = await execTool('files_list', { pending: true });
  assert.equal(pendingRes.ok, true, pendingRes.text);
  const pendingData = JSON.parse(pendingRes.text);
  assert.equal(pendingData.count, 3, 'pending=true 应包含未提炼的 md 与非 md 资料');
  assert.equal(pendingData.files.some((f: any) => f.path === '原始资料/文档/项目复盘.md'), false);
  assert.equal(pendingData.files.some((f: any) => f.path === '原始资料/对话/客户访谈.md'), true);

  const prefixRes = await execTool('files_list', { prefix: '原始资料/文档/', pending: true, limit: 1 });
  assert.equal(prefixRes.ok, true, prefixRes.text);
  const prefixData = JSON.parse(prefixRes.text);
  assert.equal(prefixData.count, 1);
  assert.equal(prefixData.files[0].path, '原始资料/文档/扫描件.pdf');

  // 也兼容省略「原始资料/」前缀的简写
  const shortPrefixRes = await execTool('files_list', { prefix: '对话/' });
  assert.equal(shortPrefixRes.ok, true, shortPrefixRes.text);
  const shortPrefixData = JSON.parse(shortPrefixRes.text);
  assert.equal(shortPrefixData.count, 1);
  assert.equal(shortPrefixData.files[0].path, '原始资料/对话/客户访谈.md');

  // knowledge_status 必须与 rawFiles 账本口径完全一致
  const statusRes = await execTool('knowledge_status');
  assert.equal(statusRes.ok, true, statusRes.text);
  const statusData = JSON.parse(statusRes.text);
  assert.equal(statusData.rawFiles, 4);
  assert.equal(statusData.pendingFiles, 3);
  assert.equal(statusData.guideVersion, guide.GUIDE_VERSION);
});

test('pages_evidence：读取 pages_write 落账的来源证据，非概念/实体页安全降级', async () => {
  const srcA = '原始资料/文档/来源甲.md';
  const srcB = '原始资料/文档/来源乙.md';
  vault.writePage(srcA, '核心事实甲：星海系统采用双活集群架构，实测可用性达到 99.95%。', { title: '来源甲', type: 'note' });
  vault.writePage(srcB, '核心事实乙：星海系统在华北金融客户完成首批生产切换。', { title: '来源乙', type: 'note' });

  const writeRes = await execTool('pages_write', {
    path: 'Wiki/概念/星海系统.md',
    title: '星海系统',
    type: 'concept',
    tags: ['架构', '核心产品'],
    content: '## 概述\n\n星海系统采用双活集群架构，并在华北金融客户完成首批生产切换。\n',
    evidence: [
      { path: srcA, quote: '星海系统采用双活集群架构，实测可用性达到 99.95%。' },
      { path: srcB, quote: '星海系统在华北金融客户完成首批生产切换。' },
    ],
  });
  assert.equal(writeRes.ok, true, writeRes.text);

  const evRes = await execTool('pages_evidence', { ref: 'Wiki/概念/星海系统.md' });
  assert.equal(evRes.ok, true, evRes.text);
  const evData = JSON.parse(evRes.text);
  assert.equal(evData.page.title, '星海系统');
  assert.equal(evData.sources.length, 2);
  assert.equal(evData.facts.length, 2);
  assert.deepEqual(
    evData.sources.map((s: any) => s.path).sort(),
    [srcA, srcB].sort(),
  );

  // 普通 note 页调用 pages_evidence 不应报错
  vault.writePage('Wiki/笔记/随手记.md', '一条普通笔记', { title: '随手记', type: 'note' });
  const noteEvRes = await execTool('pages_evidence', { ref: 'Wiki/笔记/随手记.md' });
  assert.equal(noteEvRes.ok, true, noteEvRes.text);
  const noteEvData = JSON.parse(noteEvRes.text);
  assert.deepEqual(noteEvData.facts, []);
  assert.deepEqual(noteEvData.sources, []);
});

test('pages_list：支持 prefix / tag / outdated 组合筛选并返回规则版本标记', async () => {
  vault.writePage('Wiki/概念/旧规则概念.md', '正文', { title: '旧规则概念', type: 'concept', tags: ['产品', '核心'] });
  vault.writePage('Wiki/概念/新规则概念.md', '正文', { title: '新规则概念', type: 'concept', tags: ['产品'] });
  vault.writePage('Wiki/实体/示例客户.md', '正文', { title: '示例客户', type: 'entity', tags: ['客户'] });
  vault.writePage('Wiki/笔记/普通笔记.md', '正文', { title: '普通笔记', type: 'note', tags: ['核心'] });

  db.prepare(`UPDATE pages SET guide_version = 1 WHERE path = 'Wiki/概念/旧规则概念.md'`).run();
  db.prepare(`UPDATE pages SET guide_version = ? WHERE path = 'Wiki/概念/新规则概念.md'`).run(guide.GUIDE_VERSION);
  db.prepare(`UPDATE pages SET guide_version = 0 WHERE path = 'Wiki/实体/示例客户.md'`).run();

  const outdatedRes = await execTool('pages_list', { outdated: true });
  assert.equal(outdatedRes.ok, true, outdatedRes.text);
  const outdatedData = JSON.parse(outdatedRes.text);
  assert.equal(outdatedData.guideVersion, guide.GUIDE_VERSION);
  assert.deepEqual(
    outdatedData.pages.map((p: any) => p.path).sort(),
    ['Wiki/实体/示例客户.md', 'Wiki/概念/旧规则概念.md'],
    'outdated=true 只筛选规则落后的概念/实体页，不含普通笔记与最新规则页',
  );
  assert.equal(outdatedData.pages.every((p: any) => p.outdated === true), true);

  const tagRes = await execTool('pages_list', { prefix: 'Wiki/概念/', tag: '核心', outdated: true });
  assert.equal(tagRes.ok, true, tagRes.text);
  const tagData = JSON.parse(tagRes.text);
  assert.equal(tagData.count, 1);
  assert.equal(tagData.pages[0].path, 'Wiki/概念/旧规则概念.md');
});

test('收集箱原生工具：inbox_read 支持 offset/limit 分段读取，暴露 inbox_video_extract 与分块转换 inbox_convert', async () => {
  const registry = nativeTools.resolveNativeToolRegistry();
  const names = registry.definitions.map((d) => d.name);
  assert.ok(names.includes('inbox_read'));
  assert.ok(names.includes('inbox_video_extract'));
  assert.ok(names.includes('inbox_write'));
  assert.ok(names.includes('inbox_convert'), '大文件需要服务端分块转换工具，避免整份原件进入对话上下文');

  const rel = '收集箱/长文档.txt';
  const abs = vault.safeJoin(rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const body = 'A'.repeat(2500) + 'B'.repeat(2500);
  fs.writeFileSync(abs, body, 'utf8');

  const page1 = await execTool('inbox_read', { path: rel, offset: 0, limit: 2500 });
  assert.equal(page1.ok, true, page1.text);
  assert.match(page1.text, /第 1–2500 字 \/ 共 5000 字/);
  assert.match(page1.text, /offset=2500/);

  const page2 = await execTool('inbox_read', { path: rel, offset: 2500, limit: 2500 });
  assert.equal(page2.ok, true, page2.text);
  assert.match(page2.text, /第 2501–5000 字 \/ 共 5000 字/);
  assert.equal(page2.text.includes('还有'), false);
});

test('inbox_read 遇到视频链接占位稿：返回非失败指引，引导直接调用 inbox_video_extract', async () => {
  const rel = '收集箱/视频占位.md';
  writeRaw(rel, [
    '---',
    '类型: video-link',
    '平台: bilibili',
    '链接: https://www.bilibili.com/video/BV18WUAzPE8m',
    '标题: 测试视频',
    '---',
    '',
    '视频链接：https://www.bilibili.com/video/BV18WUAzPE8m',
  ].join('\n'));
  const res = await execTool('inbox_read', { path: rel });
  assert.equal(res.ok, true, '定向指引不应显示为失败');
  assert.match(res.text, /inbox_video_extract/);
  assert.match(res.text, /未读取/);
});

test('inbox_write 分段落盘：more:true 只暂存不落盘，最后一段自动拼接并落盘，不同轮次草稿互不混淆', async () => {
  nativeTools.clearInboxWriteDrafts();
  const registry = nativeTools.resolveNativeToolRegistry();
  const rel = '收集箱/分段长文.md';
  writeRaw(rel, '原件正文');
  const ctx = { supportsImage: false, sessionId: 'sess-chunk', runId: 'run-chunk-1' };
  const derivedDir = vault.safeJoin('收集箱/转换结果');
  const derivedBefore = new Set(fs.existsSync(derivedDir) ? fs.readdirSync(derivedDir) : []);
  const countDerived = () => (fs.existsSync(derivedDir) ? fs.readdirSync(derivedDir).filter((n) => !derivedBefore.has(n)) : []);

  const first = await registry.execute('inbox_write', JSON.stringify({
    path: rel,
    title: '分段标题',
    markdown: '# 分段标题\n\n第一段正文。',
    more: true,
  }), ctx);
  assert.equal(first.ok, true, first.text);
  assert.match(first.text, /已暂存第 1 段/);
  assert.match(first.text, /more: true/);

  const second = await registry.execute('inbox_write', JSON.stringify({
    path: rel,
    markdown: '第二段正文。',
    more: true,
  }), ctx);
  assert.equal(second.ok, true, second.text);
  assert.match(second.text, /已暂存第 2 段/);
  assert.deepEqual(countDerived(), [], 'more:true 只暂存，不应提前落盘产物');

  const third = await registry.execute('inbox_write', JSON.stringify({
    path: rel,
    markdown: '第三段正文。',
  }), ctx);
  assert.equal(third.ok, true, third.text);
  assert.match(third.text, /已写入/);
  const created = countDerived();
  assert.equal(created.length, 1, '最后一段应自动拼接并落盘一份产物');
  const content = fs.readFileSync(path.join(derivedDir, created[0]), 'utf8');
  assert.match(content, /标题: 分段标题/);
  assert.match(content, /第一段正文。\n\n第二段正文。\n\n第三段正文。/);

  // 轮次隔离：另一轮（runId 不同）的直接写入不应拼进上一轮残留草稿
  const stale = await registry.execute('inbox_write', JSON.stringify({
    path: rel,
    markdown: '仅本轮内容。',
    more: true,
  }), ctx);
  assert.equal(stale.ok, true, stale.text);
  const otherRun = await registry.execute('inbox_write', JSON.stringify({
    path: rel,
    title: '新一轮标题',
    markdown: '独立落盘内容。',
  }), { supportsImage: false, sessionId: 'sess-chunk', runId: 'run-chunk-2' });
  assert.equal(otherRun.ok, true, otherRun.text);
  const filesAfterOther = countDerived();
  const latest = filesAfterOther.map((name) => fs.readFileSync(path.join(derivedDir, name), 'utf8'))
    .find((text) => text.includes('独立落盘内容。'));
  assert.ok(latest, '应生成新一轮产物');
  assert.equal(latest.includes('第一段正文。'), false, '新轮次不得拼入上一轮遗留草稿');
  assert.equal(latest.includes('仅本轮内容。'), false, '新轮次不得拼入上一轮未收口草稿');
  nativeTools.clearInboxWriteDrafts();
});

test('无人值守模式（unattended）从工具表剥离 ask_user，禁止后台任务阻塞等待弹窗', async () => {
  const normal = nativeTools.resolveNativeToolRegistry();
  assert.ok(normal.definitions.some((d) => d.name === 'ask_user'));

  const unattended = nativeTools.resolveNativeToolRegistry({ unattended: true });
  assert.equal(unattended.definitions.some((d) => d.name === 'ask_user'), false);
  const blocked = await unattended.execute('ask_user', '{"questions":[{"question":"测试"}]}', { unattended: true });
  assert.equal(blocked.ok, false);
  assert.match(blocked.text, /无人值守/);
});

test('只读模式（read-only）从工具层彻底剥离全部写入、状态变更与外设工具', async () => {
  const { setAgentConfig } = await import('./config.js');
  try {
    setAgentConfig({ permissionMode: 'read-only' });
    const ro = nativeTools.resolveNativeToolRegistry();
    const roNames = new Set(ro.definitions.map((d) => d.name));
    for (const forbidden of [
      'pages_write',
      'pages_rename',
      'pages_move',
      'pages_delete',
      'files_add',
      'chat_save',
      'inbox_convert',
      'inbox_add',
      'inbox_write',
      'names_check',
      'names_propose',
      'names_answer',
      'research_begin',
      'research_submit',
      'doxent_command',
    ]) {
      assert.equal(roNames.has(forbidden), false, `read-only 不应暴露 ${forbidden}`);
      const res = await ro.execute(forbidden, '{}', {});
      assert.equal(res.ok, false, `read-only 不应执行 ${forbidden}`);
      assert.match(res.text, /只读权限模式/);
    }
    assert.equal(roNames.has('knowledge_search'), true);
    assert.equal(roNames.has('pages_read'), true);
    assert.equal(roNames.has('names_list'), true);
  } finally {
    setAgentConfig({ permissionMode: 'danger-full-access' });
  }
});

test('Zod 声明式工具校验：拦截缺必填、错类型、非法枚举，兼容可选字段传 null', async () => {
  const missingRef = await execTool('pages_read', {});
  assert.equal(missingRef.ok, false);
  assert.match(missingRef.text, /工具参数校验失败/);
  assert.match(missingRef.text, /ref 必填/);

  const badType = await execTool('files_list', { limit: 'not-a-number' as any });
  assert.equal(badType.ok, false);
  assert.match(badType.text, /工具参数校验失败/);
  assert.match(badType.text, /limit/);

  const badEnum = await execTool('names_answer', { id: 'chk-1', decision: 'maybe' });
  assert.equal(badEnum.ok, false);
  assert.match(badEnum.text, /allow \/ deny/);

  // 可选字段显式传 null 时优雅兼容为 undefined
  const nullOpt = await execTool('files_list', { prefix: null as any, limit: null as any });
  assert.equal(nullOpt.ok, true, nullOpt.text);
});

test('单工具超时保护与读写分批并行调度：只读并发、写屏障串行、结果严格保序', async () => {
  const { z } = await import('zod');
  const { defineNativeTool } = await import('./toolSchema.js');
  const { executeToolBatch } = await import('./nativeRuntime.js');

  let abortedByTimeout = false;
  const slowTool = defineNativeTool({
    name: 'test_slow_read',
    description: '模拟超时只读工具',
    schema: z.object({}),
    timeoutMs: 40,
    execute: async (_args, ctx) => new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ ok: true, text: 'late' }), 500);
      ctx.signal?.addEventListener('abort', () => {
        abortedByTimeout = true;
        clearTimeout(timer);
      }, { once: true });
    }),
  });
  const timeoutRegistry = nativeTools.resolveNativeToolRegistry({ extraSpecs: [slowTool] });
  const timedOut = await timeoutRegistry.execute('test_slow_read', '{}', {});
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.text, /执行超时/);
  assert.equal(abortedByTimeout, true, '超时必须中止子 AbortSignal');

  // 读写分批并发调度验证：[read1, read2, read3, write1, read4]
  let activeReads = 0;
  let maxObservedReads = 0;
  const timeline: string[] = [];
  const fakeRead = defineNativeTool({
    name: 'test_fast_read',
    description: '并发只读工具',
    schema: z.object({ id: z.string(), delayMs: z.number().int() }),
    execute: async (args) => {
      activeReads += 1;
      maxObservedReads = Math.max(maxObservedReads, activeReads);
      timeline.push(`start:${args.id}`);
      await new Promise((r) => setTimeout(r, args.delayMs));
      activeReads -= 1;
      timeline.push(`end:${args.id}`);
      return { ok: true, text: `res:${args.id}` };
    },
  });
  const fakeWrite = defineNativeTool({
    name: 'test_serial_write',
    description: '写屏障工具',
    write: true,
    schema: z.object({ id: z.string() }),
    execute: async (args) => {
      assert.equal(activeReads, 0, '写工具执行时前面并行只读工具必须已全部结束');
      timeline.push(`write:${args.id}`);
      return { ok: true, text: `wrote:${args.id}` };
    },
  });

  const batchRegistry = nativeTools.resolveNativeToolRegistry({ extraSpecs: [fakeRead, fakeWrite] });
  assert.equal(batchRegistry.isParallelSafe('test_fast_read'), true);
  assert.equal(batchRegistry.isParallelSafe('test_serial_write'), false);
  assert.equal(batchRegistry.isParallelSafe('pages_read'), true);
  assert.equal(batchRegistry.isParallelSafe('pages_write'), false);
  assert.equal(batchRegistry.isParallelSafe('ask_user'), false);

  const batch = await executeToolBatch({
    calls: [
      { id: 'c1', name: 'test_fast_read', arguments: JSON.stringify({ id: 'r1', delayMs: 50 }) },
      { id: 'c2', name: 'test_fast_read', arguments: JSON.stringify({ id: 'r2', delayMs: 10 }) },
      { id: 'c3', name: 'test_fast_read', arguments: JSON.stringify({ id: 'r3', delayMs: 30 }) },
      { id: 'c4', name: 'test_serial_write', arguments: JSON.stringify({ id: 'w1' }) },
      { id: 'c5', name: 'test_fast_read', arguments: JSON.stringify({ id: 'r4', delayMs: 5 }) },
    ],
    registry: batchRegistry,
    ctx: {},
  });

  assert.ok(maxObservedReads >= 2, `相邻只读工具应真实并行，实测峰值并发=${maxObservedReads}`);
  assert.deepEqual(
    batch.map((item) => [item.call.id, item.outcome.text]),
    [
      ['c1', 'res:r1'],
      ['c2', 'res:r2'],
      ['c3', 'res:r3'],
      ['c4', 'wrote:w1'],
      ['c5', 'res:r4'],
    ],
    '返回顺序必须严格对齐原始 toolCalls，不因并行耗时差异乱序',
  );
  assert.ok(timeline.indexOf('end:r1') < timeline.indexOf('write:w1'));
  assert.ok(timeline.indexOf('write:w1') < timeline.indexOf('start:r4'));
});

test('双模渲染：原生 get_guide / list_skills / read_skill 零 engram CLI 残留且不包含外部 CLI 手册', async () => {
  const guideRes = await execTool('get_guide');
  assert.equal(guideRes.ok, true);
  assert.equal(/\bengram\s+(?:pages|files|inbox|names|research|search|status|guide|skill|chat|ask)\b/.test(guideRes.text), false);
  assert.match(guideRes.text, /pages_write/);
  assert.match(guideRes.text, /files_list/);
  assert.equal(guideRes.text.includes('Engram 不内置任何 AI'), false);

  const skillsRes = await execTool('list_skills');
  assert.equal(skillsRes.ok, true);
  const skillsData = JSON.parse(skillsRes.text);
  const skillNames = skillsData.skills.map((s: any) => s.name);
  assert.equal(skillNames.includes('engram'), false, '内置 Agent 不应看到外部 CLI 登录手册 skill');
  assert.ok(skillNames.includes('kb-ingest-discipline'));
  assert.ok(skillNames.includes('customer-research'));

  for (const name of skillNames) {
    const res = await execTool('read_skill', { name });
    assert.equal(res.ok, true, `read_skill(${name}) 应成功`);
    assert.equal(
      /\bengram\s+(?:pages|files|inbox|names|research|search|status|guide|skill|chat|ask)\b/.test(res.text),
      false,
      `原生模式技能 ${name} 不应残留 engram CLI 语法`,
    );
  }

  // 兼容旧别名 engram-customer-research
  const aliasRes = await execTool('read_skill', { name: 'engram-customer-research' });
  assert.equal(aliasRes.ok, true);
  assert.match(aliasRes.text, /research_begin/);
});
