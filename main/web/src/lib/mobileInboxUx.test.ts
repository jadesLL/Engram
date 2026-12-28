import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 手机收集箱 v2（MobileInbox.vue）的接线护栏（2026-12 改版：统一可扫描列表流）。
 *
 * 锁住重构后的核心交互契约：
 *  ① 左滑删除不吞纵向滚动（pan-y + 横向 1.3 倍轴锁，纵向交给浏览器）；
 *  ② 顶部固定 + 滚动区独立滚动 + 选择态批量条固定在底栏上方（含 syncShellInset 校准）；
 *  ③ 左滑进回收站直出 4 秒可点「撤销」Snackbar（恢复走 /api/trash/restore）；
 *  ④ 触控热区（顶栏按钮 ≥44 / 列表行 ≥44 / 小控件 ::after 扩热区）与触觉反馈；
 *  ⑤ 显式「多选」+ 500ms 长按进选择态，上下文批量栏按状态出示真实动作、无灰置死按钮；
 *  ⑥ 四档状态筛选 + 原地按来源分组 + 详情与产物预览合体 Sheet + 已入库回看。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, '..');
const source = fs.readFileSync(path.join(srcRoot, 'components/MobileInbox.vue'), 'utf8');

function ruleBody(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = source.match(new RegExp('(?:^|\\n)[ \\t]*' + escaped + '[ \\t]*\\{([^}]*)\\}'));
  assert.ok(m, '找不到规则 ' + selector);
  return m ? m[1] : '';
}

test('① 列表左滑不吞纵向滚动：pan-y + 横向 1.3 倍轴锁，纵向交给浏览器', () => {
  assert.doesNotMatch(
    source,
    /touch-action:\s*none/,
    '收集箱又出现 touch-action: none：手指按在条目上下滑会滚不动',
  );
  assert.match(ruleBody('.mi-row'), /touch-action:\s*pan-y/, '列表行没有把纵向手势交还浏览器');
  assert.match(source, /const AXIS_LOCK_RATIO = 1\.3;/, '没有「横向明显大于纵向才接管」的轴锁常量');
  assert.match(
    source,
    /Math\.abs\(dx\) <= Math\.abs\(dy\) \* AXIS_LOCK_RATIO/,
    '方向判定不是 |dx| > |dy|×1.3 才接管横向',
  );
  assert.match(source, /dragAxis\.value = 'scroll'/, '没有「判成纵向后放行」的状态');
  assert.match(source, /if \(dragAxis\.value === 'scroll'\) return;/, '判成纵向滚动后仍在改 dragX');
});

test('② 视口骨架：组件吃满内容盒、列表独立滚动、底栏让位校准', () => {
  assert.match(ruleBody('.mob-inbox'), /height:\s*100%/, '组件没吃满内容区高度');
  assert.match(ruleBody('.mob-inbox'), /overflow:\s*hidden/, '组件没截断外层滚动');
  assert.match(ruleBody('.mi-stage'), /overflow-y:\s*auto/, '主列表区没有独立滚动容器');
  const stageAt = source.indexOf('.mi-stage {');
  const batchAt = source.indexOf('.mi-batch-bar {');
  assert.ok(batchAt > stageAt, '批量动作条不在主列表区之后');
  assert.match(ruleBody('.mi-batch-bar'), /flex:\s*none/, '批量动作条没有固定占位');
  assert.match(source, /function syncShellInset\(\)/, '没有按底栏实际高度校准的让位逻辑');
  assert.match(source, /--mi-shell-extra/, '没有底栏让位用 CSS 变量');
});

