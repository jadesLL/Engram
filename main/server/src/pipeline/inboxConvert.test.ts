import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 收集箱语义转换：能力边界、分块、产物落盘与「入库才进知识库」。
 * 模型用注入的 fetch 假实现（不联网、不发真实请求）。
 */

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-inbox-convert-'));
process.env.DATA_DIR = temp;

let BRAIN_DIR = '';
let db: any;
let convertInboxItem: typeof import('./inboxConvert.js').convertInboxItem;
let writeInboxMarkdown: typeof import('./inboxConvert.js').writeInboxMarkdown;
let adoptInboxItem: typeof import('./inboxConvert.js').adoptInboxItem;
let migrateLegacyInboxAdoptions: typeof import('./inboxConvert.js').migrateLegacyInboxAdoptions;
let convertCapability: typeof import('./inboxConvert.js').convertCapability;
let chunkText: typeof import('./inboxConvert.js').chunkText;
let extractInboxText: typeof import('./inboxConvert.js').extractInboxText;

/** 假模型：返回固定 Markdown，并记录收到的提示词 */
function fakeModel(reply = '# 转换结果\n\n这是模型按语义重写的正文。') {
  const calls: any[] = [];
  const fetchImpl = (async (url: string, init: any) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    const content = String(body.messages?.[0]?.content || '').includes('资料归档员')
      ? (reply.match(/^#\s+(.+)$/m)?.[1] || '正文核心内容')
      : reply;
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content } }] }),
    };
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const config = { apiKey: 'test-key', baseUrl: '', model: '', api: 'openai-completions' } as any;

before(async () => {
  const configModule = await import('../config.js');
  BRAIN_DIR = configModule.BRAIN_DIR;
  configModule.ensureDirs();
  db = (await import('../lib/db.js')).db;
  (await import('../lib/db.js')).migrate();
  ({
    convertInboxItem, writeInboxMarkdown, adoptInboxItem, migrateLegacyInboxAdoptions,
    convertCapability, chunkText, extractInboxText,
  } = await import('./inboxConvert.js'));
});

after(async () => {
  try { db.close(); } catch { /* already closed */ }
  fs.rmSync(temp, { recursive: true, force: true });
});

beforeEach(() => {
  const inbox = path.join(BRAIN_DIR, '收集箱');
  fs.rmSync(inbox, { recursive: true, force: true });
  fs.mkdirSync(path.join(inbox, '转换结果'), { recursive: true });
});

function plant(name: string, content: string | Buffer): string {
  const rel = `收集箱/${name}`;
  fs.writeFileSync(path.join(BRAIN_DIR, ...rel.split('/')), content);
  return rel;
}

test('能力判定：Office/PDF/文本可转，音视频与视频链接走视频理解，图片走 Agent 通道，压缩包不支持', () => {
  assert.equal(convertCapability('收集箱/a.docx'), 'office');
  assert.equal(convertCapability('收集箱/a.xlsx'), 'office');
  assert.equal(convertCapability('收集箱/a.pdf'), 'pdf');
  assert.equal(convertCapability('收集箱/a.md'), 'text');
  assert.equal(convertCapability('收集箱/a.png'), 'agent-only');
  assert.equal(convertCapability('收集箱/a.mp4'), 'video');
  assert.equal(convertCapability('收集箱/a.mp3'), 'video');
  assert.equal(convertCapability('收集箱/a.zip'), 'unsupported');
  assert.equal(convertCapability('收集箱/a.weirdext'), 'unsupported');

  // 视频链接占位稿：扩展名是 .md，但带了 video-link frontmatter，能力必须判成 video 而不是 text
  const placeholder = plant(
    'B站视频.md',
    ['---', '类型: video-link', '平台: bilibili', '链接: https://www.bilibili.com/video/BV1GJ411x7h7', '标题: 测试视频', '---', '', '视频链接：https://www.bilibili.com/video/BV1GJ411x7h7'].join('\n')
  );
  assert.equal(convertCapability(placeholder), 'video');
});

