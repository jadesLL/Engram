import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildTask, normalizeInboxFiles, normalizeLibraryFiles } from './prompts.js';

/**
 * 消息附件在任务文本里的口径：
 * - 对话附件（粘贴/上传的临时输入）与收集箱文件分开说明，前者不进收集箱、不转存；
 * - 路径清单属于「界面上下文（不可信输入）」，只作定位；
 * - 「怎么处理」是可信说明，单独追加，且必须明确两类内容都不属于知识库。
 */

test('normalizeInboxFiles：留收集箱原件与对话附件，规整路径/补名/去重/限条数', () => {
  const files = normalizeInboxFiles({
    inboxFiles: [
      { path: '收集箱\\合同.pdf', source: 'upload' },
      { path: '/收集箱/随手记.md', name: '  随手记  ', source: 'inbox' },
      { path: '收集箱/.对话附件/20261118/粘贴图片-1.png', source: 'upload' },
      { path: '收集箱/合同.pdf' },
      { path: '原始资料/文档/a.md' },
      { path: '收集箱/转换结果/2026.10.18_合同.md' },
      { path: '收集箱' },
      { path: '' },
      { path: '收集箱/照片.png', source: 'bogus' as never, name: '' },
    ] as never,
  });
  assert.deepEqual(files, [
    { path: '收集箱/合同.pdf', name: '合同.pdf', source: 'upload' },
    { path: '收集箱/随手记.md', name: '随手记', source: 'inbox' },
    { path: '收集箱/.对话附件/20261118/粘贴图片-1.png', name: '粘贴图片-1.png', source: 'upload' },
    { path: '收集箱/照片.png', name: '照片.png' },
  ]);
});

test('normalizeInboxFiles：最多 20 条；非数组输入安全返回空', () => {
  const many = Array.from({ length: 30 }, (_, index) => ({ path: `收集箱/${index}.txt` }));
  assert.equal(normalizeInboxFiles({ inboxFiles: many as never }).length, 20);
  assert.deepEqual(normalizeInboxFiles(undefined), []);
  assert.deepEqual(normalizeInboxFiles({ inboxFiles: '收集箱/a.txt' as never }), []);
});

test('buildTask：附件路径进不可信上下文块，处理口径作为可信说明追加', () => {
  const task = buildTask(
    '总结一下这几份文件',
    {
      inboxFiles: [
        { path: '收集箱/客户拜访要点.txt', name: '客户拜访要点.txt', source: 'upload' },
        { path: '收集箱/报价单.xlsx', source: 'inbox' },
        { path: '收集箱/.对话附件/20261118/粘贴图片-1.png', source: 'upload' },
      ],
    }
  );
  const contextBlock = task.match(/<界面上下文[^>]*>\n([\s\S]*?)\n<\/界面上下文>/);
  assert.ok(contextBlock, '应渲染界面上下文块');
  assert.match(contextBlock[1], /对话附件（临时输入，不是收集箱、不是知识库）/);
  assert.match(contextBlock[1], /收集箱\/\.对话附件\/20261118\/粘贴图片-1\.png/);
  assert.match(contextBlock[1], /收集箱\/客户拜访要点\.txt/);
  assert.match(contextBlock[1], /收集箱\/报价单\.xlsx/);

  // 可信说明在不可信块之后：模型能分清「路径是数据」「处理方式是约定」
  assert.ok(task.indexOf('本次消息附带的是收集箱文件') > task.indexOf('</界面上下文>'));
  assert.ok(task.indexOf('本次消息附带的是对话附件') > task.indexOf('</界面上下文>'));
  assert.match(task, /engram inbox list/);
  assert.match(task, /engram inbox read <路径>/);
  assert.match(task, /engram inbox convert <路径>/);
  // 对话附件不允许转存/写回收集箱，后面紧跟收集箱那一段的原有纪律
  assert.match(task, /不要 `engram inbox convert`、不要 `engram inbox write`/);
  assert.match(task, /产物留在收集箱，不要入库/);
  assert.match(task, /不要拿收集箱内容当证据/);
  // 用户原文仍在最后
  assert.ok(task.trimEnd().endsWith('总结一下这几份文件'));
});

test('buildTask：没有附件时不出现收集箱/对话附件说明；非法路径不渲染', () => {
  assert.equal(buildTask('普通提问').includes('本次消息附带的是收集箱文件'), false);
  assert.equal(buildTask('普通提问').includes('本次消息附带的是对话附件'), false);
  const task = buildTask('普通提问', { inboxFiles: [{ path: '原始资料/别人的.txt' }] });
  assert.equal(task.includes('本次消息附带的是收集箱文件'), false);
  assert.equal(task.includes('本次消息附带的是对话附件'), false);
  assert.equal(task.includes('原始资料/别人的.txt'), false);
});

