import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import multipart from '@fastify/multipart';

/**
 * 收集箱：接受任意格式，且在「入库」之前必须与知识库彻底隔离——
 * 不入库、不进文件树、不写 FTS、检索不到、通用文件接口（内置浏览）一律拒绝。
 * 这些断言就是那句需求「不能被提炼和引用」的可执行版本。
 */

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-inbox-routes-'));
process.env.DATA_DIR = temp;

let app: ReturnType<typeof Fastify>;
let db: any;
let token = '';
let BRAIN_DIR = '';
let INBOX_DIR_REL = '';

/** 手搓 multipart（与 assets.test.ts 同一套写法，避免为测试引额外依赖） */
function form(
  fields: Record<string, string>,
  files: Array<{ filename: string; content: Buffer; type?: string }>
): { payload: Buffer; headers: Record<string, string> } {
  const boundary = `----engraminbox${Math.random().toString(16).slice(2)}`;
  const chunks: Buffer[] = [];
  for (const [key, value] of Object.entries(fields)) {
    chunks.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`
    ));
  }
  for (const file of files) {
    chunks.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${file.filename}"\r\n`
      + `Content-Type: ${file.type || 'application/octet-stream'}\r\n\r\n`
    ));
    chunks.push(file.content);
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    payload: Buffer.concat(chunks),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

before(async () => {
  const dbModule = await import('../lib/db.js');
  db = dbModule.db;
  const config = await import('../config.js');
  BRAIN_DIR = config.BRAIN_DIR;
  ({ INBOX_DIR: INBOX_DIR_REL } = await import('../lib/brainPaths.js'));
  config.ensureDirs();
  dbModule.migrate();

  const [{ inboxRoutes }, { fileRoutes }] = await Promise.all([
    import('./inbox.js'),
    import('./files.js'),
  ]);
  app = Fastify();
  await app.register(jwt, { secret: 'inbox-route-test-secret' });
  await app.register(multipart, { limits: { fileSize: 20 * 1024 * 1024 } });
  await app.register(inboxRoutes);
  await app.register(fileRoutes);
  await app.ready();
  token = app.jwt.sign({ sub: 'owner' });
});

after(async () => {
  await app.close();
  try { db.close(); } catch { /* already closed */ }
  fs.rmSync(temp, { recursive: true, force: true });
});

const auth = () => ({ authorization: `Bearer ${token}` });

async function upload(files: Array<{ filename: string; content: Buffer; type?: string }>, dir?: string) {
  const req = form(dir ? { dir } : {}, files);
  return app.inject({
    method: 'POST',
    url: '/api/inbox/upload',
    headers: { ...auth(), ...req.headers },
    payload: req.payload,
  });
}

test('任意格式都能收：可执行文件、图片、音视频一律落进收集箱', async () => {
  const res = await upload([
    { filename: '安装包.exe', content: Buffer.from('MZ binary') },
    { filename: '现场照片.png', content: Buffer.from('fake png') },
    { filename: '评审录音.m4a', content: Buffer.from('fake audio') },
  ]);
  assert.equal(res.statusCode, 200);
  const saved = res.json().saved as any[];
  assert.equal(saved.length, 3);
  for (const name of ['安装包.exe', '现场照片.png', '评审录音.m4a']) {
    assert.equal(fs.existsSync(path.join(BRAIN_DIR, INBOX_DIR_REL, name)), true, `${name} 应落盘`);
  }
});

test('同名不覆盖：第二份自动加序号', async () => {
  await upload([{ filename: '合同.pdf', content: Buffer.from('v1') }]);
  await upload([{ filename: '合同.pdf', content: Buffer.from('v2') }]);
  const first = fs.readFileSync(path.join(BRAIN_DIR, INBOX_DIR_REL, '合同.pdf'), 'utf8');
  const second = fs.readFileSync(path.join(BRAIN_DIR, INBOX_DIR_REL, '合同 (2).pdf'), 'utf8');
  assert.equal(first, 'v1');
  assert.equal(second, 'v2');
});

test('对话附件（scope=chat）：落隐藏目录，不出现在收集箱列表', async () => {
  const req = form({ scope: 'chat' }, [
    { filename: '粘贴图片.png', content: Buffer.from('fake png'), type: 'image/png' },
  ]);
  const res = await app.inject({
    method: 'POST',
    url: '/api/inbox/upload',
    headers: { ...auth(), ...req.headers },
    payload: req.payload,
  });
  assert.equal(res.statusCode, 200, res.body);
  const saved = res.json().saved as any[];
  assert.equal(saved.length, 1);
  assert.match(saved[0].path, /^收集箱\/\.对话附件\/\d{8}\/粘贴图片\.png$/);
  assert.equal(fs.existsSync(path.join(BRAIN_DIR, saved[0].path)), true, '附件应落在隐藏目录');
  assert.equal(
    fs.existsSync(path.join(BRAIN_DIR, INBOX_DIR_REL, '粘贴图片.png')),
    false,
    '不应留在收集箱根',
  );

  const list = await app.inject({ method: 'GET', url: '/api/inbox/items', headers: auth() });
  assert.equal(
    (list.json().items as any[]).some((item) => item.name === '粘贴图片.png'),
    false,
    '对话附件不能出现在收集箱列表',
  );
});

