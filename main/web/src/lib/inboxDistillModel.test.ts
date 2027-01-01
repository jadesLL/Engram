import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  inboxDistillModelOptions,
  inboxDistillSelectOptions,
  inboxModelSupportsVideo,
  inboxVideoModelOptions,
  normalizeInboxModelRoute,
} from './inboxDistillModel.ts';
import { modelChoiceValue, type ChatModelsPayload } from './chatModel.ts';

/**
 * 收集箱提炼模型选择（2027-01 新口径）：
 *  - 不保存「默认提炼模型」：每次点提炼都弹窗，打开时不预选任何项、没有「设为默认」按钮/勾选；
 *  - 选中的模型直接成为内置 Agent 的全局对话模型（对话栏显示与实际运行同一来源）；
 *  - 候选模型与内置 Agent 同源；内容含视频且目录有视频模型时只列支持视频的模型。
 */

const payload: ChatModelsPayload = {
  default: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'medium' },
  defaultReasoningEffort: 'medium',
  preference: { provider: 'deepseek-official', model: 'deepseek-flash' },
  options: [
    {
      provider: 'deepseek-official',
      providerLabel: 'DeepSeek',
      model: 'deepseek-flash',
      label: 'DeepSeek Flash',
      reasoningEfforts: ['low', 'medium', 'high'],
      supportsVideo: false,
    },
    {
      provider: 'dashscope',
      providerLabel: 'DashScope',
      model: 'qwen3.8-omni-flash',
      label: 'Qwen Omni',
      reasoningEfforts: ['low', 'high'],
      supportsVideo: true,
    },
  ],
};

test('模型路由归一化：合法 provider+model 保留并去空白，脏值返回 null', () => {
  assert.deepEqual(normalizeInboxModelRoute({ provider: ' dashscope ', model: ' qwen3.8-omni-flash ' }), {
    provider: 'dashscope',
    model: 'qwen3.8-omni-flash',
  });
  assert.equal(normalizeInboxModelRoute({ provider: 'dashscope' }), null);
  assert.equal(normalizeInboxModelRoute({ provider: '', model: 'x' }), null);
  assert.equal(normalizeInboxModelRoute(null), null);
  assert.equal(normalizeInboxModelRoute('dashscope/qwen'), null);
});

test('弹窗候选与当前默认模型无关：普通条目每次列出全部模型，视频条目优先只列支持视频的模型', () => {
  assert.equal(inboxModelSupportsVideo(payload, { provider: 'dashscope', model: 'qwen3.8-omni-flash' }), true);
  assert.equal(inboxModelSupportsVideo(payload, { provider: 'deepseek-official', model: 'deepseek-flash' }), false);
  assert.equal(inboxModelSupportsVideo(null, { provider: 'dashscope', model: 'qwen3.8-omni-flash' }), false);
  assert.deepEqual(inboxVideoModelOptions(payload).map((item) => item.model), ['qwen3.8-omni-flash']);

  // 非视频条目：每次都给完整候选（不再因为「当前默认模型」而跳过或预选）
  assert.deepEqual(
    inboxDistillModelOptions(payload, false).map((item) => item.model),
    ['deepseek-flash', 'qwen3.8-omni-flash'],
  );

  // 即使当前全局模型本身支持视频，也不直接开始、仍返回候选列表供弹窗选择
  const videoPayload: ChatModelsPayload = {
    ...payload,
    preference: { provider: 'dashscope', model: 'qwen3.8-omni-flash' },
  };
  assert.deepEqual(
    inboxDistillModelOptions(videoPayload, true).map((item) => item.model),
    ['qwen3.8-omni-flash'],
  );

  // 目录没有任何支持视频的模型：退给全部候选，交给服务端既有兜底视频模型与可读提示
  const noVideoPayload: ChatModelsPayload = {
    ...payload,
    options: payload.options.filter((item) => !item.supportsVideo),
  };
  assert.deepEqual(
    inboxDistillModelOptions(noVideoPayload, true).map((item) => item.model),
    ['deepseek-flash'],
  );
  assert.deepEqual(inboxDistillModelOptions(null, false), []);
});

test('弹窗选项编码与目录一致、支持视频带标记（不会因 value 错位选错模型）', () => {
  const options = inboxDistillSelectOptions(payload, false);
  assert.deepEqual(options, [
    { value: 'deepseek-official\u0000deepseek-flash', label: 'DeepSeek · DeepSeek Flash', supportsVideo: false },
    { value: 'dashscope\u0000qwen3.8-omni-flash', label: 'DashScope · Qwen Omni', supportsVideo: true },
  ]);
  assert.equal(modelChoiceValue({ provider: 'dashscope', model: 'qwen3.8-omni-flash' }), 'dashscope\u0000qwen3.8-omni-flash');
});

/** 源码护栏：服务端单一全局模型真源 + 桌面/手机每次弹窗接线不能断 */
const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, '..');
const mainRoot = path.resolve(here, '..', '..', '..');
const readWeb = (rel: string) => fs.readFileSync(path.join(srcRoot, rel), 'utf8');
const readServer = (rel: string) => fs.readFileSync(path.join(mainRoot, 'server', 'src', rel), 'utf8');