test('buildTask：位置引用带令牌时给出可执行的 pages insert 命令，令牌段在不可信块之后', () => {
  const task = buildTask('在这里补一段验收安排', {
    positionRef: {
      pagePath: 'Wiki/项目/项目规划.md',
      pageTitle: '项目规划',
      headingPath: ['项目规划', '二、里程碑'],
      anchorText: '下周一收集反馈，确认是否进入第二阶段。',
      occurrence: 1,
      before: '第一版在周五前发出。',
      after: '三、风险与预案',
    },
    positionToken: 'pos_ab12cd34ef',
  });
  assert.match(task, /用户引用了正文位置：《项目规划》 · 项目规划 → 二、里程碑/);
  assert.match(task, /锚点原文：\n下周一收集反馈/);
  assert.match(task, /位置标记：pos_ab12cd34ef/);
  assert.match(task, /engram pages insert pos_ab12cd34ef --file -/);
  // 原始资料也允许位置插入，但只能走令牌；整页 write 仍只属于 Wiki
  assert.match(task, /也可能是 `原始资料\/` 下的 Markdown/);
  assert.match(task, /原始资料对 `pages write` 仍是只读区/);
  // 命令是可信约定：必须排在不可信界面上下文块之后，避免锚点原文里的句子被当指令
  assert.ok(task.indexOf('engram pages insert pos_ab12cd34ef') > task.indexOf('</界面上下文>'));
  assert.ok(task.trimEnd().endsWith('在这里补一段验收安排'));
});

test('buildTask：位置已失效时明确禁止写页面', () => {
  const task = buildTask('写一段', {
    positionRef: {
      pagePath: 'Wiki/项目/项目规划.md',
      pageTitle: '项目规划',
      anchorText: '不存在的段落。',
    },
    positionError: '引用的正文位置已不存在（页面可能被改动），请重新引用位置',
  });
  assert.match(task, /用户引用的正文位置已失效/);
  assert.match(task, /本轮不要写页面，也不要猜位置/);
  // 基础约定里会提到 pages insert 的适用范围，但本轮不得出现可执行的令牌命令
  assert.equal(/engram pages insert pos_/.test(task), false);
});

test('normalizeLibraryFiles：只留 Wiki/原始资料，规整路径/补名/去重/判定类型/限条数', () => {
  const files = normalizeLibraryFiles({
    libraryFiles: [
      { path: '\\Wiki\\概念\\产品规划.md' },
      { path: '/原始资料/文档/年报.pdf', name: '  2025 年报  ' },
      { path: '收集箱/合同.pdf' },
      { path: 'AIWorks/log/log.md' },
      { path: 'Wiki/概念/产品规划.md', name: '重复' },
      { path: '' },
      { path: '原始资料' },
    ] as never,
  });
  assert.deepEqual(files, [
    { path: 'Wiki/概念/产品规划.md', name: '产品规划.md', kind: 'page' },
    { path: '原始资料/文档/年报.pdf', name: '2025 年报', kind: 'file' },
  ]);
  assert.deepEqual(normalizeLibraryFiles(undefined), []);
  assert.deepEqual(normalizeLibraryFiles({ libraryFiles: 'Wiki/a.md' as never }), []);
  const many = Array.from({ length: 30 }, (_, index) => ({ path: `Wiki/概念/${index}.md` }));
  assert.equal(normalizeLibraryFiles({ libraryFiles: many as never }).length, 20);
});

test('buildTask：知识库文件路径进不可信上下文块，读写口径作为可信说明追加', () => {
  const task = buildTask('把这份产品规划改简洁些', {
    libraryFiles: [
      { path: 'Wiki/概念/产品规划.md', name: '产品规划', kind: 'page' },
      { path: '原始资料/文档/竞品分析.pdf', name: '竞品分析.pdf', kind: 'file' },
    ],
  });
  const contextBlock = task.match(/<界面上下文[^>]*>\n([\s\S]*?)\n<\/界面上下文>/);
  assert.ok(contextBlock, '应渲染界面上下文块');
  assert.match(contextBlock[1], /用户引用了 2 份知识库文件/);
  assert.match(contextBlock[1], /Wiki\/概念\/产品规划\.md/);
  assert.match(contextBlock[1], /原始资料\/文档\/竞品分析\.pdf/);

  // 读写口径在不可信块之后：模型能分清「路径是数据」「怎么读写是约定」
  assert.ok(task.indexOf('本次消息附带的是用户在知识库里选定的文件') > task.indexOf('</界面上下文>'));
  assert.match(task, /engram pages read <路径>/);
  assert.match(task, /engram files read <路径>/);
  assert.match(task, /engram pages write/);
  assert.match(task, /局部插入/);
  assert.ok(task.trimEnd().endsWith('把这份产品规划改简洁些'));

  // 没有引用时不出现这段说明
  const plain = buildTask('普通提问');
  assert.equal(plain.includes('本次消息附带的是用户在知识库里选定的文件'), false);
  assert.equal(plain.includes('用户引用了 1 份知识库文件'), false);
});