test('分块：短文一块，长文按段落边界切开且不丢内容', () => {
  const short = 'a'.repeat(100);
  assert.deepEqual(chunkText(short, 200, 4), { chunks: [short], truncated: false });

  const paragraph = `${'x'.repeat(120)}\n\n`;
  const long = paragraph.repeat(10);
  const { chunks, truncated } = chunkText(long, 200, 50);
  assert.equal(truncated, false);
  assert.ok(chunks.length > 1);
  assert.equal(chunks.join('').replace(/\s/g, ''), long.replace(/\s/g, ''), '分块不应丢字符');
});

test('超过块数上限时明确标记只覆盖前面部分', () => {
  const long = `${'y'.repeat(300)}\n\n`.repeat(10);
  const { chunks, truncated } = chunkText(long, 300, 2);
  assert.equal(chunks.length, 2);
  assert.equal(truncated, true);
});

test('文本原件：转换写入 收集箱/转换结果/，带来源 frontmatter，且不建页面', async () => {
  const rel = plant('需求草稿.txt', '客户要一套排产系统，预算 80 万。');
  const { fetchImpl, calls } = fakeModel('# 客户排产系统需求\n\n这是模型按语义重写的正文。');
  const result = await convertInboxItem(rel, { fetchImpl, config });

  assert.match(result.derivedPath, /^收集箱\/转换结果\/\d{4}\.\d{2}\.\d{2}_客户排产系统需求\.md$/);
  assert.equal(result.chunks, 1);
  assert.equal(calls.length, 2, '正文转换后再由模型提炼文件名');
  assert.match(calls[0].url, /\/chat\/completions$/);
  // 提示词里必须带上原件正文与转换规范（不是只发个文件名）
  const userMessage = calls[0].body.messages.at(-1).content;
  assert.match(userMessage, /预算 80 万/);
  assert.match(calls[0].body.messages[0].content, /语义转换/);
  assert.match(calls[1].body.messages[0].content, /根据正文核心内容提炼/);

  const written = fs.readFileSync(path.join(BRAIN_DIR, result.derivedPath), 'utf8');
  assert.match(written, /^---\n标题: 客户排产系统需求/m);
  assert.match(written, /来源: 收集箱\/需求草稿.txt/);
  assert.match(written, /这是模型按语义重写的正文/);

  // 产物仍在收集箱：不是页面、不进检索
  const page = db.prepare(`SELECT id FROM pages WHERE path LIKE '收集箱/%'`).get();
  assert.equal(page, undefined);
  const fileRow = db.prepare(`SELECT id FROM files WHERE path LIKE '收集箱/%'`).get();
  assert.equal(fileRow, undefined);
  const { hybridSearch } = await import('../retrieval/hybrid.js');
  const hits = await hybridSearch('重写', 10);
  assert.equal(hits.some((hit: any) => String(hit.path).startsWith('收集箱/')), false);
});

test('网页原件（公众号文章）：先按字符集抽正文再送模型，脚本与样式不进入提示词', async () => {
  // 头部塞 180KB 脚本、<title> 为空、正文在 div#js_content —— 与真实公众号页面同一结构
  const scriptNoise = 'var mod=function(){return "<div>假标签</div>";};'.repeat(4000);
  const html = [
    '<!DOCTYPE html><html><head><meta charset="utf-8"><title></title>',
    '<meta property="og:title" content="公众号测试文章：IRT 与确定性">',
    '<meta property="og:url" content="https://mp.weixin.qq.com/s/abc123">',
    '<script>' + scriptNoise + '</script></head><body>',
    '<h1 id="activity-name"><span class="js_title_inner">公众号测试文章：IRT 与确定性</span></h1>',
    '<a id="js_name">测试公众号</a>',
    '<div class="rich_media_content" id="js_content" style="visibility: hidden; opacity: 0; ">',
    '<p>一句话结论：IRT 不是更快的 RT，而是硬件级确定性。</p>',
    '<h2>01 关键差异</h2><p>RT 的抖动是毫秒级，IRT 是微秒级。</p>',
    '<p>预览时标签不可点</p></div></body></html>',
  ].join('');
  const rel = plant('公众号文章.html', html);

  const text = await extractInboxText(rel);
  assert.match(text, /一句话结论：IRT 不是更快的 RT/);
  assert.match(text, /原文标题：公众号测试文章/);
  assert.match(text, /发布方：测试公众号/);
  assert.doesNotMatch(text, /假标签|function\(\)|webpack|<script|font-size/i);
  assert.ok(text.length < 4000, '抽正文后应是一篇文章的长度，而不是整份 HTML 的切片');

  const { fetchImpl, calls } = fakeModel('# 公众号文章要点\n\n这是模型按语义重写的正文。');
  const result = await convertInboxItem(rel, { fetchImpl, config });
  assert.equal(result.chunks, 1, '抽正文后不应再按整份 HTML 切成多段');
  const userMessage = calls[0].body.messages.at(-1).content;
  assert.match(userMessage, /一句话结论/);
  assert.doesNotMatch(userMessage, /假标签|function\(\)/);
});