test('服务端：提炼运行不再用上下文模型覆盖，选定模型统一写入对话全局偏好', () => {
  const task = readServer('pipeline/inboxAgentTask.ts');
  assert.doesNotMatch(task, /getInboxDistillConfig/, '提炼任务不应再读取收集箱默认模型配置');
  assert.doesNotMatch(task, /options\.modelRoute/, '任务入口不再接收单次模型覆盖');
  assert.doesNotMatch(task, /modelRoute/, '任务上下文不再写入 modelRoute');

  const runner = readServer('assistant/runner.ts');
  assert.match(runner, /chatModelPreferenceRoute\(getChatModelPreference\(\)\)/, '用户会话运行必须读对话全局模型偏好');
  assert.doesNotMatch(runner, /contextModelRoute|normalizeContextModelRoute/, '运行器不应再消费上下文里的模型覆盖');

  const routes = readServer('routes/assistant.ts');
  assert.doesNotMatch(routes, /getInboxDistillConfig/, '重试提炼不应再读取收集箱默认模型');

  const inboxRoutes = readServer('routes/inbox.ts');
  assert.match(inboxRoutes, /parseRequestModelRoute/, '提炼接口没有解析可选的 modelRoute');
  assert.match(inboxRoutes, /模型路由无效/, '非法 modelRoute 没有返回可读错误');
  assert.match(inboxRoutes, /adoptChatModelChoice/, '提炼接口应把弹窗选定模型写入对话全局偏好');

  const chatModels = readServer('assistant/chatModels.ts');
  assert.match(chatModels, /export function adoptChatModelChoice/, '缺少把模型选择写入全局偏好的辅助函数');
  assert.doesNotMatch(chatModels, /normalizeContextModelRoute/, '不应保留无用的上下文模型覆盖解析');
});

test('前端接线：收集箱每次点提炼都弹窗（无预选/无默认），确认即写 chat store 全局模型；对话栏不被保存态卡住', () => {
  const store = readWeb('stores/inbox.ts');
  assert.match(store, /body\.modelRoute = options\.modelRoute/, 'convert 调用没有透传本次选用的模型');
  assert.doesNotMatch(store, /saveDistillModel|distillModel|loadDistillConfig/, '收集箱 store 不应再维护默认提炼模型');

  const desktop = readWeb('views/InboxView.vue');
  assert.match(desktop, /inboxDistillSelectOptions\(chat\.chatModels, distillPromptHasVideo\.value\)/, '桌面端弹窗没有从 chat store 目录取选项');
  assert.match(desktop, /withDistillModelPicker\(item\.capability === 'video'\)/, '桌面端单条提炼没有每次弹窗选模型');
  assert.match(desktop, /withDistillModelPicker\(hasVideoItems\.value\)/, '桌面端全部提炼没有每次弹窗选模型');
  assert.match(desktop, /distillPromptSelected\.value = ''/, '每次打开弹窗必须清空选中（不预选）');
  assert.match(desktop, /:disabled="!distillPromptSelected \|\| distillPromptBusy"/, '未手动选择模型时确认按钮必须禁用');
  assert.match(desktop, /await chat\.chooseChatModel\(\{ provider: route\.provider, model: route\.model \}\)/, '确认后必须把所选模型写进对话全局偏好');
  assert.match(desktop, /inbox\.convert\(\[item\.path\], \{ modelRoute \}\)/, '单条提炼要把所选模型带给服务端');
  assert.doesNotMatch(desktop, /videoPromptSelected\.value = modelChoiceValue\(options\[0\]\)/, '不能预选第一项');
  assert.doesNotMatch(desktop, /设为默认提炼模型|以后收集箱提炼都用这个模型/, '桌面端不应再有「设为默认」勾选');
  assert.doesNotMatch(desktop, /aria-label="收集箱提炼模型"/, '桌面端页头不应再有常驻默认提炼模型下拉');

  const mobile = readWeb('components/MobileInbox.vue');
  assert.match(mobile, /inboxDistillSelectOptions\(chat\.chatModels, modelSheetHasVideo\.value\)/, '手机端弹层没有从 chat store 目录取选项');
  assert.match(mobile, /pickDistillModel\(item\.capability === 'video'\)/, '手机端单条提炼没有每次弹窗');
  assert.match(mobile, /pickDistillModel\(hasVideoTarget\)/, '手机端批量提炼没有每次弹窗');
  assert.match(mobile, /modelSheetSelected\.value = ''/, '手机端每次打开弹层必须清空选中（不预选）');
  assert.match(mobile, /:disabled="!modelSheetSelected \|\| modelSheetBusy"/, '手机端未选模型时开始按钮必须禁用');
  assert.match(mobile, /await chat\.chooseChatModel\(\{ provider: route\.provider, model: route\.model \}\)/, '手机端确认后没有写对话全局偏好');
  assert.doesNotMatch(mobile, /默认提炼模型|设为默认|modelSheetRemember/, '手机端不应再有默认模型入口或「设为默认」勾选');
  assert.match(mobile, /if \(modelSheetOpen\.value\)/, '手机端模型弹层没有接安卓返回键');

  const drawer = readWeb('components/ChatDrawer.vue');
  assert.doesNotMatch(drawer, /savingModelPreference/, '聊天抽屉不应因正在保存而禁用/忽略模型切换');
  const home = readWeb('components/HomeAi.vue');
  assert.doesNotMatch(home, /savingModelPreference/, 'AI 首页不应因正在保存而禁用/忽略模型切换');

  const chatStore = readWeb('stores/chat.ts');
  assert.match(chatStore, /modelPreferenceSync\.chain\.then/, '偏好保存必须串行落库防止乱序覆盖');
  assert.match(chatStore, /staleDuringFlight/, '目录刷新不能回写请求期间刚改过的模型选择');
  assert.match(chatStore, /await this\.flushModelPreference\(\)/, '发送消息前必须等待模型偏好落库');
});
