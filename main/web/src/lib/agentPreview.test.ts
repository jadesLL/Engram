import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  commandOfToolArgs,
  diffAddedLines,
  pageCommandsOf,
  probeOfMarkdownLine,
  writePathOf,
} from './agentPreview.ts';

test('commandOfToolArgs：只认 shell 工具的 command 字段', () => {
  assert.equal(commandOfToolArgs('{"command":"engram pages list"}'), 'engram pages list');
  assert.equal(commandOfToolArgs('{"cmd":"engram status"}'), 'engram status');
  assert.equal(commandOfToolArgs('{"path":"Wiki/a.md"}'), '');
  assert.equal(commandOfToolArgs('not json'), '');
  assert.equal(commandOfToolArgs(''), '');
});

test('pageCommandsOf：认 pages 的读写动作，跳过全局开关与命令串', () => {
  assert.deepEqual(
    pageCommandsOf('engram pages write "Wiki/概念/甲 概念.md" --title "甲 概念"'),
    [{ action: 'write', target: 'Wiki/概念/甲 概念.md' }]
  );
  assert.deepEqual(
    pageCommandsOf('engram --json pages read Wiki/概念/甲.md'),
    [{ action: 'read', target: 'Wiki/概念/甲.md' }]
  );
  assert.deepEqual(
    pageCommandsOf('engram pages read "Wiki/概念/甲.md" && engram pages write "Wiki/概念/甲.md" --title 甲'),
    [
      { action: 'read', target: 'Wiki/概念/甲.md' },
      { action: 'write', target: 'Wiki/概念/甲.md' },
    ]
  );
  assert.deepEqual(
    pageCommandsOf('engram pages insert pos_ab12cd34ef --file -'),
    [{ action: 'insert', target: 'pos_ab12cd34ef' }]
  );
  // 不是 engram / 不是 pages：不给预览添乱
  assert.deepEqual(pageCommandsOf('git status'), []);
  assert.deepEqual(pageCommandsOf('engram search 甲'), []);
});

test('writePathOf：标题引用不算可预览路径', () => {
  assert.equal(writePathOf({ action: 'write', target: 'Wiki/概念/甲.md' }), 'Wiki/概念/甲.md');
  assert.equal(writePathOf({ action: 'write', target: '甲概念' }), '');
  assert.equal(writePathOf({ action: 'insert', target: 'pos_ab12cd34ef' }), '');
});

test('probeOfMarkdownLine：去掉 Markdown 标记，留下渲染后的文字', () => {
  assert.equal(probeOfMarkdownLine('## 当前理解'), '当前理解');
  assert.equal(probeOfMarkdownLine('- **重点**：`code` 与 [链接](https://x)'), '重点：code 与 链接');
  assert.equal(probeOfMarkdownLine('| 甲 | 乙 |'), '甲 乙');
  assert.equal(probeOfMarkdownLine('   '), '');
});

test('diffAddedLines：插入、替换与新建页', () => {
  const before = ['# 甲', '', '第一段。', '', '第二段。'].join('\n');
  const after = ['# 甲', '', '第一段。', '', '新插入的一段。', '', '第二段。'].join('\n');
  // 差分按行给结果：插入段落的空行也算新增（界面上只统计 / 高亮有文字的行走）
  assert.deepEqual(diffAddedLines(before, after), [
    { text: '新插入的一段。', line: 5 },
    { text: '', line: 6 },
  ]);

  const replaced = ['# 甲', '', '第一段。', '', '新的第二段。'].join('\n');
  assert.deepEqual(
    diffAddedLines(before, replaced).map((line) => line.text),
    ['新的第二段。']
  );

  // 新页：基线为空时整页都是新增（空行与空基线对齐，不计入）
  assert.equal(diffAddedLines('', '# 新页\n\n正文').length, 2);
  // 没有任何变化
  assert.deepEqual(diffAddedLines(before, before), []);
});

test('diffAddedLines：行号按写入后的正文计', () => {
  const before = 'a\nb\nc';
  const after = 'a\nb\nc\nd\ne';
  assert.deepEqual(diffAddedLines(before, after), [
    { text: 'd', line: 4 },
    { text: 'e', line: 5 },
  ]);
});