test('网址抓取拒绝本地与非网页地址', async () => {
  for (const url of ['http://127.0.0.1/', 'file:///tmp/secret', 'http://[::1]/', '只有标题没有链接', '推荐内网页面 http://127.0.0.1/admin 快来看']) {
    const res = await app.inject({
      method: 'POST', url: '/api/inbox/fetch-url', headers: auth(), payload: { url },
    });
    assert.equal(res.statusCode, 400, url);
  }
});

test('网址抓取自动从平台分享文案中筛选链接（抖音/B站分享文本）', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error('offline-test');
  }) as typeof fetch;
  try {
    const share = '4.87 复制打开抖音，看看【测试作者的作品】知识库使用技巧 https://v.douyin.com/iRNBho6u/ 07/15 G@i.cA';
    const res = await app.inject({
      method: 'POST',
      url: '/api/inbox/fetch-url',
      headers: auth(),
      payload: { url: share },
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    assert.equal(body.sourceUrl, 'https://v.douyin.com/iRNBho6u/');
    assert.equal(body.videoLink?.platform, 'douyin');
    assert.equal(body.videoLink?.link, 'https://v.douyin.com/iRNBho6u/');
    assert.ok(body.saved?.path);
    const md = fs.readFileSync(path.join(BRAIN_DIR, body.saved.path), 'utf8');
    assert.match(md, /^链接: https:\/\/v\.douyin\.com\/iRNBho6u\/$/m);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('列表按状态分组：有转换产物即视为已转换，产物本身不作为条目', async () => {
  const derivedDir = path.join(BRAIN_DIR, INBOX_DIR_REL, '转换结果');
  fs.mkdirSync(derivedDir, { recursive: true });
  fs.writeFileSync(path.join(derivedDir, '2026.09.24_合同要点.md'), '---\n标题: 合同要点\n来源: 收集箱/合同.pdf\n---\n\n# 合同要点\n');

  const res = await app.inject({ method: 'GET', url: '/api/inbox/items', headers: auth() });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  const contract = body.items.find((item: any) => item.name === '合同.pdf');
  assert.equal(contract.status, 'converted');
  assert.equal(contract.derivedPath, `${INBOX_DIR_REL}/转换结果/2026.09.24_合同要点.md`);
  const names = body.items.map((item: any) => item.name);
  assert.equal(names.includes('合同.md'), false, '转换产物不应作为收集箱条目');
  assert.equal(body.counts.converted >= 1, true);
});

test('GET /api/inbox/derived：旧转换稿的微信外链图首次读取就本地化并改写引用', async () => {
  const sourceRel = `${INBOX_DIR_REL}/旧微信文章.html`;
  fs.writeFileSync(path.join(BRAIN_DIR, sourceRel), '<p>原件</p>');
  const derivedDir = path.join(BRAIN_DIR, INBOX_DIR_REL, '转换结果');
  fs.mkdirSync(derivedDir, { recursive: true });
  const remote = 'https://93.184.216.34/pic/wechat.png';
  fs.writeFileSync(
    path.join(derivedDir, '2026.12.18_旧微信文章.md'),
    `---\n标题: 旧微信文章\n来源: ${sourceRel}\n---\n\n![配图](${remote})\n`
  );
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(png, { status: 200, headers: { 'content-type': 'image/png' } })) as typeof fetch;
  try {
    const res = await app.inject({
      method: 'GET',
      url: '/api/inbox/derived?path=' + encodeURIComponent(sourceRel),
      headers: auth(),
    });
    assert.equal(res.statusCode, 200, res.body);
    const markdown = res.json().markdown as string;
    const id = /^id:\s*(\S+)\s*$/m.exec(markdown)?.[1] || '';
    assert.ok(id, '图片父项 id 应写进 frontmatter');
    assert.match(markdown, new RegExp(`!\\[配图\\]\\(/media/${id}/[^)]+ "原图 ${remote.replace(/[.]/g, '\\.')}"\\)`));
    const assetDir = path.join(BRAIN_DIR, 'assets', id);
    assert.equal(fs.existsSync(assetDir), true);
    assert.equal(fs.readdirSync(assetDir).length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('已转换的条目支持重新提炼：统一走内置 Agent 新建会话并挂接运行态', async () => {
  const rel = `${INBOX_DIR_REL}/重转样本.txt`;
  fs.mkdirSync(path.join(BRAIN_DIR, INBOX_DIR_REL), { recursive: true });
  fs.writeFileSync(path.join(BRAIN_DIR, INBOX_DIR_REL, '重转样本.txt'), '第一版正文');
  const derivedDir = path.join(BRAIN_DIR, INBOX_DIR_REL, '转换结果');
  fs.mkdirSync(derivedDir, { recursive: true });
  fs.writeFileSync(
    path.join(derivedDir, '2026.09.24_重转样本.md'),
    '---\n标题: 重转样本\n来源: 收集箱/重转样本.txt\n---\n\n# 第一版\n'
  );
  const { setSetting } = await import('../lib/db.js');
  const { cancelRun } = await import('../assistant/runner.js');
  const originalFetch = globalThis.fetch;
  // 配置临时 Agent 密钥并用离线 mock 拦截模型请求，避免发出外部网络调用
  setSetting('native_agent_models', JSON.stringify({
    version: 1,
    official: { apiKeyEnv: 'DEEPSEEK_API_KEY', models: [{ id: 'deepseek-chat', inputModalities: ['text'] }] },
    providers: {},
    default: { provider: 'deepseek-official', model: 'deepseek-chat' },
    keys: { DEEPSEEK_API_KEY: 'sk-test-inbox-convert' },
  }));
  globalThis.fetch = (async () =>
    new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })) as typeof fetch;

  let runId = '';
  try {
    const res = await app.inject({
      method: 'POST', url: '/api/inbox/convert', headers: auth(), payload: { paths: [rel] },
    });
    assert.equal(res.statusCode, 200, res.body);
    const queued = res.json().queued as { path: string; jobId: number; sessionId: string; runId: string }[];
    assert.equal(queued.length, 1);
    assert.ok(queued[0].sessionId, '应新建真实 Agent 会话');
    assert.ok(queued[0].runId, '应返回真实 Agent 运行 ID');
    runId = queued[0].runId;
    const runRow = db.prepare('SELECT session_id, context FROM assistant_runs WHERE id = ?').get(runId) as {
      session_id: string;
      context: string;
    };
    assert.equal(runRow.session_id, queued[0].sessionId);
    assert.equal(JSON.parse(runRow.context).inboxDistillPath, rel);
  } finally {
    if (runId) await cancelRun(runId);
    globalThis.fetch = originalFetch;
    db.prepare(`DELETE FROM settings WHERE key = 'native_agent_models'`).run();
  }
});

test('入库后状态变 adopted：带回知识库副本，计数进已入库', async () => {
  const derivedDir = path.join(BRAIN_DIR, INBOX_DIR_REL, '转换结果');
  fs.mkdirSync(derivedDir, { recursive: true });
  fs.writeFileSync(path.join(BRAIN_DIR, INBOX_DIR_REL, '入库样本.txt'), '原件正文');
  fs.writeFileSync(
    path.join(derivedDir, '2026.09.24_入库样本.md'),
    '---\n标题: 入库样本\n来源: 收集箱/入库样本.txt\n---\n\n正文\n'
  );

  const adopted = await app.inject({
    method: 'POST', url: '/api/inbox/adopt', headers: auth(), payload: { path: `${INBOX_DIR_REL}/入库样本.txt` },
  });
  assert.equal(adopted.statusCode, 200, adopted.body);
  const pagePath = adopted.json().pagePath as string;

  const res = await app.inject({ method: 'GET', url: '/api/inbox/items', headers: auth() });
  const body = res.json();
  const item = body.items.find((entry: any) => entry.name === '入库样本.txt');
  assert.equal(item.status, 'adopted');
  assert.equal(item.adoptedPath, pagePath);
  assert.equal(body.counts.adopted, 1);
  // 原件与产物仍留在收集箱（入库是复制）
  assert.equal(fs.existsSync(path.join(BRAIN_DIR, INBOX_DIR_REL, '入库样本.txt')), true);
});

test('收集箱里的 .md（原件与产物）不会被建成知识库页面', async () => {
  fs.writeFileSync(path.join(BRAIN_DIR, INBOX_DIR_REL, '随手记.md'), '# 随手记\n不该出现在知识库\n');
  const { scanVault, listTree } = await import('../lib/vault.js');
  await scanVault();

  const page = db
    .prepare(`SELECT id FROM pages WHERE path LIKE ?`)
    .get(`${INBOX_DIR_REL}/%`);
  assert.equal(page, undefined, '收集箱内容不应有 pages 行');

  const flat = JSON.stringify(listTree());
  assert.equal(flat.includes(INBOX_DIR_REL), false, '收集箱不应出现在目录树里');
});

test('检索不到收集箱内容（即使有人给它建了 files 行）', async () => {
  const { hybridSearch } = await import('../retrieval/hybrid.js');
  const { ftsSegment } = await import('../lib/fts.js');

  // 正常路径下根本不会有这行（ensureFileRecord 直接拒收），这里手动造一条模拟漏网之鱼
  const id = 'inbox-leak-test';
  const rel = `${INBOX_DIR_REL}/泄漏样本.pdf`;
  db.prepare(
    `INSERT INTO files(id, path, name, ext, size, text, updated_at, deleted)
     VALUES(?, ?, '泄漏样本.pdf', 'pdf', 10, '独一无二的关键词斑马线', ?, 0)`
  ).run(id, rel, new Date().toISOString());
  db.prepare(`INSERT INTO files_fts(name, content, file_id) VALUES(?, ?, ?)`)
    .run(ftsSegment('泄漏样本.pdf'), ftsSegment('独一无二的关键词斑马线'), id);

  const hits = await hybridSearch('斑马线', 10);
  assert.equal(hits.some((hit: any) => hit.path === rel), false, '收集箱内容不得被检索命中');
  assert.equal(hits.some((hit: any) => hit.refId === id), false);
});

test('不接受文字提取：收集箱条目不进 files 表', async () => {
  const { scheduleFileExtraction } = await import('../pipeline/fileExtraction.js');
  const rel = `${INBOX_DIR_REL}/扫描件.pdf`;
  fs.writeFileSync(path.join(BRAIN_DIR, rel), '%PDF-1.4 fake');
  const scheduled = scheduleFileExtraction(rel, { mode: 'auto' });
  assert.equal(scheduled.fileId, '');
  assert.equal(scheduled.jobId, undefined);
  const row = db.prepare(`SELECT id FROM files WHERE path = ?`).get(rel);
  assert.equal(row, undefined);
});

test('不支持内置浏览：通用文件接口拒绝收集箱路径', async () => {
  const target = `${INBOX_DIR_REL}/现场照片.png`;
  for (const url of [
    `/api/files/preview?path=${encodeURIComponent(target)}`,
    `/api/files/content?path=${encodeURIComponent(target)}`,
    `/api/files/raw?path=${encodeURIComponent(target)}`,
    `/api/files/download?path=${encodeURIComponent(target)}`,
    `/api/files/list?dir=${encodeURIComponent(INBOX_DIR_REL)}`,
  ]) {
    const res = await app.inject({ method: 'GET', url, headers: auth() });
    assert.equal(res.statusCode, 403, `${url} 应被拒绝`);
    assert.match(res.json().error, /收集箱/);
  }
});

test('下载原件：附件流返回，内容一致', async () => {
  const target = `${INBOX_DIR_REL}/安装包.exe`;
  const res = await app.inject({
    method: 'GET',
    url: `/api/inbox/download?path=${encodeURIComponent(target)}`,
    headers: auth(),
  });
  assert.equal(res.statusCode, 200);
  assert.match(String(res.headers['content-disposition']), /attachment/);
  assert.equal(res.rawPayload.toString('utf8'), 'MZ binary');
});

test('越界路径被拒：只能操作收集箱内的文件', async () => {
  const res = await app.inject({
    method: 'GET',
    url: `/api/inbox/download?path=${encodeURIComponent('原始资料/别人的资料.pdf')}`,
    headers: auth(),
  });
  assert.equal(res.statusCode, 400);
});

test('移除收集箱条目：进回收站而不是直接删掉', async () => {
  await upload([{ filename: '待移除.zip', content: Buffer.from('zip') }]);
  const target = `${INBOX_DIR_REL}/待移除.zip`;
  const res = await app.inject({
    method: 'DELETE',
    url: '/api/inbox/items',
    headers: auth(),
    payload: { path: target },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(fs.existsSync(path.join(BRAIN_DIR, target)), false);
  const trash = fs.readdirSync(path.join(BRAIN_DIR, '.trash'));
  assert.equal(trash.some((name) => name.endsWith('待移除.zip')), true, '应能在回收站里找到');
});

/**
 * 手机端（Android 本地优先版）只持同步成员令牌，收集箱由它整套窄代理到中枢：
 * 这一道门必须认成员 token，否则真机上「收集箱」全部 401（此前只挂 requireAuth 就是这样）。
 * 同时钉住「没有松开」：未鉴权的请求仍然 401。
 */
test('同步成员令牌也能用收集箱（手机端唯一凭据）', async () => {
  const { createPeer } = await import('../sync/store.js');
  const peer = createPeer('手机', `lsync_${'m'.repeat(24)}`);
  const memberAuth = { authorization: `Bearer ${peer.token}` };

  const list = await app.inject({ method: 'GET', url: '/api/inbox/items', headers: memberAuth });
  assert.equal(list.statusCode, 200, '成员令牌应能列收集箱');

  const req = form({}, [{ filename: '手机传的.pdf', content: Buffer.from('pdf') }]);
  const uploaded = await app.inject({
    method: 'POST',
    url: '/api/inbox/upload',
    headers: { ...memberAuth, ...req.headers },
    payload: req.payload,
  });
  assert.equal(uploaded.statusCode, 200, '成员令牌应能往收集箱传文件');

  const removed = await app.inject({
    method: 'DELETE',
    url: '/api/inbox/items',
    headers: memberAuth,
    payload: { path: `${INBOX_DIR_REL}/手机传的.pdf` },
  });
  assert.equal(removed.statusCode, 200, '成员令牌应能移除收集箱条目');

  const anonymous = await app.inject({ method: 'GET', url: '/api/inbox/items' });
  assert.equal(anonymous.statusCode, 401, '未鉴权仍然拒绝');
});

/** 与浏览器 FormData 同序的 multipart：文件 part 在前、字段在后（sourceUrl 就是这样发的） */
function formFileThenField(
  file: { filename: string; content: Buffer; type?: string },
  fields: Record<string, string>
): { payload: Buffer; headers: Record<string, string> } {
  const boundary = `----engraminboxlate${Math.random().toString(16).slice(2)}`;
  const chunks: Buffer[] = [];
  chunks.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${file.filename}"\r\n`
    + `Content-Type: ${file.type || 'application/octet-stream'}\r\n\r\n`
  ));
  chunks.push(file.content);
  chunks.push(Buffer.from('\r\n'));
  for (const [key, value] of Object.entries(fields)) {
    chunks.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`
    ));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    payload: Buffer.concat(chunks),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

/**
 * 客户端（桌面端/手机端）渲染后保存网页：文件 part 在前、sourceUrl 字段在后。
 * 回归：曾经在文件落盘时就读 sourceUrl（此时还没解析到），注释整段丢失。
 */
test('渲染后保存：sourceUrl 排在文件之后也要追加来源注释，且不碰二进制原件', async () => {
  const rendered = '这篇帖子已经由本机浏览器渲染出正文，'.repeat(40); // 远超「渲染后仍没有正文」的下限
  const html = Buffer.from(
    `<!doctype html><html><body><div id="app"><h1>标题</h1><p>${rendered}</p></div></body></html>`,
    'utf8'
  );
  const req = formFileThenField(
    { filename: '渲染页.html', content: html, type: 'text/html' },
    { sourceUrl: 'https://example.com/post' }
  );
  const res = await app.inject({
    method: 'POST',
    url: '/api/inbox/upload',
    headers: { ...auth(), ...req.headers },
    payload: req.payload,
  });
  assert.equal(res.statusCode, 200);
  const saved = res.json().saved as any[];
  assert.equal(saved.length, 1);
  const written = fs.readFileSync(path.join(BRAIN_DIR, INBOX_DIR_REL, '渲染页.html'), 'utf8');
  assert.ok(written.startsWith('<!doctype html>'), '原文要完整保留');
  assert.match(written, /<!-- Engram source URL: https:\/\/example\.com\/post -->/, '来源注释要补上');
  assert.equal(saved[0].size, Buffer.byteLength(written), '回执里的体积要含追加的注释');

  const pdf = Buffer.from('%PDF-1.4 fake', 'latin1');
  const binReq = formFileThenField(
    { filename: '带来源的扫描件.pdf', content: pdf, type: 'application/pdf' },
    { sourceUrl: 'https://example.com/post' }
  );
  const binRes = await app.inject({
    method: 'POST',
    url: '/api/inbox/upload',
    headers: { ...auth(), ...binReq.headers },
    payload: binReq.payload,
  });
  assert.equal(binRes.statusCode, 200);
  assert.deepEqual(
    fs.readFileSync(path.join(BRAIN_DIR, INBOX_DIR_REL, '带来源的扫描件.pdf')),
    pdf,
    '非 HTML 原件一个字节都不能改'
  );
});

test('渲染后依然没有正文（过期分享页）：如实拒绝，且不留这份空壳', async () => {
  const nav = '首页 社区 加速器 语音 工坊 加入我们 登录 '.repeat(6);
  const html = Buffer.from(
    `<!doctype html><html><body><div id="app" data-v-app=""><nav>${nav}</nav></div></body></html>`,
    'utf8'
  );
  const req = formFileThenField(
    { filename: '过期分享页.html', content: html, type: 'text/html' },
    { sourceUrl: 'https://example.com/expired' }
  );
  const res = await app.inject({
    method: 'POST',
    url: '/api/inbox/upload',
    headers: { ...auth(), ...req.headers },
    payload: req.payload,
  });
  assert.equal(res.statusCode, 400);
  assert.match(res.json().error, /渲染后仍然没有正文/);
  assert.equal(fs.existsSync(path.join(BRAIN_DIR, INBOX_DIR_REL, '过期分享页.html')), false, '空壳不能留在收集箱');
});

/* ===== 让内置 Agent 直接处理收集箱文件（2026-10-18「不必点转换」入口） ===== */

test('让 Agent 处理：缺路径/越界路径被拒，文件不存在返回 404', async () => {
  const missingBody = await app.inject({ method: 'POST', url: '/api/inbox/agent-task', headers: auth(), payload: {} });
  assert.equal(missingBody.statusCode, 400);

  const outside = await app.inject({
    method: 'POST', url: '/api/inbox/agent-task', headers: auth(),
    payload: { path: '原始资料/别人的资料.pdf' },
  });
  assert.equal(outside.statusCode, 400);
  assert.match(outside.json().error, /收集箱/);

  const missing = await app.inject({
    method: 'POST', url: '/api/inbox/agent-task', headers: auth(),
    payload: { path: `${INBOX_DIR_REL}/根本没有.pdf` },
  });
  assert.equal(missing.statusCode, 404);
  assert.match(missing.json().error, /不存在/);
});

test('让 Agent 处理：暂不支持转换的格式直接给可读原因，不建空会话', async () => {
  await upload([{ filename: '根目录备份.zip', content: Buffer.from('zip') }]);
  const before = db.prepare(`SELECT count(*) AS n FROM assistant_sessions`).get().n;
  const res = await app.inject({
    method: 'POST', url: '/api/inbox/agent-task', headers: auth(),
    payload: { path: `${INBOX_DIR_REL}/根目录备份.zip` },
  });
  assert.equal(res.statusCode, 400);
  assert.match(res.json().error, /还转不了/);
  assert.equal(db.prepare(`SELECT count(*) AS n FROM assistant_sessions`).get().n, before);
});

test('让 Agent 处理：未配置模型凭据时明确报错，不留下跑不起来的会话', async () => {
  await upload([{ filename: '待总结.txt', content: Buffer.from('客户下周来厂参观，重点看排产系统。') }]);
  const before = db.prepare(`SELECT count(*) AS n FROM assistant_sessions`).get().n;
  const res = await app.inject({
    method: 'POST', url: '/api/inbox/agent-task', headers: auth(),
    payload: { path: `${INBOX_DIR_REL}/待总结.txt` },
  });
  assert.equal(res.statusCode, 409);
  assert.match(res.json().error, /还没配模型/);
  assert.equal(db.prepare(`SELECT count(*) AS n FROM assistant_sessions`).get().n, before, '失败不应建会话');
});

test('路径隔离：收集箱接口拒绝 .. 越权读取或删除知识库页，也拒绝访问对话附件', async () => {
  const wikiAbs = path.join(BRAIN_DIR, 'Wiki', '概念', '机密页.md');
  fs.mkdirSync(path.dirname(wikiAbs), { recursive: true });
  fs.writeFileSync(wikiAbs, '# 机密\n', 'utf8');

  const dlTraversal = await app.inject({
    method: 'GET',
    url: `/api/inbox/download?path=${encodeURIComponent(`${INBOX_DIR_REL}/../Wiki/概念/机密页.md`)}`,
    headers: auth(),
  });
  assert.equal(dlTraversal.statusCode, 400);

  const delTraversal = await app.inject({
    method: 'DELETE',
    url: '/api/inbox/items',
    headers: auth(),
    payload: { path: `${INBOX_DIR_REL}/../Wiki/概念/机密页.md` },
  });
  assert.equal(delTraversal.statusCode, 400);
  assert.equal(fs.existsSync(wikiAbs), true);

  const chatAttAbs = path.join(BRAIN_DIR, INBOX_DIR_REL, '.对话附件', '20261126', 'att.png');
  fs.mkdirSync(path.dirname(chatAttAbs), { recursive: true });
  fs.writeFileSync(chatAttAbs, Buffer.from('png'));
  const dlChatAtt = await app.inject({
    method: 'GET',
    url: `/api/inbox/download?path=${encodeURIComponent(`${INBOX_DIR_REL}/.对话附件/20261126/att.png`)}`,
    headers: auth(),
  });
  assert.equal(dlChatAtt.statusCode, 400);

  // 反向绕过：files 接口也不能用 ../收集箱/ 或 ./收集箱/ 读收集箱文件
  await upload([{ filename: '箱内文档.txt', content: Buffer.from('inbox-only') }]);
  const bypassFiles = await app.inject({
    method: 'GET',
    url: `/api/files/preview?path=${encodeURIComponent(`Wiki/../${INBOX_DIR_REL}/箱内文档.txt`)}`,
    headers: auth(),
  });
  assert.equal(bypassFiles.statusCode, 403);
});

test('查看原文：文本原件返回提取正文，图片原件返回内联内容与 Range，不支持格式给出原因', async () => {
  await upload([{ filename: '附图笔记.txt', content: Buffer.from('第一行原文\n\n第二行原文') }]);
  const source = await app.inject({
    method: 'GET',
    url: `/api/inbox/source?path=${encodeURIComponent(`${INBOX_DIR_REL}/附图笔记.txt`)}`,
    headers: auth(),
  });
  assert.equal(source.statusCode, 200, source.body);
  const body = source.json();
  assert.equal(body.kind, 'text');
  assert.match(body.text, /第一行原文/);
  assert.equal(body.chars > 0, true);
  assert.equal(body.downloadUrl, `/api/inbox/download?path=${encodeURIComponent(`${INBOX_DIR_REL}/附图笔记.txt`)}`);

  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  await upload([{ filename: '原文图.png', content: png }]);
  const imageSource = await app.inject({
    method: 'GET',
    url: `/api/inbox/source?path=${encodeURIComponent(`${INBOX_DIR_REL}/原文图.png`)}`,
    headers: auth(),
  });
  assert.equal(imageSource.statusCode, 200, imageSource.body);
  assert.equal(imageSource.json().kind, 'image');
  const content = await app.inject({
    method: 'GET',
    url: imageSource.json().url,
    headers: auth(),
  });
  assert.equal(content.statusCode, 200);
  assert.equal(content.headers['content-type'], 'image/png');
  assert.match(String(content.headers['content-disposition']), /^inline;/);
  assert.deepEqual(content.rawPayload, png);
  const partial = await app.inject({
    method: 'GET',
    url: imageSource.json().url,
    headers: { ...auth(), range: 'bytes=0-15' },
  });
  assert.equal(partial.statusCode, 206);
  assert.equal(partial.headers['content-range'], `bytes 0-15/${png.length}`);
  assert.deepEqual(partial.rawPayload, png.subarray(0, 16));

  await upload([{ filename: '原文压缩包.zip', content: Buffer.from('zip') }]);
  const unsupported = await app.inject({
    method: 'GET',
    url: `/api/inbox/source?path=${encodeURIComponent(`${INBOX_DIR_REL}/原文压缩包.zip`)}`,
    headers: auth(),
  });
  assert.equal(unsupported.statusCode, 200);
  assert.equal(unsupported.json().kind, 'unsupported');
  assert.ok(unsupported.json().note);
});

test('查看原文：拒绝收集箱之外的路径，缺失文件返回 404', async () => {
  const outside = await app.inject({
    method: 'GET',
    url: `/api/inbox/source?path=${encodeURIComponent('Wiki/概念/机密页.md')}`,
    headers: auth(),
  });
  assert.equal(outside.statusCode, 400);
  const missing = await app.inject({
    method: 'GET',
    url: `/api/inbox/content?path=${encodeURIComponent(`${INBOX_DIR_REL}/不存在.png`)}`,
    headers: auth(),
  });
  assert.equal(missing.statusCode, 404);
  const derived = await app.inject({
    method: 'GET',
    url: `/api/inbox/source?path=${encodeURIComponent(`${INBOX_DIR_REL}/转换结果/不该看.md`)}`,
    headers: auth(),
  });
  assert.equal(derived.statusCode, 400);
});

test('收集箱提炼模型：弹窗选定模型写入对话全局偏好，运行上下文不再另存覆盖', async () => {
  const { setSetting } = await import('../lib/db.js');
  const { cancelRun } = await import('../assistant/runner.js');
  const { getChatModelPreference, saveChatModelPreference } = await import('../assistant/chatModels.js');
  const originalFetch = globalThis.fetch;
  const runs: string[] = [];
  setSetting('native_agent_models', JSON.stringify({
    version: 1,
    official: {
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      models: [{ id: 'deepseek-chat', inputModalities: ['text'] }],
    },
    providers: {
      dashscope: {
        displayName: 'DashScope',
        api: 'openai-completions',
        baseURL: 'https://dashscope.example/v1',
        apiKeyEnv: 'DASHSCOPE_API_KEY',
        models: [{ id: 'qwen3.8-omni-flash', name: 'Qwen Omni', input: ['text', 'image', 'video'] }],
      },
    },
    default: { provider: 'deepseek-official', model: 'deepseek-chat' },
    keys: { DEEPSEEK_API_KEY: 'sk-test-inbox-model', DASHSCOPE_API_KEY: 'sk-test-inbox-video' },
  }));
  db.prepare(`DELETE FROM settings WHERE key IN ('inbox_distill_config', 'chat_model_preference')`).run();
  globalThis.fetch = (async () =>
    new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })) as typeof fetch;

  try {
    const initial = await app.inject({ method: 'GET', url: '/api/inbox/config', headers: auth() });
    assert.equal(initial.statusCode, 200, initial.body);
    assert.deepEqual(initial.json().config.modelRoute, null, '默认未单独设置提炼模型');
    const options = initial.json().models.options as Array<{ provider: string; model: string; supportsVideo: boolean }>;
    assert.equal(options.find((item) => item.model === 'qwen3.8-omni-flash')?.supportsVideo, true, '支持视频的模型要带能力标记');
    assert.equal(options.find((item) => item.model === 'deepseek-chat')?.supportsVideo, false);

    // 旧客户端仍可读写 inbox_distill_config.modelRoute（仅兼容保留）
    const saved = await app.inject({
      method: 'PUT',
      url: '/api/inbox/config',
      headers: auth(),
      payload: { config: { modelRoute: { provider: 'dashscope', model: 'qwen3.8-omni-flash' } } },
    });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.deepEqual(saved.json().config.modelRoute, { provider: 'dashscope', model: 'qwen3.8-omni-flash' });
    assert.equal(saved.json().config.bilibiliStrategy, 'subtitle-first', '保存模型不能弄丢 B站提炼策略');
    const reread = await app.inject({ method: 'GET', url: '/api/inbox/config', headers: auth() });
    assert.deepEqual(reread.json().config.modelRoute, { provider: 'dashscope', model: 'qwen3.8-omni-flash' });

    const rel = `${INBOX_DIR_REL}/模型覆盖样本.txt`;
    fs.mkdirSync(path.join(BRAIN_DIR, INBOX_DIR_REL), { recursive: true });
    fs.writeFileSync(path.join(BRAIN_DIR, INBOX_DIR_REL, '模型覆盖样本.txt'), '正文');
    const runContextOf = (runId: string) => JSON.parse(
      (db.prepare('SELECT context FROM assistant_runs WHERE id = ?').get(runId) as { context: string }).context,
    ) as Record<string, unknown>;

    // 弹窗选定模型：同步写入对话全局偏好（对话栏显示同一份），运行上下文不再携带 modelRoute 覆盖
    const explicit = await app.inject({
      method: 'POST', url: '/api/inbox/convert', headers: auth(),
      payload: { paths: [rel], modelRoute: { provider: 'deepseek-official', model: 'deepseek-chat' } },
    });
    assert.equal(explicit.statusCode, 200, explicit.body);
    const explicitRun = explicit.json().queued[0] as { runId: string };
    runs.push(explicitRun.runId);
    assert.equal('modelRoute' in runContextOf(explicitRun.runId), false, '运行上下文不应再带模型覆盖');
    assert.deepEqual(getChatModelPreference(), { provider: 'deepseek-official', model: 'deepseek-chat' });
    const modelsAfter = await app.inject({ method: 'GET', url: '/api/inbox/config', headers: auth() });
    assert.deepEqual(modelsAfter.json().models.preference, { provider: 'deepseek-official', model: 'deepseek-chat' }, '对话栏读取的全局偏好必须同步为所选模型');
    await cancelRun(explicitRun.runId);

    // 不带 modelRoute 的请求沿用对话全局偏好，不会被旧的 inbox_distill_config.modelRoute 拉回去
    const second = await app.inject({
      method: 'POST', url: '/api/inbox/convert', headers: auth(), payload: { paths: [rel] },
    });
    assert.equal(second.statusCode, 200, second.body);
    const secondRun = second.json().queued[0] as { runId: string };
    runs.push(secondRun.runId);
    assert.equal('modelRoute' in runContextOf(secondRun.runId), false);
    assert.deepEqual(getChatModelPreference(), { provider: 'deepseek-official', model: 'deepseek-chat' });
    await cancelRun(secondRun.runId);

    // 再选另一个模型：全局偏好跟着切换，且保留已记住的思考强度
    saveChatModelPreference({ provider: 'deepseek-official', model: 'deepseek-chat', reasoningEffort: 'high' });
    const third = await app.inject({
      method: 'POST', url: '/api/inbox/convert', headers: auth(),
      payload: { paths: [rel], modelRoute: { provider: 'dashscope', model: 'qwen3.8-omni-flash' } },
    });
    assert.equal(third.statusCode, 200, third.body);
    const thirdRun = third.json().queued[0] as { runId: string };
    runs.push(thirdRun.runId);
    assert.deepEqual(getChatModelPreference(), {
      provider: 'dashscope',
      model: 'qwen3.8-omni-flash',
      reasoningEffort: 'high',
    });
    await cancelRun(thirdRun.runId);

    // 非法模型参数直接 400，不静默建会话
    const bad = await app.inject({
      method: 'POST', url: '/api/inbox/convert', headers: auth(),
      payload: { paths: [rel], modelRoute: { provider: 'only-provider' } },
    });
    assert.equal(bad.statusCode, 400);
  } finally {
    for (const id of runs) await cancelRun(id).catch(() => {});
    globalThis.fetch = originalFetch;
    db.prepare(`DELETE FROM settings WHERE key IN ('native_agent_models', 'inbox_distill_config', 'chat_model_preference')`).run();
  }
});
