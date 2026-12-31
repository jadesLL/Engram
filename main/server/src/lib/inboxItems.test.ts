import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 收集箱列表状态口径（/api/inbox/items 与 CLI engram inbox list 共用）：
 * 产物在磁盘上就是「已转换」，失败任务不能盖住后来补写的产物（Agent 通道写产物没有 job 行）。
 */

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-inbox-items-'));
process.env.DATA_DIR = temp;

let BRAIN_DIR = '';
let db: any;
let RAW_DOC_DIR = '';
let listInboxItems: typeof import('./inboxItems.js').listInboxItems;
let writeInboxMarkdown: typeof import('../pipeline/inboxConvert.js').writeInboxMarkdown;
let adoptInboxItem: typeof import('../pipeline/inboxConvert.js').adoptInboxItem;

before(async () => {
  BRAIN_DIR = (await import('../config.js')).BRAIN_DIR;
  (await import('../config.js')).ensureDirs();
  RAW_DOC_DIR = (await import('./rawSections.js')).RAW_DOC_DIR;
  db = (await import('./db.js')).db;
  (await import('./db.js')).migrate();
  ({ listInboxItems } = await import('./inboxItems.js'));
  ({ writeInboxMarkdown, adoptInboxItem } = await import('../pipeline/inboxConvert.js'));
});

after(() => {
  try { db.close(); } catch { /* already closed */ }
  fs.rmSync(temp, { recursive: true, force: true });
});

function plant(name: string, content = '原件正文'): string {
  const rel = `收集箱/${name}`;
  fs.writeFileSync(path.join(BRAIN_DIR, ...rel.split('/')), content, 'utf8');
  return rel;
}

function insertJob(
  rel: string,
  status: string,
  error: string | null = null,
  updatedAt = new Date().toISOString()
): number {
  const result = db.prepare(
    `INSERT INTO jobs(kind,payload,status,error,created_at,stage,progress,detail,updated_at)
     VALUES('inbox_convert',? ,?,?,?, '语义转换', 60, '', ?)`
  ).run(JSON.stringify({ path: rel }), status, error, updatedAt, updatedAt);
  return Number(result.lastInsertRowid);
}

beforeEach(() => {
  fs.rmSync(path.join(BRAIN_DIR, '收集箱'), { recursive: true, force: true });
  fs.rmSync(path.join(BRAIN_DIR, '原始资料'), { recursive: true, force: true });
  fs.mkdirSync(path.join(BRAIN_DIR, '收集箱', '转换结果'), { recursive: true });
  db.prepare(`DELETE FROM jobs WHERE kind = 'inbox_convert'`).run();
  db.prepare(`DELETE FROM assistant_runs`).run();
  db.prepare(`DELETE FROM assistant_messages`).run();
  db.prepare(`DELETE FROM assistant_sessions`).run();
});

