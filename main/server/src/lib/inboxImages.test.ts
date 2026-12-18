import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-inbox-images-'));
process.env.DATA_DIR = temp;

let db: any;
let migrate: () => void;
let ensureDirs: () => void;
let syncPageFile: (relPath: string) => any;
let mediaUrl: (parentId: string, name: string) => string;
let localizeInboxMarkdown: typeof import('./inboxImages.js').localizeInboxMarkdown;
let localizeInboxDerivedFile: typeof import('./inboxImages.js').localizeInboxDerivedFile;

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

const originalFetch = globalThis.fetch;
let fetchCalls: string[] = [];
const PUBLIC_HOST = 'https://93.184.216.34';

/** 公网字面量 IP 不触发 DNS；命中 okUrls 返回 PNG，其余 403 */
function stubFetch(okUrls: string[]): void {
  fetchCalls = [];
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    fetchCalls.push(url);
    if (okUrls.some((item) => url.startsWith(item))) {
      return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
    }
    return new Response('nope', { status: 403, headers: { 'content-type': 'text/plain' } });
  }) as typeof fetch;
}

function brainPath(rel: string): string {
  return path.join(temp, 'brain', ...rel.split('/'));
}

before(async () => {
  ({ db, migrate } = await import('./db.js'));
  ({ ensureDirs } = await import('../config.js'));
  ({ syncPageFile } = await import('./vault.js'));
  ({ mediaUrl } = await import('./pageAssets.js'));
  ({ localizeInboxMarkdown, localizeInboxDerivedFile } = await import('./inboxImages.js'));
  migrate();
});

beforeEach(() => {
  db.exec(`
    DELETE FROM chunks;
    DELETE FROM edges;
    DELETE FROM pages_fts;
    DELETE FROM files_fts;
    DELETE FROM pages;
    DELETE FROM files;
  `);
  fs.rmSync(path.join(temp, 'brain'), { recursive: true, force: true });
  ensureDirs();
  globalThis.fetch = originalFetch;
});

after(() => {
  globalThis.fetch = originalFetch;
  try { db.close(); } catch { /* noop */ }
  fs.rmSync(temp, { recursive: true, force: true });
});

test('localizeInboxMarkdown：外链下载到父项资产，正文改写为 /media 引用并保留原图出处', async () => {
  stubFetch([`${PUBLIC_HOST}/`]);
  const remote = `${PUBLIC_HOST}/pic/现场.png`;
  const result = await localizeInboxMarkdown(`正文\n\n![图片](${remote})\n`);
  assert.equal(result.localized, 1);
  assert.deepEqual(result.failed, []);
  assert.ok(result.parentId, '成功本地化后应返回图片父项 id');
  assert.equal(result.markdown.includes(remote), true);
  assert.match(result.markdown, new RegExp(`!\\[图片\\]\\(/media/${result.parentId}/[^)]+ "原图 ${remote.replace(/[.]/g, '\\.')}"\\)`));

  const dir = path.join(temp, 'brain', 'assets', result.parentId!);
  const names = fs.readdirSync(dir);
  assert.equal(names.length, 1);
  assert.match(names[0], /^[0-9a-f]{8}-现场\.png$/);
  assert.equal(result.markdown.includes(mediaUrl(result.parentId!, names[0])), true);
});

test('localizeInboxMarkdown：抓取失败保留外链，不返回父项 id', async () => {
  stubFetch([]);
  const remote = `${PUBLIC_HOST}/gone.png`;
  const source = `![失效](${remote})`;
  const result = await localizeInboxMarkdown(source);
  assert.equal(result.localized, 0);
  assert.equal(result.parentId, null);
  assert.equal(result.markdown, source);
  assert.equal(result.failed.length, 1);
  assert.match(result.failed[0].reason, /HTTP 403/);
});

test('localizeInboxDerivedFile：历史产物首次读取即自愈，写入 id 且重复调用幂等', async () => {
  stubFetch([`${PUBLIC_HOST}/`]);
  const rel = '收集箱/转换结果/2026.12.18_旧稿.md';
  const abs = brainPath(rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const remote = `${PUBLIC_HOST}/legacy.jpg`;
  fs.writeFileSync(abs, [
    '---',
    '标题: 旧稿',
    '类型: note',
    '来源: 收集箱/旧稿.html',
    '转换版本: semantic-v2',
    '---',
    '',
    '# 旧稿',
    '',
    `![老图](${remote})`,
    '',
  ].join('\n'), 'utf8');

  const first = await localizeInboxDerivedFile(rel);
  assert.equal(first.changed, true);
  assert.equal(first.localized, 1);
  const raw = fs.readFileSync(abs, 'utf8');
  const id = /^id:\s*(\S+)\s*$/m.exec(raw)?.[1] || '';
  assert.ok(id, '应在 frontmatter 写入图片父项 id');
  assert.equal(first.parentId, id);
  assert.ok(raw.includes(`/media/${id}/`));
  assert.equal(raw.includes(remote), true, '原图 URL 留在 title 里');
  assert.ok(fs.existsSync(path.join(temp, 'brain', 'assets', id)));

  const second = await localizeInboxDerivedFile(rel);
  assert.equal(second.changed, false);
  assert.equal(second.localized, 0);
  assert.equal(fetchCalls.length, 1, '第二次读取不应重新下载');
});

test('入库沿用转换稿的 frontmatter id：图片引用与资产目录保持一致', async () => {
  stubFetch([`${PUBLIC_HOST}/`]);
  const rel = '收集箱/转换结果/待入库.md';
  const abs = brainPath(rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, [
    '---',
    '标题: 待入库',
    '类型: note',
    '来源: 收集箱/待入库.html',
    '---',
    '',
    `![图](${PUBLIC_HOST}/keep.png)`,
    '',
  ].join('\n'), 'utf8');
  const localized = await localizeInboxDerivedFile(rel);
  const raw = fs.readFileSync(abs, 'utf8');
  const id = /^id:\s*(\S+)\s*$/m.exec(raw)?.[1] || '';

  const target = '原始资料/文档/2026.12.18_待入库.md';
  const targetAbs = brainPath(target);
  fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
  fs.writeFileSync(targetAbs, raw, 'utf8');
  const meta = syncPageFile(target);
  assert.equal(meta.id, id);
  assert.equal(localized.parentId, id);
  assert.ok(fs.existsSync(path.join(temp, 'brain', 'assets', id)));
  assert.ok(raw.includes(`/media/${id}/`));
});
