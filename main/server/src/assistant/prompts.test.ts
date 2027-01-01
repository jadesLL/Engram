import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildNativePromptBundle, normalizeInboxFiles, normalizeLibraryFiles } from './prompts.js';

/**
 * 原生提示词与消息附件口径：
 * - 对话附件（粘贴/上传的临时输入）与收集箱文件分开说明，前者不进收集箱、不转存；
 * - 路径清单属于「界面上下文（不可信输入）」，只作定位；
 * - 「怎么处理」是可信说明，单独追加，且使用原生进程内工具名（无旧 CLI 语法）。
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

test('buildNativePromptBundle：附件路径进不可信上下文块，处理口径作为可信说明追加并提取内联图片', () => {
  const bundle = buildNativePromptBundle(
    '总结一下这几份文件',
    {
      inboxFiles: [
        { path: '收集箱/客户拜访要点.txt', name: '客户拜访要点.txt', source: 'upload' },
        { path: '收集箱/报价单.xlsx', source: 'inbox' },
        { path: '收集箱/.对话附件/20261118/粘贴图片-1.png', source: 'upload' },
      ],
    },
  );
  const task = bundle.userContent;
  const contextBlock = task.match(/<界面上下文[^>]*>\n([\s\S]*?)\n<\/界面上下文>/);
  assert.ok(contextBlock, '应渲染界面上下文块');
  assert.match(contextBlock[1], /对话附件（临时输入，不是收集箱、不是知识库）/);
  assert.match(contextBlock[1], /收集箱\/\.对话附件\/20261118\/粘贴图片-1\.png/);
  assert.match(contextBlock[1], /收集箱\/客户拜访要点\.txt/);
  assert.match(contextBlock[1], /收集箱\/报价单\.xlsx/);

  // 图片附件自动进入 inlineImagePaths 供多模态直传
  assert.deepEqual(bundle.inlineImagePaths, ['收集箱/.对话附件/20261118/粘贴图片-1.png']);

  // 可信说明在不可信块之后：模型能分清「路径是数据」「处理方式是约定」
  assert.ok(task.indexOf('（对话附件为临时输入') > task.indexOf('</界面上下文>'));
  assert.ok(task.indexOf('（收集箱文件请用 inbox_read') > task.indexOf('</界面上下文>'));
  assert.match(task, /inbox_read/);
  assert.match(task, /inbox_video_extract/);
  assert.match(task, /inbox_write/);
  assert.match(task, /不要转存、不要写回收集箱或建页/);
  assert.match(task, /产物留在收集箱，不要入库也不要当作证据写进 Wiki 页面/);
  // 用户原文仍在最后
  assert.ok(task.trimEnd().endsWith('总结一下这几份文件'));
});

test('buildNativePromptBundle：没有附件时不出现收集箱/对话附件说明；非法路径不渲染', () => {
  const plain = buildNativePromptBundle('普通提问').userContent;
  assert.equal(plain.includes('（收集箱文件请用'), false);
  assert.equal(plain.includes('（对话附件为临时输入'), false);
  const filtered = buildNativePromptBundle('普通提问', { inboxFiles: [{ path: '原始资料/别人的.txt' }] }).userContent;
  assert.equal(filtered.includes('（收集箱文件请用'), false);
  assert.equal(filtered.includes('（对话附件为临时输入'), false);
  assert.equal(filtered.includes('原始资料/别人的.txt'), false);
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

test('buildNativePromptBundle：知识库文件路径进不可信上下文块，读写口径作为可信说明追加', () => {
  const task = buildNativePromptBundle('把这份产品规划改简洁些', {
    libraryFiles: [
      { path: 'Wiki/概念/产品规划.md', name: '产品规划', kind: 'page' },
      { path: '原始资料/文档/竞品分析.pdf', name: '竞品分析.pdf', kind: 'file' },
    ],
  }).userContent;
  const contextBlock = task.match(/<界面上下文[^>]*>\n([\s\S]*?)\n<\/界面上下文>/);
  assert.ok(contextBlock, '应渲染界面上下文块');
  assert.match(contextBlock[1], /用户引用了 2 份知识库文件/);
  assert.match(contextBlock[1], /Wiki\/概念\/产品规划\.md/);
  assert.match(contextBlock[1], /原始资料\/文档\/竞品分析\.pdf/);

  // 读写口径在不可信块之后：模型能分清「路径是数据」「怎么读写是约定」
  assert.ok(task.indexOf('（引用的知识库文件请用') > task.indexOf('</界面上下文>'));
  assert.match(task, /pages_read/);
  assert.match(task, /files_read/);
  assert.match(task, /pages_write/);
  assert.match(task, /局部插入/);
  assert.ok(task.trimEnd().endsWith('把这份产品规划改简洁些'));

  // 没有引用时不出现这段说明
  const plain = buildNativePromptBundle('普通提问').userContent;
  assert.equal(plain.includes('（引用的知识库文件请用'), false);
  assert.equal(plain.includes('用户引用了 1 份知识库文件'), false);
});

test('buildNativePromptBundle：带 inboxDistillPath 时自动注入内置 inbox-semantic-to-md Skill，且不污染静态 systemPrompt', () => {
  const plain = buildNativePromptBundle('你好');
  const distill = buildNativePromptBundle('请提炼这份表格', {
    inboxDistillPath: '收集箱/业绩.xlsx',
    inboxFiles: [{ path: '收集箱/业绩.xlsx', name: '业绩.xlsx', source: 'inbox' }],
  });
  assert.equal(distill.systemPrompt, plain.systemPrompt, 'systemPrompt 必须保持静态以利前缀缓存');
  assert.match(distill.systemPrompt, /inbox_video_extract/);
  assert.match(distill.systemPrompt, /inbox_convert/);
  assert.match(distill.userContent, /本轮内置 Skill：inbox-semantic-to-md/);
  assert.match(distill.userContent, /高保真整理/);
  assert.match(distill.userContent, /表格保真/);
  assert.equal(distill.userContent.includes('engram inbox write'), false, '原生注入 Skill 不应残留 CLI 命令');
  assert.match(distill.userContent, /inbox_write/);
  assert.equal(plain.userContent.includes('本轮内置 Skill：inbox-semantic-to-md'), false);

  // 命中常驻问题手册时也直接渲染原生工具名，不再拼接旧补丁提示
  const weekly = buildNativePromptBundle('下周的工作任务有哪些');
  assert.match(weekly.userContent, /files_list/);
  assert.match(weekly.userContent, /knowledge_search/);
  assert.equal(weekly.userContent.includes('engram files list'), false);
  assert.equal(weekly.userContent.includes('如提及旧 engram CLI 命令'), false);
});

test('buildNativePromptBundle：视频提炼不再引导 inbox_read，明确要求直接调用 inbox_video_extract', () => {
  const bundle = buildNativePromptBundle('请提炼视频', {
    inboxDistillPath: '收集箱/产品演示.mp4',
    inboxFiles: [{ path: '收集箱/产品演示.mp4', name: '产品演示.mp4', source: 'inbox' }],
  });
  assert.match(bundle.userContent, /不要调用 inbox_read/);
  assert.match(bundle.userContent, /直接调用 inbox_video_extract/);
  assert.equal(bundle.userContent.includes('（收集箱文件请用 inbox_read'), false, '视频条目不应再提示用 inbox_read 读原件');
  assert.match(bundle.userContent, /本轮内置 Skill：inbox-semantic-to-md/);
});