test('失败任务之后 Agent 通道补写了产物：列表显示已转换，不再显示失败', () => {
  const rel = plant('业绩表.xlsx');
  // 任务时间明确早于产物写入：容器 overlayfs 的 mtime 粒度较粗，不钉住会偶发「失败晚于产物」
  const jobId = insertJob(rel, 'failed', '模型没有返回内容', new Date(Date.now() - 60_000).toISOString());
  writeInboxMarkdown(rel, '# 业绩表\n\n数据', undefined, { title: '业绩表' });

  const item = listInboxItems().items.find((entry) => entry.path === rel);
  assert.ok(item);
  assert.equal(item.status, 'converted');
  assert.equal(item.error, '', '产物已在，旧失败原因不该再当现状展示');
  assert.equal(item.jobId, jobId, '仍保留那次任务 id 供“查看过程”');
  assert.match(item.derivedPath || '', /^收集箱\/转换结果\//);
});

test('已转换后再转失败：状态仍是已转换、旧产物保留，只带出「上次重新转换失败」', () => {
  const rel = plant('周报.docx');
  const written = writeInboxMarkdown(rel, '# 周报\n\n第一版', undefined, { title: '周报' });
  // 产物 mtime 明确早于失败任务：模拟「先有产物，后来重新转换失败」
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(path.join(BRAIN_DIR, ...written.derivedPath.split('/')), past, past);
  const jobId = insertJob(rel, 'failed', '模型没有返回内容');

  const item = listInboxItems().items.find((entry) => entry.path === rel);
  assert.ok(item);
  assert.equal(item.status, 'converted', '旧产物仍可用，状态不该掉成失败');
  assert.equal(item.derivedPath, written.derivedPath);
  assert.equal(item.error, '模型没有返回内容', '界面要能提示上次重新转换失败');
  assert.equal(item.jobId, jobId, '失败任务的会话仍可查看');
});

test('已入库后再转失败：仍是已入库，旧产物与知识库副本都不动', () => {
  const rel = plant('方案.pdf');
  const written = writeInboxMarkdown(rel, '# 方案\n\n第一版', undefined, { title: '方案' });
  const adopted = adoptInboxItem(rel);
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(path.join(BRAIN_DIR, ...written.derivedPath.split('/')), past, past);
  insertJob(rel, 'failed', '视频模型超时');

  const item = listInboxItems().items.find((entry) => entry.path === rel);
  assert.ok(item);
  assert.equal(item.status, 'adopted');
  assert.equal(item.adoptedPath, adopted.pagePath);
  assert.equal(item.error, '视频模型超时');
});

test('转换任务正在跑：即使旧产物在也显示转换中', () => {
  const rel = plant('合同.pdf');
  writeInboxMarkdown(rel, '# 合同\n\n条款');
  insertJob(rel, 'running');
  assert.equal(listInboxItems().items.find((entry) => entry.path === rel)?.status, 'converting');
});

test('失败且没有产物：显示失败与原因；待整理的不带错误', () => {
  const failedRel = plant('失败的.docx');
  insertJob(failedRel, 'failed', '模型没有返回内容');
  const pendingRel = plant('待整理的.txt');

  const items = listInboxItems();
  const failed = items.items.find((entry) => entry.path === failedRel);
  const pending = items.items.find((entry) => entry.path === pendingRel);
  assert.equal(failed?.status, 'failed');
  assert.equal(failed?.error, '模型没有返回内容');
  assert.equal(pending?.status, 'pending');
  assert.equal(pending?.error, '');
});

test('计数与筛选口径同步：converted / adopted / failed / converting 各归其位', () => {
  const done = plant('已完成.txt');
  writeInboxMarkdown(done, '# 已完成');
  const adoptedRel = plant('已入库.txt');
  writeInboxMarkdown(adoptedRel, '# 已入库');
  adoptInboxItem(adoptedRel);
  const failedRel = plant('失败.txt');
  insertJob(failedRel, 'failed', 'x');
  plant('待整理.md');
  writeInboxMarkdown(plant('转换中.txt'), '# 转换中');
  insertJob('收集箱/转换中.txt', 'running');

  const { counts } = listInboxItems();
  assert.equal(counts.all, 5);
  assert.equal(counts.converted, 1);
  assert.equal(counts.adopted, 1);
  assert.equal(counts.converting, 1);
  assert.equal(counts.failed, 1);
  assert.equal(counts.pending, 1);
});

test('已入库：产物副本在 原始资料/文档/ 时状态是 adopted，并带回副本路径', () => {
  const rel = plant('入库合同.txt', '合同正文');
  const written = writeInboxMarkdown(rel, '# 合同\n\n条款');
  assert.equal(listInboxItems().items.find((entry) => entry.path === rel)?.status, 'converted');

  const adopted = adoptInboxItem(rel);
  const item = listInboxItems().items.find((entry) => entry.path === rel);
  assert.equal(item?.status, 'adopted');
  assert.equal(item?.adoptedPath, adopted.pagePath);
  assert.equal(item?.derivedPath, written.derivedPath);

  // 用户在知识库里把副本删了 → 退回已转换（知识库里已经没有它了）
  fs.rmSync(path.join(BRAIN_DIR, adopted.pagePath));
  assert.equal(listInboxItems().items.find((entry) => entry.path === rel)?.status, 'converted');
});

test('已入库判定按来源精确匹配：同名的其他资料不会被当成入库副本', () => {
  const rel = plant('周报.txt', '周报正文');
  const written = writeInboxMarkdown(rel, '# 周报\n\n本周');
  // 知识库里有一份同名、但来源不同的页面
  const sameName = `${RAW_DOC_DIR}/${path.posix.basename(written.derivedPath)}`;
  fs.mkdirSync(path.dirname(path.join(BRAIN_DIR, sameName)), { recursive: true });
  fs.writeFileSync(
    path.join(BRAIN_DIR, sameName),
    '---\n标题: 周报\n来源: 收集箱/别的文件.txt\n---\n\n正文\n',
    'utf8'
  );

  assert.equal(listInboxItems().items.find((entry) => entry.path === rel)?.status, 'converted');
  adoptInboxItem(rel);
  const item = listInboxItems().items.find((entry) => entry.path === rel);
  assert.equal(item?.status, 'adopted');
  assert.match(item?.adoptedPath || '', /周报 \(2\)\.md$/, '撞名时入库落在第二个候选上');
});

test('删掉序号靠前的副本、留下后面的：仍然算已入库', () => {
  const rel = plant('多份.txt', '正文');
  writeInboxMarkdown(rel, '# 多份\n\n正文');
  const first = adoptInboxItem(rel);
  const second = adoptInboxItem(rel);
  fs.rmSync(path.join(BRAIN_DIR, first.pagePath));
  const item = listInboxItems().items.find((entry) => entry.path === rel);
  assert.equal(item?.status, 'adopted');
  assert.equal(item?.adoptedPath, second.pagePath);
});

test('同步带回一份未入库的重复产物：已入库状态不回退，最新产物仍可取用', () => {
  const rel = plant('视频.md', '视频链接占位稿');
  const written = writeInboxMarkdown(rel, '# 电感式编码器\n\n正文', undefined, { title: '电感式编码器原理' });
  const adopted = adoptInboxItem(rel);
  // 旧版中枢按页面冲突裁决生成的副本（原名-时间戳，来源相同、内容近似）：mtime 更新，按「最新产物」会胜出
  const stem = path.posix.basename(written.derivedPath).replace(/\.md$/i, '');
  const conflictRel = `收集箱/转换结果/${stem}-20261129T113101.md`;
  fs.writeFileSync(
    path.join(BRAIN_DIR, ...conflictRel.split('/')),
    `---\n标题: 电感式编码器原理\n类型: note\n来源: ${rel}\n转换日期: 2026-11-29T11:31:01.601Z\n---\n\n正文\n`,
    'utf8'
  );
  const future = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(BRAIN_DIR, ...conflictRel.split('/')), future, future);

  const item = listInboxItems().items.find((entry) => entry.path === rel);
  assert.equal(item?.status, 'adopted', '已入库不能被一份未入库的重复产物顶回未入库');
  assert.equal(item?.adoptedPath, adopted.pagePath);
  assert.equal(item?.derivedPath, conflictRel, '产物预览仍跟随最新一份');
});