test('③ 左滑进回收站后可撤销：4 秒可点 Snackbar，恢复走回收站 API', () => {
  assert.match(source, /import \{ notify, pushToast \} from '\.\.\/lib\/notify'/, '没有用现有带 action 的 toast 能力');
  assert.match(source, /const trashId = await trashIdFor\(item\.path\)/, '删除后没有找回回收站条目 id');
  assert.match(source, /duration:\s*4000/, 'Snackbar 不是 4 秒自动消失');
  assert.match(source, /label: '撤销'/, 'Snackbar 没有「撤销」动作');
  assert.match(source, /clickable: true/, 'Snackbar 不能整条点击撤销');
  assert.match(
    source,
    /api\.post\('\/api\/trash\/restore', \{ ids: \[trashId\] \}\)/,
    '撤销没有走回收站恢复接口',
  );
  assert.match(
    source,
    /function removeBySwipe\(item: InboxItem\): void \{\s*void trashItem\(item\);/,
    '左滑还在弹二次确认框：加速手势变慢',
  );
});

test('④ 触控目标与触觉反馈：图标 44、列表行 ≥44、小控件 ::after 扩热区', () => {
  const icon = ruleBody('.mi-iconbtn');
  assert.match(icon, /width:\s*44px/, '顶栏图标按钮不足 44px');
  assert.match(icon, /height:\s*44px/, '顶栏图标按钮不足 44px');
  const row = ruleBody('.mi-row');
  const rowHeight = Number((row.match(/min-height:\s*(\d+)px/) || [])[1] || 0);
  assert.ok(rowHeight >= 44, '列表行最小高度不到 44px');
  assert.match(ruleBody('.mi-batch-btn'), /height:\s*44px/, '批量按钮不到 44px 触控高度');
  for (const selector of ['.mi-capture-btn::after', '.mi-row-act::after', '.mi-banner button::after', '.mi-sec-btn::after']) {
    const body = ruleBody(selector);
    assert.match(body, /content:\s*''/, selector + ' 没有扩热区伪元素');
    assert.match(body, /position:\s*absolute/, selector + ' 扩热区不是绝对定位');
  }
  assert.match(source, /import \{ haptic \} from '\.\.\/lib\/haptics'/, '没有接触觉反馈');
  assert.match(source, /await inbox\.remove\(item\.path\);\s*haptic\('warning'\)/, '移入回收站没有 warning 振动');
  assert.match(source, /await inbox\.adopt\(item\.path\);\s*app\.bumpSidebar\(\);\s*haptic\('success'\)/, '单条入库没有 success 振动');
});

test('⑤ 多选批量：顶栏显式入口 + 500ms 长按、可见范围全选、无灰置死按钮', () => {
  assert.match(source, /@click="enterSelectMode\(\)"[\s\S]{0,40}>多选<\/button>/, '顶栏缺少显式「多选」入口');
  assert.match(source, /const LONG_PRESS_MS = 500;/, '长按阈值不是 500ms');
  assert.match(source, /const LONG_PRESS_MOVE_PX = 10;/, '没有长按位移取消阈值');
  assert.match(
    source,
    /if \(Math\.abs\(dx\) > LONG_PRESS_MOVE_PX \|\| Math\.abs\(dy\) > LONG_PRESS_MOVE_PX\) cancelLongPress\(\);/,
    '手指移动后没有取消长按',
  );
  assert.match(source, /if \(selectMode\.value\) return;/, '选择态下没有停用行滑动手势');
  assert.match(source, /if \(Date\.now\(\) < selectGuardUntil\) return;/, '长按松手后的 click 守卫缺失');

  for (const text of ['取消', '已选 {{ selectedPaths.length }} 条', '全选']) {
    assert.ok(source.includes(text), '选择态顶栏缺「' + text + '」');
  }
  assert.match(
    source,
    /const selectableItems = computed<InboxItem\[\]>\(\(\) => filteredItems\.value\);/,
    '全选范围不是当前可见列表',
  );
  assert.match(
    source,
    /selectedPaths\.value = allSelected\.value \? \[\] : selectablePaths\.value\.slice\(\);/,
    '全选没有按可见列表勾选',
  );

  // 批量动作动态呈现真实可用操作，不再展示永久置灰的「打标签」死按钮
  assert.doesNotMatch(source, /打标签暂不可用/, '仍残留已淘汰的灰置打标签说明');
  assert.match(source, /async function batchConvert\(\)/, '缺少批量转换');
  assert.match(source, /async function batchAdopt\(\)/, '缺少批量入库');
  assert.match(source, /async function batchTrash\(\)/, '缺少批量回收站');
  assert.match(source, /api\.post\('\/api\/trash\/restore', \{ ids \}\)/, '批量撤销没有走回收站恢复接口');

  // 勾选框扩热区
  const cbAfter = ruleBody('.mi-checkbox::after');
  assert.match(cbAfter, /content:\s*''/, '勾选框没有扩热区伪元素');
  assert.match(cbAfter, /left:\s*-11px/, '勾选框命中区未补足 44px');
});

test('⑥ 四档筛选 + 原地按来源分组 + 详情与产物预览合体 + 返回键注册', () => {
  assert.match(source, /type InboxFilter = 'active' \| 'pending' \| 'converted' \| 'adopted';/, '没有四档状态分类');
  for (const label of ['未入库', '待整理', '已转换', '已入库']) {
    assert.ok(source.includes("label: '" + label + "'"), '分类筛选项缺「' + label + '」');
  }
  assert.match(source, /const filter = ref<InboxFilter>\('active'\);/, '默认分类不是未入库');
  assert.match(source, /type ViewMode = 'list' \| 'groups';/, '缺少时间流/按来源原地切换');
  assert.match(source, /class="mi-group-subhead"/, '按来源分组未合入统一面板内嵌眉标');
  assert.match(source, /class="mi-row-act"/, '列表行缺少右侧直达主操作按钮');
  assert.match(source, /class="mi-detail-tabs"/, '详情与产物预览未合体为同 Sheet 双标签');

  // 产物预览走 /api/inbox/derived + stripFrontmatter + renderMarkdown
  assert.match(source, /if \(item\.status === 'adopted'\) return item\.derivedPath \? 'review' : 'none';/, '已入库主操作不是查看产物');
  assert.match(source, /await inbox\.loadDerived\(item\.path\)/, '产物预览没有读取 /api/inbox/derived');
  assert.match(source, /function stripFrontmatter\(markdown: string\): string/, '产物预览没有去掉 frontmatter');
  assert.match(source, /renderMarkdown\(stripFrontmatter\(derived\.markdown \|\| ''\)\)/, '产物预览没有走 stripFrontmatter');
  assert.match(source, /已入库到 ' \+ item\.adoptedPath/, '列表行没有写出入库落点');
  assert.match(source, /可在「已入库」分类回看/, '入库后提示没有指向「已入库」分类');

  // 安卓返回键与多端同步订阅
  assert.match(source, /registerBackHandler\(/, '未注册 Android 返回键处理');
  assert.match(source, /sync\.indexRevision/, '未订阅同步索引刷新');
});