test('网页原件没有可读正文：明确报错，不把脚本当内容喂给模型', async () => {
  const rel = plant('空壳.html', '<html><head><script>var a=1;</script></head><body><script>var b=2;</script></body></html>');
  await assert.rejects(() => extractInboxText(rel), /没有可读正文/);
  await assert.rejects(() => convertInboxItem(rel, { fetchImpl: fakeModel().fetchImpl, config }), /没有可读正文/);
});

test('图片/音视频/压缩包：服务端直接给出可读的拒绝原因', async () => {
  const png = plant('现场照片.png', Buffer.from('not really png'));
  const zip = plant('归档.zip', Buffer.from('zip'));
  await assert.rejects(() => convertInboxItem(png, { fetchImpl: fakeModel().fetchImpl, config }), /Agent/);
  await assert.rejects(() => convertInboxItem(zip, { fetchImpl: fakeModel().fetchImpl, config }), /还转不了/);
  // 音视频不再是 Agent-only：走视频理解，因此这里报的是「去配置视频模型 / 点提炼视频」
  const mp4 = plant('会议录像.mp4', Buffer.from('not really mp4'));
  await assert.rejects(() => convertInboxItem(mp4, { fetchImpl: fakeModel().fetchImpl, config }), /视频理解模型|提炼视频/);
});

test('命名请求失败时沿用正文语义标题，不丢掉已完成的转换', async () => {
  const rel = plant('导出文件.txt', '现场设备每季度维护一次。');
  const model = fakeModel('# 现场设备季度维护记录\n\n每季度维护一次。');
  const fetchImpl = (async (url: string, init: any) => {
    const body = JSON.parse(init.body);
    if (String(body.messages?.[0]?.content || '').includes('资料归档员')) throw new Error('命名请求暂不可用');
    return model.fetchImpl(url, init);
  }) as typeof fetch;
  const result = await convertInboxItem(rel, { fetchImpl, config });
  assert.match(result.derivedPath, /_现场设备季度维护记录\.md$/);
});

test('未配置模型凭据：明确报错，不静默降级成格式转换', async () => {
  const rel = plant('笔记.txt', '随便写的东西');
  await assert.rejects(
    () => convertInboxItem(rel, { fetchImpl: fakeModel().fetchImpl, config: { apiKey: '' } as any }),
    /未配置模型凭据/
  );
  assert.deepEqual(fs.readdirSync(path.join(BRAIN_DIR, '收集箱', '转换结果')), []);
});

