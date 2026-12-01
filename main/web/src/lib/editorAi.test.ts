import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 编辑页「就地 AI」护栏（2026-11）。
 *
 * 用户要的不是「在 Agent 里提问」，而是右击就能让 AI 直接改正文：
 *  - 任意位置右击 → 给一句要求，内容插到那个位置；
 *  - 选中文字右击 → 改写 / 在选中内容后接写；
 *  - 全文格式美化 → 生成后先预览，确认再应用。
 *
 * 版式与真实模型调用没法单测，按仓库惯例锁源码关键声明：丢掉任何一条，入口或落点就会退回去。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const editorSource = fs.readFileSync(path.resolve(here, '..', 'components', 'MarkdownEditor.vue'), 'utf8');
const viewSource = fs.readFileSync(path.resolve(here, '..', 'views', 'EditorView.vue'), 'utf8');
const dialogSource = fs.readFileSync(path.resolve(here, '..', 'components', 'EditorAiDialog.vue'), 'utf8');

test('工具栏有 AI 入口，手机与桌面工具栏都能点到', () => {
  assert.match(editorSource, /name: 'engram-ai'/, '没有注册 AI 工具栏项');
  assert.match(editorSource, /tip: 'AI 写作（插入 \/ 改写 \/ 全文美化）'/, 'AI 按钮没有提示');
  const mobile = editorSource.match(/const mobileToolbar = \[([\s\S]*?)\];/);
  const desktop = editorSource.match(/const desktopToolbar = \[([\s\S]*?)\];/);
  assert.ok(mobile, '找不到 mobileToolbar');
  assert.ok(desktop, '找不到 desktopToolbar');
  assert.match(mobile ? mobile[1] : '', /aiToolbarItem/, '手机工具栏没有 AI 入口');
  assert.match(desktop ? desktop[1] : '', /aiToolbarItem/, '桌面工具栏没有 AI 入口');
  assert.match(editorSource, /engram-ai[\s\S]{0,80}mousedown/, 'AI 按钮没有 mousedown.prevent，点它会丢选区');
});

test('右击菜单带上插入 / 改写 / 接写 / 全文美化四个入口', () => {
  assert.match(viewSource, /editorAiItems\(selection\)/, '右键菜单没有接入 AI 项');
  assert.match(viewSource, /label: 'AI 在此处插入…'/, '缺少「在此处插入」');
  assert.match(viewSource, /label: 'AI 改写选中文字'/, '缺少「改写选中文字」');
  assert.match(viewSource, /label: 'AI 在选中内容后接写'/, '缺少「在选中内容后接写」');
  assert.match(viewSource, /label: 'AI 全文格式美化'/, '缺少「全文格式美化」');
  assert.match(viewSource, /openAiInsert\(\)/, '插入项没接编辑器');
  assert.match(viewSource, /openAiRewrite\(\)/, '改写项没接编辑器');
  assert.match(viewSource, /openAiContinue\(\)/, '接写项没接编辑器');
  assert.match(viewSource, /openAiBeautify\(\)/, '美化项没接编辑器');
  assert.match(viewSource, /:title="title"/, '编辑器没拿到页面标题，AI 缺页面语境');
});

test('右键落点用 caretRangeFromPoint，点在选区内时保住选区', () => {
  assert.match(editorSource, /caretRangeFromPoint/, '没有按点击坐标取光标');
  assert.match(editorSource, /pointInsideSelection\(selection, event\.clientX, event\.clientY\)/, '没有判断右键点是否在选区内');
  assert.match(editorSource, /contextPointRange = point \? point\.cloneRange\(\) : null/, '没有记住右键落点');
});

test('改写先删选区再插结果，全文美化先预览再整篇替换', () => {
  assert.match(editorSource, /vditor\.deleteValue\(\)/, '改写没有先删除选区');
  assert.match(editorSource, /vditor\.insertValue\(block \? '\\n\\n' \+ text \+ '\\n\\n' : text\)/, '改写结果没有插回原位置');
  // 全文美化已改为全局任务：结果由 store 持有，对话框 syncBeautifyDialog 再映射进预览
  assert.match(editorSource, /aiPreview\.value = task\.result|aiPreview\.value = result\.text/, '美化结果没有进预览');
  assert.match(editorSource, /applyEditorMarkdown\(stripIngestComments\(wikiLinksToMarkdown\(next\)\), false\)/, '美化应用没有走整篇替换');
  assert.match(editorSource, /已应用 AI 格式美化/, '应用后没有反馈');
});