test('重新转换换了标题、旧产物被替换：按副本来源仍认已入库', () => {
  const rel = plant('方案.txt', '方案正文');
  const first = writeInboxMarkdown(rel, '# 方案\n\n第一版', undefined, { title: '第一版方案' });
  const adopted = adoptInboxItem(rel);
  // 第二次转换语义标题变了：writeInboxMarkdown 会把旧产物删掉，新产物没有同名副本
  const second = writeInboxMarkdown(rel, '# 方案\n\n第二版', undefined, { title: '第二版方案' });
  assert.notEqual(second.derivedPath, first.derivedPath);
  assert.equal(fs.existsSync(path.join(BRAIN_DIR, ...first.derivedPath.split('/'))), false);

  const item = listInboxItems().items.find((entry) => entry.path === rel);
  assert.equal(item?.status, 'adopted', '副本 frontmatter 的来源仍指向这份原件');
  assert.equal(item?.adoptedPath, adopted.pagePath);
  assert.equal(item?.derivedPath, second.derivedPath, '预览跟随新产物');
});

test('历史遗留的收集箱页面行只标删：磁盘产物与入库副本都不动', async () => {
  const rel = plant('遗留.md', '原件');
  const productRel = '收集箱/转换结果/遗留产物.md';
  fs.writeFileSync(path.join(BRAIN_DIR, ...productRel.split('/')), '---\n来源: 收集箱/遗留.md\n---\n\n正文\n', 'utf8');
  db.prepare(
    `INSERT INTO pages(id, path, title, type, tags, summary, created_at, updated_at, deleted, word_count)
     VALUES('legacy-inbox-page', ?, '遗留产物', 'note', '[]', '', ?, ?, 0, 0)`
  ).run(productRel, new Date().toISOString(), new Date().toISOString());

  const { purgeInboxPageRows } = await import('./vault.js');
  assert.equal(purgeInboxPageRows(), 1);
  const row = db.prepare(`SELECT deleted FROM pages WHERE path = ?`).get(productRel) as { deleted: number };
  assert.equal(row.deleted, 1);
  assert.ok(fs.existsSync(path.join(BRAIN_DIR, ...productRel.split('/'))), '磁盘上的产物不能动');
  assert.ok(fs.existsSync(path.join(BRAIN_DIR, ...rel.split('/'))), '原文不能动');
});

test('内置 Agent 提炼运行态：running 时列表显示 converting 并带 sessionId，failed 且无产物时显示 failed', () => {
  const rel = plant('业绩明细.xlsx', 'xlsx');
  const ts = new Date().toISOString();
  db.prepare(
    `INSERT INTO assistant_sessions(id, title, title_source, created_at, updated_at)
     VALUES('sess-distill-1', '收集箱提炼：业绩明细.xlsx', 'user', ?, ?)`,
  ).run(ts, ts);
  db.prepare(
    `INSERT INTO assistant_messages(id, session_id, role, content, created_at)
     VALUES('msg-1', 'sess-distill-1', 'user', '提炼业绩明细', ?)`,
  ).run(ts);
  db.prepare(
    `INSERT INTO assistant_runs(id, session_id, user_message_id, status, context, created_at, updated_at)
     VALUES('run-distill-1', 'sess-distill-1', 'msg-1', 'running', ?, ?, ?)`,
  ).run(JSON.stringify({ inboxDistillPath: rel }), ts, ts);

  const runningItem = listInboxItems().items.find((entry) => entry.path === rel);
  assert.equal(runningItem?.status, 'converting');
  assert.equal(runningItem?.assistantSessionId, 'sess-distill-1');

  db.prepare(`UPDATE assistant_runs SET status = 'failed', error = '模型超时' WHERE id = 'run-distill-1'`).run();
  const failedItem = listInboxItems().items.find((entry) => entry.path === rel);
  assert.equal(failedItem?.status, 'failed');
  assert.equal(failedItem?.error, '模型超时');
  assert.equal(failedItem?.assistantSessionId, 'sess-distill-1');
});