test('长文本分多块：每块各自的产物在文末合并（不覆盖）', async () => {
  const rel = plant('长文.txt', `${'内容段落。'.repeat(8000)}\n\n`);
  const { fetchImpl, calls } = fakeModel('## 分块正文');
  const result = await convertInboxItem(rel, { fetchImpl, config });
  assert.ok(calls.length > 1, '长文应分多块');
  assert.equal(result.chunks, calls.length - 1);
  const written = fs.readFileSync(path.join(BRAIN_DIR, result.derivedPath), 'utf8');
  assert.equal(written.match(/## 分块正文/g)?.length, result.chunks);
});

test('入库：产物直接复制进 原始资料/文档/ 并登记为页面，原件与产物都留在收集箱', async () => {
  const rel = plant('合同.txt', '合同金额 12 万，付款周期 30 天。');
  const { fetchImpl } = fakeModel('# 合同要点\n\n- 金额 12 万\n- 付款周期 30 天');
  const converted = await convertInboxItem(rel, { fetchImpl, config });

  const adopted = adoptInboxItem(rel);
  assert.equal(adopted.pagePath, `原始资料/文档/${path.posix.basename(converted.derivedPath)}`);
  assert.match(adopted.pageTitle, /合同/);
  assert.equal(fs.existsSync(path.join(BRAIN_DIR, adopted.pagePath)), true);
  assert.equal(fs.existsSync(path.join(BRAIN_DIR, converted.derivedPath)), true, '产物保留在收集箱');
  // 入库后就是原始资料：正文开头的一级标题被去掉（标题已进文件名与 frontmatter），其余正文原样
  const adoptedText = fs.readFileSync(path.join(BRAIN_DIR, adopted.pagePath), 'utf8');
  const adoptedBody = adoptedText.slice(adoptedText.indexOf('---', 3) + 4);
  assert.equal(adoptedBody.trimStart().startsWith('#'), false);
  assert.match(adoptedBody, /金额 12 万/);

  // 入库这一动作才产生页面行：入库前没有，入库后才有
  const row = db.prepare(`SELECT path, deleted FROM pages WHERE path = ?`).get(adopted.pagePath) as any;
  assert.equal(row?.deleted, 0);
  const { hybridSearch } = await import('../retrieval/hybrid.js');
  const hits = await hybridSearch('付款周期', 10);
  assert.equal(
    hits.some((hit: any) => hit.path === adopted.pagePath),
    true,
    '入库后应可被检索到'
  );
});

test('没有产物就入库：给出明确提示而不是建一个空页面', () => {
  const rel = plant('未转换.txt', '还没转');
  assert.throws(() => adoptInboxItem(rel), /还没有转换产物/);
});

test('同名原件入库不覆盖：第二份加序号', async () => {
  const first = plant('周报.txt', '第一周的周报');
  const { fetchImpl } = fakeModel('# 周报');
  await convertInboxItem(first, { fetchImpl, config });
  const a = adoptInboxItem(first);
  assert.match(a.pagePath, /^原始资料\/文档\/\d{4}\.\d{2}\.\d{2}_周报\.md$/);
  // 产物仍在 → 再入库一次会另存一份，不覆盖上一份
  const b = adoptInboxItem(first);
  assert.equal(b.pagePath, a.pagePath.replace(/\.md$/, ' (2).md'));
  assert.equal(fs.existsSync(path.join(BRAIN_DIR, a.pagePath)), true);
});

test('Agent 通道写产物：与转换通道落同一位置、同一 frontmatter 口径', () => {
  const rel = plant('会议.txt', '会议内容');
  const written = writeInboxMarkdown(rel, '# 会议纪要\n\n- 决议一', '由 Agent 通道写入');
  assert.match(written.derivedPath, /^收集箱\/转换结果\/\d{4}\.\d{2}\.\d{2}_会议纪要\.md$/);
  const text = fs.readFileSync(path.join(BRAIN_DIR, written.derivedPath), 'utf8');
  assert.match(text, /来源: 收集箱\/会议.txt/);
  assert.match(text, /转换版本: semantic-v4/);
  assert.match(text, /由 Agent 通道写入/);
  assert.equal(adoptInboxItem(rel).pagePath, `原始资料/文档/${path.posix.basename(written.derivedPath)}`);
});

test('同一原件重转只保留最新产物，其他同题原件不会被删', async () => {
  const first = plant('第一份.txt', '第一次内容');
  const second = plant('第二份.txt', '第二次内容');
  const old = writeInboxMarkdown(first, '# 旧主题\n\n旧正文');
  const other = writeInboxMarkdown(second, '# 新主题\n\n其他原件');
  const updated = writeInboxMarkdown(first, '# 新主题\n\n更新正文');
  assert.notEqual(updated.derivedPath, old.derivedPath);
  assert.equal(fs.existsSync(path.join(BRAIN_DIR, old.derivedPath)), false);
  assert.equal(fs.existsSync(path.join(BRAIN_DIR, other.derivedPath)), true);
  assert.match(updated.derivedPath, /新主题 \(2\)\.md$/);
  const { listInboxItems } = await import('../lib/inboxItems.js');
  const items = listInboxItems().items;
  assert.equal(items.find((item) => item.path === first)?.derivedPath, updated.derivedPath);
  assert.equal(items.find((item) => item.path === second)?.derivedPath, other.derivedPath);
  const repeated = writeInboxMarkdown(first, '# 新主题\n\n最终正文');
  assert.equal(repeated.derivedPath, updated.derivedPath, '标题不变时复用同一路径');
  assert.match(fs.readFileSync(path.join(BRAIN_DIR, repeated.derivedPath), 'utf8'), /最终正文/);
  assert.equal(fs.readdirSync(path.join(BRAIN_DIR, '收集箱', '转换结果')).length, 2);
});

test('旧版入库目录自动迁到原始资料/文档，撞名加序号且保留页面 ID', async () => {
  const legacyDir = path.join(BRAIN_DIR, '原始资料', '收集箱');
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.mkdirSync(path.join(BRAIN_DIR, '原始资料', '文档'), { recursive: true });
  fs.writeFileSync(path.join(BRAIN_DIR, '原始资料', '文档', '合同.md'), '# 已有合同\n', 'utf8');
  fs.writeFileSync(path.join(legacyDir, '合同.md'), '# 旧合同\n', 'utf8');
  const { syncPageFile } = await import('../lib/vault.js');
  syncPageFile('原始资料/文档/合同.md');
  const old = syncPageFile('原始资料/收集箱/合同.md');
  assert.ok(old);
  assert.equal(migrateLegacyInboxAdoptions(), 1);
  const moved = db.prepare('SELECT id, path FROM pages WHERE id = ?').get(old.id) as any;
  assert.equal(moved.path, '原始资料/文档/合同 (2).md');
  assert.equal(fs.existsSync(path.join(BRAIN_DIR, '原始资料', '文档', '合同 (2).md')), true);
  assert.equal(fs.existsSync(legacyDir), false);
});

test('只允许收集箱内的路径：越界一律拒绝', async () => {
  await assert.rejects(() => extractInboxText('原始资料/别人的.pdf'), /只能转换收集箱内的文件/);
  assert.throws(() => writeInboxMarkdown('Wiki/概念/越界.md', '# x'), /只能写收集箱原件的转换产物/);
  assert.throws(() => adoptInboxItem('原始资料/别人的.md'), /只能入库收集箱内的文件/);
});

/* ===== 2026-10-18 Excel 转换稳定失败回归：推理吃满预算 / 宽表切分 ===== */

/** 假模型：第一次整段转换返回「输出被上限截断」，拆分重试的小段正常返回 */
function truncatingModel(reply = '## 分段正文\n\n数据完整') {
  const calls: any[] = [];
  const fetchImpl = (async (_url: string, init: any) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    if (String(body.messages?.[0]?.content || '').includes('资料归档员')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ choices: [{ message: { content: '拆分重试后的文档' } }] }),
      };
    }
    const user = String(body.messages?.at(-1)?.content || '');
    if (!user.includes('已拆成')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          choices: [{ message: { content: '', reasoning_content: '很长的推理' }, finish_reason: 'length' }],
          usage: { prompt_tokens: 100, completion_tokens: 8193, completion_tokens_details: { reasoning_tokens: 8193 } },
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: reply }, finish_reason: 'stop' }] }),
    };
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

