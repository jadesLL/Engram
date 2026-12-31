import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 收集箱提炼结果卡：只从收集箱提炼产物的 frontmatter / 正文取摘要，
 * 没产物、产物为空或路径不是收集箱原件时不生成卡片。
 */

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-inbox-distill-card-'));
process.env.DATA_DIR = temp;

let BRAIN_DIR = '';
let buildInboxDistillResultCard: typeof import('./inboxDistillCard.js').buildInboxDistillResultCard;
let distillExcerpt: typeof import('./inboxDistillCard.js').distillExcerpt;

before(async () => {
  BRAIN_DIR = (await import('../config.js')).BRAIN_DIR;
  (await import('../config.js')).ensureDirs();
  ({ buildInboxDistillResultCard, distillExcerpt } = await import('./inboxDistillCard.js'));
});

after(async () => {
  try {
    const { db } = await import('../lib/db.js');
    db.close();
  } catch {
    /* already closed */
  }
  fs.rmSync(temp, { recursive: true, force: true });
});

function plantDerived(name: string, content: string): string {
  const rel = `收集箱/转换结果/${name}`;
  const abs = path.join(BRAIN_DIR, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return rel;
}

test('有产物时生成结果卡：标题取 frontmatter、摘要去掉 Markdown 记号', () => {
  plantDerived(
    '2026.12.31_合同要点.md',
    [
      '---',
      '标题: 合同要点',
      '类型: note',
      '来源: 收集箱/合同.pdf',
      '---',
      '',
      '# 合同要点',
      '',
      '这是一份 **合同** 要点，含 [附件链接](https://example.com/x) 与表格说明。',
      '',
      '| 条款 | 金额 |',
      '| --- | --- |',
      '| 一 | 100 |',
      '',
    ].join('\n')
  );
  const card = buildInboxDistillResultCard('收集箱/合同.pdf');
  assert.ok(card);
  assert.equal(card.type, 'inbox-distill-result');
  assert.equal(card.sourcePath, '收集箱/合同.pdf');
  assert.equal(card.sourceName, '合同.pdf');
  assert.equal(card.derivedPath, '收集箱/转换结果/2026.12.31_合同要点.md');
  assert.equal(card.title, '合同要点');
  assert.ok(card.chars > 0);
  assert.match(card.excerpt, /这是一份 合同 要点/);
  assert.equal(card.excerpt.includes('#'), false);
  assert.equal(card.excerpt.includes('https://'), false);
  assert.equal(card.excerpt.includes('|'), false, '表格竖线不应出现在卡片摘要里');
  assert.equal(card.excerpt.includes('---'), false, '表格分隔行不应出现在卡片摘要里');
  assert.match(card.excerpt, /条款 · 金额/);
});

test('没有产物 / 产物为空 / 非收集箱路径时不生成卡片', () => {
  assert.equal(buildInboxDistillResultCard('收集箱/没有产物的文件.txt'), null);
  plantDerived(
    '2026.12.31_空产物.md',
    '---\n标题: 空产物\n来源: 收集箱/空产物.txt\n---\n\n# 空产物\n\n'
  );
  assert.equal(buildInboxDistillResultCard('收集箱/空产物.txt'), null);
  assert.equal(buildInboxDistillResultCard('原始资料/文档/不该生成.txt'), null);
  assert.equal(buildInboxDistillResultCard('收集箱/转换结果/2026.12.31_合同要点.md'), null);
});

test('distillExcerpt 压平空白并按字符截断', () => {
  const text = distillExcerpt('第一段\n\n第二段 ' + '字'.repeat(200), 20);
  assert.equal(text.endsWith('…'), true);
  assert.equal(Array.from(text).length, 21);
});