test('AI 对话框四类模式、请求取消与手机档底部面板', () => {
  assert.match(dialogSource, /insert: '让 AI 写在这里'/, '插入标题缺失');
  assert.match(dialogSource, /rewrite: '让 AI 改写这段'/, '改写标题缺失');
  assert.match(dialogSource, /continue: '让 AI 接着写'/, '接写标题缺失');
  assert.match(dialogSource, /beautify: 'AI 全文格式美化'/, '美化标题缺失');
  assert.match(dialogSource, /应用到正文/, '美化预览缺少应用按钮');
  assert.match(dialogSource, /registerBackHandler/, '对话框没有接安卓返回键');
  assert.match(dialogSource, /@media \(max-width: 768px\)/, '对话框没有手机档布局');
});

test('AI 请求走 /api/editor/ai，关闭对话框会 abort', () => {
  assert.match(editorSource, /requestEditorAi\(/, '编辑器没有调用 AI 接口');
  assert.match(editorSource, /new AbortController\(\)/, '请求不可取消');
  assert.match(editorSource, /aiAbort\.abort\(\)/, '关闭时没有取消请求');
  assert.match(editorSource, /inlineInsertAbort\.abort\(\)/, '收起指令行时没有取消请求');
  const lib = fs.readFileSync(path.resolve(here, 'editorAi.ts'), 'utf8');
  assert.match(lib, /'\/api\/editor\/ai'/, '前端契约没指向 /api/editor/ai');
});

test('插入改成光标处的终端指令行，不再打开居中对话框', () => {
  const insertFn = editorSource.match(/function openAiInsert\(\) \{([\s\S]*?)\n\}/);
  assert.ok(insertFn, '找不到 openAiInsert');
  assert.match(insertFn[1], /openInlineInsert\(range\)/, '插入没有走原地指令行');
  assert.doesNotMatch(insertFn[1], /openAiDialog\('insert'\)/, '插入仍在打开居中对话框');
  assert.match(editorSource, /class="ai-inline"/, '缺少终端指令行');
  assert.match(editorSource, /placeholder="直接说要求，⏎ 让 AI 写…"/, '缺少输入提示');
  assert.match(editorSource, /inlineInsertRange = range\.cloneRange\(\)/, '没有记住插入位置');
  assert.match(editorSource, /task: 'insert'/, '请求没有走 insert');
  assert.match(editorSource, /commitInlineReply\(result\.text, result\.truncated\)/, '流式结果没有落回原位置');
  assert.match(editorSource, /closeInlineInsert\(true\)/, '安卓返回键没有先收起指令行');
  assert.match(editorSource, /html\.kb-open \.ai-inline \{ bottom: calc\(10px \+ var\(--safe-bottom\)\); \}/, '键盘弹起时没有跟随');
  assert.match(editorSource, /bottom: calc\(64px \+ var\(--safe-bottom\)\);/, '手机档没有贴在底部导航上方');
});

test('就地 AI 回复走流式：插入点橙色待写入条 + 打字式实时显示', () => {
  assert.match(editorSource, /streamEditorAi\(/, '插入没有走流式接口');
  const lib = fs.readFileSync(path.resolve(here, 'editorAi.ts'), 'utf8');
  assert.match(lib, /'\/api\/editor\/ai\/stream'/, '前端契约没指向流式接口');
  assert.match(lib, /export async function streamEditorAi/, '缺少流式客户端');
  assert.match(lib, /class EditorAiStreamError/, '缺少流式错误（带 partial）');
  // 占位块：真实插在正文里，末尾是橙色待写入条
  assert.match(editorSource, /className = 'ai-write-ghost'/, '缺少流式占位块');
  assert.match(editorSource, /className = 'ai-write-bar'/, '缺少橙色待写入条');
  assert.match(editorSource, /inlineInsertGhostFull\.slice\(0, inlineInsertGhostShown\)/, '没有逐字显示');
  assert.match(editorSource, /\.vditor-host :deep\(\.ai-write-ghost \.ai-write-bar\)/, '待写入条没有样式');
  assert.match(editorSource, /var\(--accent\)/, '待写入条没有用主题橙色');
  // 占位块不能进保存内容
  assert.match(editorSource, /function readEditorMarkdown\(\)/, '读正文时没有摘掉占位块');
  assert.match(editorSource, /stableEditorMarkdown\(composing, readEditorMarkdown\(\), committedMarkdown\)/, '稳定快照没有避开占位块');
  assert.match(editorSource, /ghost\.setAttribute\('contenteditable', 'false'\)/, '占位块应不可编辑');
  // 中途断线/截断保留已写出的部分
  assert.match(editorSource, /result\.truncated \? '已写入 AI 内容（输出中断，已保留写出的部分）'/, '截断时没有保留提示');
  assert.match(editorSource, /error instanceof EditorAiStreamError \? error\.partial : ''/, '没有处理部分正文');
});

test('输入过的就地 AI 会话钉在原地：点外不关、删除/关闭按钮、跨页恢复', () => {
  assert.match(editorSource, /const inlineInsertPinned = computed/, '缺少「输入过」判定');
  assert.match(editorSource, /inlineInsertMessages\.value\.length > 0/, '会话记录没有参与钉住判定');
  assert.match(editorSource, /if \(inlineInsertPinned\.value\) return;\s*\n\s*closeInlineInsert\(\);/, '点外面仍会关掉输入过的会话');
  assert.match(editorSource, /function onInlineEscape\(\)/, 'Esc 没有区分是否输入过');
  assert.match(editorSource, /要结束这个对话，请点输入行右侧的「关闭」/, 'Esc 会直接关掉输入过的会话');
  // 两个按钮：删除（清空记录与草稿） / 关闭（结束会话）
  assert.match(editorSource, /@click="clearInlineConversation"/, '缺少删除按钮');
  assert.match(editorSource, /@click="endInlineConversation"/, '缺少关闭按钮');
  assert.match(editorSource, /name="trash"/, '删除按钮没有图标');
  assert.match(editorSource, /name="x"/, '关闭按钮没有图标');
  assert.match(editorSource, /v-tooltip="'关闭这个对话'"/, '关闭按钮没有提示');
  // 跨页驻留
  assert.match(editorSource, /saveInlineAiSession\(/, '没有保存就地会话');
  assert.match(editorSource, /loadInlineAiSession\(/, '没有恢复就地会话');
  assert.match(editorSource, /function rangeFromInlineAnchor/, '没有按文本找回插入点');
  assert.match(editorSource, /persistInlineSession/, '切页时没有保存会话');
  const session = fs.readFileSync(path.resolve(here, 'inlineAiSession.ts'), 'utf8');
  assert.match(session, /sessionStorage/, '会话没有存 sessionStorage');
  assert.match(session, /export function normalizeInlineSession/, '缺少会话数据校验');
  assert.match(editorSource, /@input="scheduleInlineSessionPersist"/, '输入草稿不会触发保存');
});

test('打开就地 AI 时插入点先让出空位：待写入占位效果', () => {
  // 打开面板就插占位块（pending），把后面的文字顶开
  assert.match(editorSource, /startInlineGhost\(inlineInsertRange!, \{ pending: true \}\)/, '打开面板没有让出空位');
  assert.match(editorSource, /classList\.add\('is-pending'\)/, '缺少待写入态');
  assert.match(editorSource, /\.ai-write-ghost\.is-pending\)/, '待写入态没有样式');
  assert.match(editorSource, /min-width: 104px/, '占位块没有撑开宽度');
  assert.match(editorSource, /@keyframes ai-write-pending/, '待写入态没有呼吸/流光动效');
  // 第一段正文到达：从「待写入」切换成流式字条
  assert.match(editorSource, /function markInlineGhostStreaming/, '缺少待写入态切换');
  assert.match(editorSource, /if \(delta\) markInlineGhostStreaming\(\)/, 'delta 没有切换成流式字条');
  // 删除 / 失败重试 / 恢复草稿也要把空位补回来
  assert.match(editorSource, /const pendingGap = !inlineInsertMessages\.value\.some\(\(turn\) => turn\.role === 'assistant'\)/, '恢复会话没有判断是否已写过');
  assert.match(editorSource, /if \(rangeIsConnected\(range\)\) startInlineGhost\(range, \{ pending: true \}\)/, '失败重试没有补回空位');
  assert.match(editorSource, /inlineInsertRange && rangeIsConnected\(inlineInsertRange\)[\s\S]{0,80}startInlineGhost\(inlineInsertRange, \{ pending: true \}\)/, '停止/删除后没有补回空位');
  // 占位块不能进保存内容：所有读正文路径都要避开
  assert.match(editorSource, /emitStableEditorValue\(readEditorMarkdown\(\)\)/, '组字结束没有避开占位块');
  assert.match(editorSource, /const live = readEditorMarkdown\(\)/, '模型同步没有避开占位块');
});