test('输出被上限截断（推理吃满预算）：自动对半拆开重试，预算提到 32k', async () => {
  const rel = plant('宽表.txt', '数据行。'.repeat(200));
  const model = truncatingModel('## 分段正文\n\n数据完整');
  const progress: { stage: string; detail?: string }[] = [];
  const result = await convertInboxItem(rel, {
    fetchImpl: model.fetchImpl,
    config,
    onProgress: (stage, detail) => progress.push({ stage, detail }),
  });

  assert.equal(result.chunks, 1);
  const mainCalls = model.calls.filter((call) => !String(call.messages?.[0]?.content || '').includes('资料归档员'));
  assert.equal(mainCalls.length, 3, '一次整段 + 拆成两小段');
  assert.equal(mainCalls[0].max_tokens, 32_768, '推理型模型的预算必须给足（旧值 8192 会被 reasoning 吃光）');
  assert.equal(mainCalls[1].max_tokens, 32_768);
  assert.ok(
    progress.some((item) => /第 1\/1 段输出被截断，拆成 2 小段重试/.test(item.detail || '')),
    '进度里要说明发生了什么，而不是停在“语义转换”'
  );
  const written = fs.readFileSync(path.join(BRAIN_DIR, result.derivedPath), 'utf8');
  assert.equal(written.match(/## 分段正文/g)?.length, 2, '拆分的两段都要合并进产物');
});

test('拆分到底仍被截断：给出可操作错误，不落空产物', async () => {
  const rel = plant('超宽表.txt', '数据行。'.repeat(200));
  const calls: any[] = [];
  const fetchImpl = (async (_url: string, init: any) => {
    calls.push(JSON.parse(init.body));
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        choices: [{ message: { content: '' }, finish_reason: 'length' }],
        usage: { completion_tokens: 8193, completion_tokens_details: { reasoning_tokens: 8193 } },
      }),
    };
  }) as unknown as typeof fetch;
  await assert.rejects(
    () => convertInboxItem(rel, { fetchImpl, config }),
    (error: any) => /多次被截断/.test(error.message) && /让 Agent 处理/.test(error.message)
  );
  assert.equal(calls.filter((call) => !String(call.messages?.[0]?.content || '').includes('资料归档员')).length, 3,
    '整段 → 拆两半 → 其中一半再拆时已到最大层数，立即失败（不再继续无意义调用）');
  assert.deepEqual(fs.readdirSync(path.join(BRAIN_DIR, '收集箱', '转换结果')), [], '失败不能留下空产物');
});

