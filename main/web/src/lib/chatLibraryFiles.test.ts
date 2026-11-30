import test from 'node:test';
import assert from 'node:assert/strict';

// 测试由 node 内置类型擦除直接跑（web 包无额外测试框架），相对导入要带真实扩展名
import {
  MAX_CHAT_LIBRARY_FILES,
  chatLibraryFileFromPath,
  chatLibraryFileName,
  chatLibraryFilesFromMetadata,
  composeChatLibraryMessage,
  isLibraryFilePath,
  libraryFileKind,
  mergeChatLibraryFiles,
  removeChatLibraryFile,
} from './chatLibraryFiles.ts';

/**
 * 知识库文件引用：路径只认 Wiki / 原始资料（收集箱与 AIWorks 不走这条通道），
 * 合并去重、默认话术与消息 metadata 重放。
 */

test('isLibraryFilePath：只认 Wiki 页面与原始资料文件', () => {
  assert.equal(isLibraryFilePath('Wiki/概念/产品.md'), true);
  assert.equal(isLibraryFilePath('\\Wiki\\实体\\客户.md'), true);
  assert.equal(isLibraryFilePath('原始资料/文档/年报.pdf'), true);
  assert.equal(isLibraryFilePath('/原始资料/灵感碎片/想法.md'), true);
  assert.equal(isLibraryFilePath('收集箱/合同.pdf'), false);
  assert.equal(isLibraryFilePath('收集箱/转换结果/合同.md'), false);
  assert.equal(isLibraryFilePath('AIWorks/log/log.md'), false);
  assert.equal(isLibraryFilePath('原始资料备份/a.pdf'), false);
  assert.equal(isLibraryFilePath('Wiki'), false);
  assert.equal(isLibraryFilePath(''), false);
});

test('libraryFileKind：Wiki 按页面读，原始资料按文件读', () => {
  assert.equal(libraryFileKind('Wiki/概念/产品.md'), 'page');
  assert.equal(libraryFileKind('原始资料/文档/年报.pdf'), 'file');
  assert.equal(libraryFileKind('原始资料/文档/纪要.md'), 'file');
});

test('chatLibraryFileName / chatLibraryFileFromPath：补展示名、拒绝非法路径', () => {
  assert.equal(chatLibraryFileName('Wiki/概念/产品规划.md'), '产品规划');
  assert.equal(chatLibraryFileName('原始资料\\文档\\年报.pdf'), '年报.pdf');
  assert.deepEqual(chatLibraryFileFromPath('Wiki\\概念\\产品规划.md'), {
    path: 'Wiki/概念/产品规划.md',
    name: '产品规划',
    kind: 'page',
  });
  assert.deepEqual(chatLibraryFileFromPath('原始资料/文档/合同.pdf', '  客户合同  ', 'p1'), {
    path: '原始资料/文档/合同.pdf',
    name: '客户合同',
    kind: 'file',
    pageId: 'p1',
  });
  assert.equal(chatLibraryFileFromPath('收集箱/合同.pdf'), null);
  assert.equal(chatLibraryFileFromPath('AIWorks/log/log.md'), null);
});

test('mergeChatLibraryFiles：按路径去重、保持先来后到、封顶 20 条', () => {
  const first = chatLibraryFileFromPath('Wiki/概念/a.md')!;
  const second = chatLibraryFileFromPath('原始资料/文档/b.pdf')!;
  const dup = chatLibraryFileFromPath('Wiki/概念/a.md', '重复')!;
  assert.deepEqual(mergeChatLibraryFiles([first], [second, dup]), [first, second]);

  const many = Array.from({ length: 25 }, (_, index) =>
    chatLibraryFileFromPath(`Wiki/概念/${index}.md`)!
  );
  assert.equal(mergeChatLibraryFiles(many, []).length, MAX_CHAT_LIBRARY_FILES);
  assert.deepEqual(removeChatLibraryFile(mergeChatLibraryFiles([first, second], []), 'Wiki/概念/a.md'), [second]);
});

test('chatLibraryFilesFromMetadata：缺失/坏形状返回空；重放时规整路径与展示名', () => {
  assert.deepEqual(chatLibraryFilesFromMetadata(undefined), []);
  assert.deepEqual(chatLibraryFilesFromMetadata({}), []);
  assert.deepEqual(chatLibraryFilesFromMetadata({ libraryFiles: 'oops' }), []);
  assert.deepEqual(chatLibraryFilesFromMetadata({ libraryFiles: [{}, { path: 3 }] }), []);

  const files = chatLibraryFilesFromMetadata({
    libraryFiles: [
      { path: '\\Wiki\\概念\\产品.md', name: ' 产品 ' },
      { path: '收集箱/合同.pdf', name: '合同' },
      { path: 'AIWorks/log/log.md' },
      { path: '原始资料/文档/年报.pdf' },
    ],
  });
  assert.deepEqual(files, [
    { path: 'Wiki/概念/产品.md', name: '产品', kind: 'page' },
    { path: '原始资料/文档/年报.pdf', name: '年报.pdf', kind: 'file' },
  ]);
});

test('composeChatLibraryMessage：有草稿用草稿；只挑文件时补默认任务话术', () => {
  const files = [
    chatLibraryFileFromPath('Wiki/概念/产品规划.md')!,
    chatLibraryFileFromPath('原始资料/文档/年报.pdf')!,
  ];
  assert.equal(composeChatLibraryMessage('  把产品规划改简洁些  ', files), '把产品规划改简洁些');
  const auto = composeChatLibraryMessage('   ', files);
  assert.match(auto, /我引用了知识库里的 2 份文件/);
  assert.match(auto, /请先通读/);
  assert.equal(auto.includes('产品规划.md'), false);
  assert.equal(composeChatLibraryMessage('', []), '');
});
