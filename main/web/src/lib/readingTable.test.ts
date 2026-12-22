import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  classifyTableColumns,
  computeDesktopTableBleed,
  estimateDesktopTableWidth,
  weightedTextLength,
} from './readingTable.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.resolve(here, '..', rel), 'utf8');

test('weightedTextLength 按中英文视觉宽度折算并折叠多余空白', () => {
  assert.equal(weightedTextLength('序号'), 2);
  assert.equal(weightedTextLength('  全员共识  '), 4);
  assert.ok(weightedTextLength('ACS') < weightedTextLength('共识级'));
  assert.equal(weightedTextLength('   '), 0);
});

test('classifyTableColumns 区分短列/中列/长句列：短列防碎字，长句列给足宽', () => {
  const plans = classifyTableColumns(
    ['序号', '根因', '关键改进任务（提炼合并，每根因≤3条）', '提出组别', '提出组数', '共识等级', '建议牵头部门/角色'],
    [
      [
        '1',
        '根因一 主战场不聚焦、考核不刚性',
        '锁定战略，绑定责任人：以 SHC 流程和商机审视选定主战场客户，明确各层级必赢之仗并与个人强绑定，专人专岗主攻、资源倾斜',
        '第一、二、三、四、五组',
        '5',
        '全员共识',
        '区总、区域经理；销服部门管理者',
      ],
      [
        '12',
        '根因四 缺少组织经验沉淀、无销售工具库',
        '复用激励：建立培训与内部分享机制，把经验萃取、案例授课纳入晋升评价，推动优秀打法跨区域复制',
        '第二、三、四组',
        '3',
        '较高共识',
        '能力培训中心；行业线；各城市经理',
      ],
    ],
  );

  assert.equal(plans.length, 7);
  // 序号 / 提出组数 / 共识等级 均为紧凑列，不拆行
  assert.equal(plans[0].kind, 'compact');
  assert.equal(plans[0].cellNowrap, true);
  assert.equal(plans[4].kind, 'compact');
  assert.equal(plans[4].cellNowrap, true);
  assert.equal(plans[5].kind, 'compact');
  assert.equal(plans[5].cellNowrap, true);

  // 根因 / 提出组别 / 建议牵头部门 为中等列，允许换行但带最小列宽保护
  assert.equal(plans[1].kind, 'medium');
  assert.equal(plans[1].cellNowrap, false);
  assert.ok(plans[1].minWidthEm >= 7);

  // 关键改进任务 为长句列，允许换行并分配最宽基准
  assert.equal(plans[2].kind, 'wide');
  assert.equal(plans[2].cellNowrap, false);
  assert.ok(plans[2].minWidthEm >= 14);
  assert.ok(plans[2].desiredPxAt15 > plans[1].desiredPxAt15);

  const desired = estimateDesktopTableWidth(plans);
  assert.ok(desired > 1100 && desired < 1600, `7 列宽表理想宽度应在 1100–1600px，实际 ${desired}`);
});

test('computeDesktopTableBleed 常规窄表与正文对齐，宽表对称利用两侧留白且不越界', () => {
  // 3 列常规窄表：理想宽度 520 <= 正文 920，不外扩
  assert.equal(
    computeDesktopTableBleed({
      articleWidth: 920,
      availableWidth: 1360,
      desiredWidth: 520,
      columnCount: 3,
      expanded: false,
    }),
    0,
  );

  // 7 列 Excel 转换表：理想宽度 1280 > 正文 920，左右各扩 180px
  assert.equal(
    computeDesktopTableBleed({
      articleWidth: 920,
      availableWidth: 1360,
      desiredWidth: 1280,
      columnCount: 7,
      expanded: false,
    }),
    180,
  );

  // 超宽 14 列表：理想宽度 2100 > 可用区 1360，最多铺满 availableWidth（左右各 220px）
  assert.equal(
    computeDesktopTableBleed({
      articleWidth: 920,
      availableWidth: 1360,
      desiredWidth: 2100,
      columnCount: 14,
      expanded: false,
    }),
    220,
  );

  // 手动点「宽幅展开」：即便是普通表格也铺满可用区
  assert.equal(
    computeDesktopTableBleed({
      articleWidth: 920,
      availableWidth: 1360,
      desiredWidth: 600,
      columnCount: 4,
      expanded: true,
    }),
    220,
  );

  // 正文已铺满 100% 时（无多余留白）：恒为 0
  assert.equal(
    computeDesktopTableBleed({
      articleWidth: 1360,
      availableWidth: 1360,
      desiredWidth: 1800,
      columnCount: 10,
      expanded: true,
    }),
    0,
  );
});

test('桌面端阅读态与编辑态均放开表格自动换行，且桌面端不再触发 0.6 倍强缩', () => {
  const reading = readSrc('components/ReadingPreview.vue');
  const editor = readSrc('views/EditorView.vue');

  // 阅读态桌面通用规则：display: table + word-break: normal + th/td white-space: normal
  const tableRule = reading.match(/\.reading-content :deep\(table\) \{([^}]*)\}/);
  assert.ok(tableRule, 'ReadingPreview.vue 缺少 .reading-content :deep(table)');
  assert.match(tableRule[1], /display:\s*table;/, '桌面阅读态表格仍受 Vditor display:block 影响');
  assert.match(tableRule[1], /word-break:\s*normal;/, '桌面阅读态表格仍受 Vditor keep-all 影响');

  const cellRule = reading.match(/\.reading-content :deep\(th\),\s*\.reading-content :deep\(td\) \{([^}]*)\}/);
  assert.ok(cellRule, 'ReadingPreview.vue 缺少 .reading-content :deep(th), td');
  assert.match(cellRule[1], /white-space:\s*normal;/, '桌面阅读态单元格仍是 nowrap，长句会把表格撑爆触发 0.6 强缩');

  // 桌面端跳过 fitWideBlocks 的 zoom 缩小（只保留窄屏缩放）
  assert.match(
    reading,
    /const desktop = !narrowReader\.value;[\s\S]*const fitted = desktop \|\| natural <= available \+ 1/,
    'fitWideBlocks 仍在桌面端按 0.6 倍强缩表格字号',
  );

  // 编辑态同样解除 Vditor 的单元格 nowrap
  const editorCells = editor.match(
    /\.editor-area :deep\(\.vditor-ir th\),[\s\S]*?\.editor-area :deep\(\.vditor-sv td\) \{([^}]*)\}/,
  );
  assert.ok(editorCells, 'EditorView.vue 缺少编辑器表格单元格样式');
  assert.match(editorCells[1], /white-space:\s*normal;/, '编辑态单元格未放开自动换行');

  // 全屏表格弹窗不挂 vditor-reset，防止被 Vditor 更高优先级的 white-space: nowrap 覆盖
  assert.doesNotMatch(
    reading,
    /class="table-modal-body\s+vditor-reset"/,
    'table-modal-body 挂了 vditor-reset 会导致 Vditor 的 nowrap 盖过弹窗换行样式',
  );
});
