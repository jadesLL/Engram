import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { officeToText, pptxToText, xlsxToText } from './office.js';
import { mammothHtmlToMarkdown } from './docx.js';

test('xlsxToText extracts non-empty sheets into standard markdown tables with header separator and skips blank sheets', async () => {
  const wb = new ExcelJS.Workbook();
  const s1 = wb.addWorksheet('报价单');
  s1.addRow(['项目', '金额', '说明']);
  s1.addRow(['服务器', 12000, { richText: [{ text: '首年' }, { text: '托管' }] }]);
  s1.addRow(['合计', { formula: 'B2*2', result: 24000 }, '含税|备注']);

  wb.addWorksheet('空白页');

  const raw = await wb.xlsx.writeBuffer();
  const buf = Buffer.from(raw);
  const text = await xlsxToText(buf);

  assert.match(text, /^## 报价单/m);
  assert.match(text, /\| 项目 \| 金额 \| 说明 \|/);
  assert.match(text, /\| --- \| --- \| --- \|/, 'Excel 表格必须带标准分隔行以支持长表分块重复表头');
  assert.match(text, /\| 服务器 \| 12000 \| 首年托管 \|/);
  assert.match(text, /\| 合计 \| 24000 \| 含税\/备注 \|/);
  assert.doesNotMatch(text, /空白页/);

  const viaOffice = await officeToText('xlsx', buf);
  assert.equal(viaOffice, text);
});

test('pptxToText merges runs within paragraphs, extracts tables, and includes speaker notes', async () => {
  const zip = new JSZip();
  zip.file(
    'ppt/slides/slide1.xml',
    [
      '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">',
      '<p:cSld><p:spTree>',
      '<p:sp><p:txBody><a:p><a:r><a:t>人工</a:t></a:r><a:r><a:t>智能</a:t></a:r><a:r><a:t>架构评审</a:t></a:r></a:p></p:txBody></p:sp>',
      '<a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>指标</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>目标</a:t></a:r></a:p></a:txBody></a:tc></a:tr>',
      '<a:tr><a:tc><a:txBody><a:p><a:r><a:t>延迟</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>&lt;50ms</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl>',
      '</p:spTree></p:cSld></p:sld>',
    ].join(''),
  );
  zip.file(
    'ppt/notesSlides/notesSlide1.xml',
    '<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><a:p><a:r><a:t>这里强调 Q4 延迟必须压到 50ms 以内</a:t></a:r></a:p><a:p><a:r><a:t>1</a:t></a:r></a:p></p:notes>',
  );
  const buf = await zip.generateAsync({ type: 'nodebuffer' });
  const text = await pptxToText(buf);

  assert.match(text, /## 第 1 页/);
  assert.match(text, /人工智能架构评审/, '同一段落内的多个 a:t run 不应拆成多行碎片');
  assert.match(text, /\| 指标 \| 目标 \|\n\| --- \| --- \|\n\| 延迟 \| <50ms \|/);
  assert.match(text, /> 演讲备注：这里强调 Q4 延迟必须压到 50ms 以内/);
});

test('mammothHtmlToMarkdown preserves tables with paragraph cells, code blocks, quotes, and images', () => {
  const html = [
    '<h1>季度复盘</h1>',
    '<blockquote><p>重点关注交付周期</p></blockquote>',
    '<table><tr><th><p>项目</p></th><th><p>状态</p></th></tr><tr><td><p>一期</p><p>核心库</p></td><td><p>已完成</p></td></tr></table>',
    '<p>查看架构图：</p><p><img src="/media/doc1/docx-img-01.png" alt="架构图" /></p>',
  ].join('');
  const md = mammothHtmlToMarkdown(html);
  assert.match(md, /^# 季度复盘/m);
  assert.match(md, /> 重点关注交付周期/);
  assert.match(md, /\| 项目 \| 状态 \|\n\| --- \| --- \|\n\| 一期 核心库 \| 已完成 \|/);
  assert.match(md, /!\[架构图\]\(\/media\/doc1\/docx-img-01\.png\)/);
});