test('宽表按工作表边界分块：每块都带章节标题与表头，数据行不被切断', () => {
  const rows = Array.from({ length: 200 }, (_, index) => `| 客户${index} | ${index} | ${index * 2} | 备注${index} |`);
  const text = `## 订单表\n\n| 客户 | 数量 | 金额 | 备注 |\n| --- | --- | --- | --- |\n${rows.join('\n')}`;
  const { chunks } = chunkText(text, 1000, 50);
  assert.ok(chunks.length > 3, '超长表格必须拆成多块');
  for (const chunk of chunks) {
    assert.match(chunk, /^## 订单表/, '每块从章节标题开始（续块是「订单表（续）」）');
    assert.match(chunk, /^\| 客户 \| 数量 \| 金额 \| 备注 \|$/m, '续块必须重复表头');
    assert.match(chunk, /^\| --- \| --- \| --- \| --- \|$/m);
    for (const line of chunk.split('\n')) {
      if (!line.startsWith('| 客户')) continue;
      assert.match(line, /\|$/, '表格行不能被从中间切断');
    }
  }
  const joined = chunks.join('\n');
  for (let index = 0; index < 200; index += 1) {
    assert.equal(joined.split(`| 客户${index} |`).length - 1, 1, `数据行 ${index} 应恰好出现一次`);
  }
});

test('分块上限超出时仍明确标记 truncated（不静默丢内容）', () => {
  const text = Array.from({ length: 30 }, (_, index) => `## 表${index}\n\n| a | b |\n| --- | --- |\n| ${index} | x |`).join('\n\n');
  const { chunks, truncated } = chunkText(text, 120, 3);
  assert.equal(chunks.length, 3);
  assert.equal(truncated, true);
});

test('体裁识别与多段统稿：网页走高保真模式，续段自动携带上文大纲并合并去重待确认', async () => {
  const { detectDocumentProfile, buildPreviousContext, mergeConvertedChunks } = await import('./inboxConvert.js');
  assert.equal(detectDocumentProfile('html', '原文标题：测试\n\n第一段正文'), 'article');
  assert.equal(detectDocumentProfile('xlsx', '## Sheet1\n\n| a | b |\n| --- | --- |\n| 1 | 2 |'), 'table');
  assert.equal(detectDocumentProfile('pptx', '## 第 1 页\n\n要点一'), 'structured');

  const ctx = buildPreviousContext(['# 总标题\n\n## 第一章 背景\n\n这里是结尾句。']);
  assert.match(ctx, /## 第一章 背景/);
  assert.match(ctx, /这里是结尾句/);

  const merged = mergeConvertedChunks([
    '# 完整标题\n\n> 导读内容。\n\n## 第一节\n\n内容一。\n\n## 待确认\n\n- 第 1 处数字模糊',
    '# 重复的一级标题\n\n## 本文概要\n\n不应保留的重复概要\n\n## 第二节\n\n内容二。\n\n## 待确认\n\n- 第 1 处数字模糊\n- 第 2 处缺页',
  ]);
  assert.equal((merged.match(/^# /gm) || []).length, 1, '合并后只应有一个一级标题');
  assert.equal(merged.includes('不应保留的重复概要'), false, '续段重复概要应被剥离');
  assert.equal((merged.match(/^## 待确认/gm) || []).length, 1, '分散的待确认应合并为一节');
  assert.match(merged, /第 1 处数字模糊/);
  assert.match(merged, /第 2 处缺页/);
});

test('长文分段转换：第二段 prompt 注入上一段大纲上下文', async () => {
  const rel = plant('长报道.html', `<html><head><title>长文测试</title></head><body><article>${'<p>这是一段用于触发长文分块的深度分析内容，包含架构与性能论证。</p>'.repeat(900)}</article></body></html>`);
  const receivedUsers: string[] = [];
  let seq = 0;
  const fetchImpl = (async (_url: string, init: any) => {
    const body = JSON.parse(init.body);
    const sys = String(body.messages?.[0]?.content || '');
    const usr = String(body.messages?.[1]?.content || '');
    if (sys.includes('资料归档员')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: '长文架构分析' } }] }) };
    }
    receivedUsers.push(usr);
    seq += 1;
    const reply = seq === 1
      ? '# 长文架构分析\n\n> 导读。\n\n## 第一章 现状剖析\n\n正文一。'
      : '## 第二章 演进方向\n\n正文二。';
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: reply } }] }) };
  }) as unknown as typeof fetch;

  const result = await convertInboxItem(rel, { fetchImpl, config });
  assert.ok(result.chunks >= 2);
  assert.match(receivedUsers[0], /高保真整理模式/);
  assert.match(receivedUsers[1], /## 第一章 现状剖析/, '第二段必须携带上一段建立的标题大纲');
});

