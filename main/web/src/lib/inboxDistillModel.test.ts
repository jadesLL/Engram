import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  inboxEffectiveModelRoute,
  inboxModelSelectOptions,
  inboxModelSupportsVideo,
  inboxVideoModelOptions,
  normalizeInboxDistillConfig,
  normalizeInboxModelRoute,
  videoModelPromptOptions,
} from './inboxDistillModel.ts';
import { modelChoiceValue, type ChatModelsPayload } from './chatModel.ts';

/**
 * 收集箱默认提炼模型 + 视频条目引导（2027-01）：
 *  - 页面下拉从内置 Agent 控制台已配置的模型里选（同一份模型目录），选过即全局记住；
 *  - 未单独设置时跟随对话输入区全局记住的模型（旧行为不变）；
 *  - 视频条目录制到非视频模型时，只要目录里存在支持视频的模型，就弹窗引导改选。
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

test('配置归一化：合法 modelRoute 保留、脏值丢弃、策略回落字幕优先', () => {
  assert.deepEqual(normalizeInboxModelRoute({ provider: ' dashscope ', model: ' qwen3.8-omni-flash ' }), {
    provider: 'dashscope',
    model: 'qwen3.8-omni-flash',
  });
  assert.equal(normalizeInboxModelRoute({ provider: 'dashscope' }), null);
  assert.equal(normalizeInboxModelRoute(null), null);
  assert.deepEqual(
    normalizeInboxDistillConfig({ modelRoute: { provider: 'dashscope', model: 'qwen3.8-omni-flash' }, bilibiliStrategy: 'video-first' }),
    { modelRoute: { provider: 'dashscope', model: 'qwen3.8-omni-flash' }, bilibiliStrategy: 'video-first' },
  );
  assert.deepEqual(normalizeInboxDistillConfig({ modelRoute: { provider: '', model: 'x' } }), {
    modelRoute: null,
    bilibiliStrategy: 'subtitle-first',
  });
});

test('当前生效模型：收集箱默认模型优先；未设置时跟随对话输入区全局记住的模型', () => {
  assert.deepEqual(
    inboxEffectiveModelRoute(payload, { provider: 'dashscope', model: 'qwen3.8-omni-flash' }),
    { provider: 'dashscope', model: 'qwen3.8-omni-flash' },
  );
  assert.deepEqual(inboxEffectiveModelRoute(payload, null), {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
  });
  assert.equal(inboxEffectiveModelRoute(null, null), null);
});

test('视频能力判断与下拉标记：目录里声明支持视频的模型带「可看视频」', () => {
  assert.equal(inboxModelSupportsVideo(payload, { provider: 'dashscope', model: 'qwen3.8-omni-flash' }), true);
  assert.equal(inboxModelSupportsVideo(payload, { provider: 'deepseek-official', model: 'deepseek-flash' }), false);
  assert.equal(inboxModelSupportsVideo(payload, { provider: 'missing', model: 'nope' }), false);
  assert.equal(inboxModelSupportsVideo(null, { provider: 'dashscope', model: 'qwen3.8-omni-flash' }), false);

  assert.deepEqual(
    inboxVideoModelOptions(payload).map((item) => item.model),
    ['qwen3.8-omni-flash'],
  );
  const options = inboxModelSelectOptions(payload);
  assert.deepEqual(options.map((option) => option.label), [
    'DeepSeek · DeepSeek Flash',
    'DashScope · Qwen Omni（可看视频）',
  ]);
  assert.ok(!options[0].label.includes('可看视频'));
});

test('视频引导决策：只有目标含视频 + 当前模型不支持视频 + 目录里有视频模型时才提示', () => {
  const video = { provider: 'dashscope', model: 'qwen3.8-omni-flash' };
  const plain = { provider: 'deepseek-official', model: 'deepseek-flash' };

  assert.deepEqual(
    videoModelPromptOptions(payload, plain, true)?.map((item) => item.model),
    ['qwen3.8-omni-flash'],
    '视频条目 + 非视频模型 + 有视频模型 → 弹窗让选视频模型',
  );
  assert.equal(videoModelPromptOptions(payload, video, true), null, '当前模型已支持视频，不打扰');
  assert.equal(videoModelPromptOptions(payload, plain, false), null, '非视频条目不弹');
  assert.equal(videoModelPromptOptions(payload, null, true), null, '没有当前模型信息时不弹，交给服务端默认');
  assert.equal(
    videoModelPromptOptions(
      { ...payload, options: payload.options.filter((item) => !item.supportsVideo) },
      plain,
      true,
    ),
    null,
    '控制台里没有声明支持视频的模型时不弹（沿用既有兜底视频理解模型）',
  );
});

/** 源码护栏：服务端上下文覆盖 + 两端页面接线不能断 */
const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, '..');
const mainRoot = path.resolve(here, '..', '..', '..');
const readWeb = (rel: string) => fs.readFileSync(path.join(srcRoot, rel), 'utf8');
const readServer = (rel: string) => fs.readFileSync(path.join(mainRoot, 'server', 'src', rel), 'utf8');

