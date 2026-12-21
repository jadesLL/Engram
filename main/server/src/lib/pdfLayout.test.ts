import test from 'node:test';
import assert from 'node:assert/strict';
import { assemblePdfPages, layoutPdfPageLines, type PdfTextItem } from './pdfLayout.js';

function item(str: string, x: number, y: number, width = str.length * 8, height = 12): PdfTextItem {
  return { str, width, height, transform: [height, 0, 0, height, x, y] };
}

test('layoutPdfPageLines：双栏排版按「先左栏、再右栏」还原，不左右串行', () => {
  const items: PdfTextItem[] = [
    // 全宽标题
    item('双栏技术白皮书', 180, 760, 200, 18),
    // 故意交错传入左右两栏的文本项
    item('左栏第一行内容', 40, 700, 140),
    item('右栏第一行内容', 320, 700, 140),
    item('左栏第二行内容', 40, 684, 140),
    item('右栏第二行内容', 320, 684, 140),
    item('左栏第三行内容', 40, 668, 140),
    item('右栏第三行内容', 320, 668, 140),
    item('左栏第四行内容', 40, 652, 140),
    item('右栏第四行内容', 320, 652, 140),
    item('左栏第五行内容', 40, 636, 140),
    item('右栏第五行内容', 320, 636, 140),
    item('左栏第六行内容', 40, 620, 140),
    item('右栏第六行内容', 320, 620, 140),
  ];

  const paras = layoutPdfPageLines(items);
  const full = paras.join('\n');
  assert.ok(full.indexOf('双栏技术白皮书') < full.indexOf('左栏第一行内容'));
  assert.ok(full.indexOf('左栏第六行内容') < full.indexOf('右栏第一行内容'), '左栏必须整体排在右栏之前');
});

test('layoutPdfPageLines：明显横向列间距还原为表格行', () => {
  const items: PdfTextItem[] = [
    item('型号', 40, 700, 32),
    item('精度', 200, 700, 32),
    item('价格', 360, 700, 32),
    item('MT6901', 40, 680, 48),
    item('23bit', 200, 680, 40),
    item('18元', 360, 680, 32),
  ];
  const paras = layoutPdfPageLines(items);
  assert.equal(paras[0], '| 型号 | 精度 | 价格 |');
  assert.equal(paras[1], '| MT6901 | 23bit | 18元 |');
});

test('assemblePdfPages：多页重复页眉页脚与纯页码自动剥离，跨页未完句子自然衔接', () => {
  const pages = [
    ['公司内部机密文档', '第一章概述说明了核心架构，这一段话在页尾还没说完', '1 / 3'],
    ['公司内部机密文档', '紧接着在第二页开头继续展开细节。', '2 / 3'],
    ['公司内部机密文档', '第二章结论完整结束。', '3 / 3'],
  ];
  const text = assemblePdfPages(pages);
  assert.equal(text.includes('公司内部机密文档'), false, '重复页眉应被剥离');
  assert.equal(text.includes('1 / 3'), false, '纯页码应被剥离');
  assert.match(text, /还没说完紧接着在第二页开头继续展开细节。/, '跨页断句应自然合并，不强插 ## 第 N 页');
  assert.doesNotMatch(text, /## 第 \d+ 页/);
});