test('传入 onStreamEvent 时走 SSE 流式请求并实时回调思考与正文增量', async () => {
  const rel = plant('流式报表.csv', '区域,出货量\n京津,128\n华东,256\n');
  const streamEvents: import('./inboxConvert.js').InboxStreamEvent[] = [];
  const encoder = new TextEncoder();
  const fetchImpl = (async (_url: string, init: any) => {
    const body = JSON.parse(init.body);
    const sys = String(body.messages?.[0]?.content || '');
    if (sys.includes('资料归档员')) {
      return new Response(JSON.stringify({ choices: [{ message: { content: '区域出货报表' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    assert.equal(body.stream, true, '有 onStreamEvent 时语义转换必须开启 stream: true');
    const frames = [
      `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '核对两行数据' } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: '# 区域出货报表\n\n' } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: '| 区域 | 出货量 |\n| --- | --- |\n| 京津 | 128 |' }, finish_reason: 'stop' }] })}\n\n`,
      'data: [DONE]\n\n',
    ];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const f of frames) controller.enqueue(encoder.encode(f));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    });
  }) as unknown as typeof fetch;

  const result = await convertInboxItem(rel, {
    fetchImpl,
    config,
    onStreamEvent: (event) => streamEvents.push(event),
  });
  assert.match(result.derivedPath, /区域出货报表\.md$/);
  assert.equal(streamEvents[0]?.kind, 'segment-start');
  assert.ok(streamEvents.some((e) => e.kind === 'reasoning-delta' && e.text === '核对两行数据'));
  assert.ok(streamEvents.some((e) => e.kind === 'reasoning-end' && e.ms > 0));
  assert.equal(
    streamEvents.filter((e): e is Extract<typeof e, { kind: 'text-delta' }> => e.kind === 'text-delta').map((e) => e.text).join(''),
    '# 区域出货报表\n\n| 区域 | 出货量 |\n| --- | --- |\n| 京津 | 128 |',
  );
  assert.equal(streamEvents[streamEvents.length - 1]?.kind, 'segment-end');
});