test('服务端：收集箱提炼模型写进运行上下文，runner 优先于对话全局模型；重试沿用原模型', () => {
  const task = readServer('pipeline/inboxAgentTask.ts');
  assert.match(task, /getInboxDistillConfig\(\)\.modelRoute/, '提炼任务没有读取收集箱默认模型配置');
  assert.match(task, /\.\.\.\(modelRoute \? \{ modelRoute \} : \{\}\)/, '提炼任务没有把模型路由写进运行上下文');
  assert.match(task, /options\.modelRoute/, '没有支持单次请求的模型覆盖（视频引导选择的模型）');

  const runner = readServer('assistant/runner.ts');
  assert.match(
    runner,
    /normalizeContextModelRoute\(input\.context\?\.modelRoute\)/,
    'runner 没有识别本轮上下文里的模型覆盖',
  );
  assert.match(
    runner,
    /contextModelRoute \?\? chatModelPreferenceRoute\(getChatModelPreference\(\)\)/,
    '本轮模型覆盖没有优先于全局对话模型',
  );

  const routes = readServer('routes/assistant.ts');
  assert.match(
    routes,
    /normalizeContextModelRoute\(existingContext\?\.modelRoute\) \?\? getInboxDistillConfig\(\)\.modelRoute/,
    '重试提炼没有沿用原轮模型（旧运行回退当前收集箱默认模型）',
  );

  const inboxRoutes = readServer('routes/inbox.ts');
  assert.match(inboxRoutes, /parseRequestModelRoute/, '提炼接口没有解析可选的 modelRoute');
  assert.match(inboxRoutes, /模型路由无效/, '非法 modelRoute 没有返回可读错误');

  const config = readServer('lib/inboxConfig.ts');
  assert.match(config, /modelRoute: normalizeInboxModelRoute\(source\.modelRoute\)/, '配置读取没有保留 modelRoute');
  assert.match(config, /inboxRouteAgentConfig\(route\)/, '服务端分块转换候选链没有优先使用收集箱默认模型');
});

test('前端接线：收集箱页面（桌面 + 手机）都有模型下拉与视频引导弹窗，store 走 /api/inbox/config', () => {
  const store = readWeb('stores/inbox.ts');
  assert.match(store, /api\.get\('\/api\/inbox\/config'\)/, 'store 没有读取收集箱提炼配置');
  assert.match(store, /api\.put\('\/api\/inbox\/config', \{ config: \{ modelRoute: nextRoute \} \}\)/, 'store 没有保存默认提炼模型');
  assert.match(store, /body\.modelRoute = options\.modelRoute/, 'convert 调用没有透传本次选用的模型');

  const desktop = readWeb('views/InboxView.vue');
  assert.match(desktop, /inboxModelSelectOptions\(inbox\.chatModels, inbox\.distillModel\)/, '桌面端没有渲染提炼模型下拉');
  assert.match(desktop, /withVideoModelIfNeeded\(item\.capability === 'video'/, '桌面端单条提炼没有视频模型引导');
  assert.match(desktop, /withVideoModelIfNeeded\(hasVideoItems\.value/, '桌面端全部提炼没有视频模型引导');
  assert.match(desktop, /以后收集箱提炼都用这个模型/, '桌面端视频引导弹窗没有设为默认的选项');

  const mobile = readWeb('components/MobileInbox.vue');
  assert.match(mobile, /openDefaultModelSheet/, '手机端没有默认提炼模型入口');
  assert.match(mobile, /inboxModelSelectOptions\(inbox\.chatModels, inbox\.distillModel\)/, '手机端没有渲染模型列表');
  assert.match(mobile, /withVideoModelIfNeeded\(item\.capability === 'video'/, '手机端单条提炼没有视频模型引导');
  assert.match(mobile, /withVideoModelIfNeeded\(hasVideoTarget/, '手机端批量提炼没有视频模型引导');
  assert.match(mobile, /if \(modelSheetOpen\.value\)/, '手机端模型弹层没有接安卓返回键');
});

test('模型下拉选项编码与目录一致（避免页面与视频引导选出的路由值不对）', () => {
  assert.equal(modelChoiceValue({ provider: 'dashscope', model: 'qwen3.8-omni-flash' }), 'dashscope\u0000qwen3.8-omni-flash');
});
