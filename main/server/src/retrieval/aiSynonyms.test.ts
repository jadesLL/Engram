import test from 'node:test';
import assert from 'node:assert/strict';
import type { ResolvedAgentEndpoint } from '../assistant/nativeConfig.js';
import {
  buildAiSynonymRequest,
  clearAiSynonymCache,
  parseAiSynonymResponse,
  resolveSearchSynonyms,
} from './aiSynonyms.js';

const OPENAI_ENDPOINT: ResolvedAgentEndpoint = {
  provider: 'deepseek-official',
  providerLabel: 'DeepSeek',
  model: 'deepseek-chat',
  api: 'openai-completions',
  baseUrl: 'https://api.deepseek.com',
  apiKey: 'sk-test-key',
  contextWindow: 128000,
  supportsImage: false,
};

const ANTHROPIC_ENDPOINT: ResolvedAgentEndpoint = {
  provider: 'claude',
  providerLabel: 'Claude',
  model: 'claude-3-5-haiku',
  api: 'anthropic-messages',
  baseUrl: 'https://api.anthropic.com',
  apiKey: 'sk-ant-test',
  contextWindow: 200000,
  supportsImage: true,
};

const RESPONSES_ENDPOINT: ResolvedAgentEndpoint = {
  provider: 'openai-resp',
  providerLabel: 'OpenAI',
  model: 'gpt-4.1-mini',
  api: 'openai-responses',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: 'sk-openai-test',
  contextWindow: 128000,
  supportsImage: true,
};

test('parseAiSynonymResponse 清洗格式、过滤单字与原查询、限制数量', () => {
  const parsed = parseAiSynonymResponse(
    '同义词：1. 投产, 上线, 发, 怎么部署, 发布, 部署方案说明！, 灰度发布, 切流, 上架, 再多一个',
    '怎么部署',
  );
  assert.deepEqual(parsed, ['投产', '上线', '发布', '灰度发布', '切流', '上架']);
  assert.deepEqual(parseAiSynonymResponse('NONE', '123456'), []);
  assert.deepEqual(parseAiSynonymResponse('无', '123456'), []);
  assert.deepEqual(parseAiSynonymResponse('', '测试'), []);
});

test('buildAiSynonymRequest 正确适配三种模型线协议', () => {
  const chat = buildAiSynonymRequest(OPENAI_ENDPOINT, '发版');
  assert.ok(chat);
  assert.equal(chat.url, 'https://api.deepseek.com/chat/completions');
  assert.equal(chat.pick({ choices: [{ message: { content: '发布,上线' } }] }), '发布,上线');

  const ant = buildAiSynonymRequest(ANTHROPIC_ENDPOINT, '发版');
  assert.ok(ant);
  assert.equal(ant.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(ant.headers['x-api-key'], 'sk-ant-test');
  assert.equal(ant.pick({ content: [{ type: 'text', text: '发布,投产' }] }), '发布,投产');

  const resp = buildAiSynonymRequest(RESPONSES_ENDPOINT, '发版');
  assert.ok(resp);
  assert.equal(resp.url, 'https://api.openai.com/v1/responses');
  assert.equal(resp.pick({ output_text: '发布,上线' }), '发布,上线');
});

test('resolveSearchSynonyms 优先采用 AI 实时扩词并命中缓存', async () => {
  clearAiSynonymCache();
  let calls = 0;
  const fakeFetch: typeof fetch = (async () => {
    calls += 1;
    return new Response(
      JSON.stringify({ choices: [{ message: { content: '容器编排,K8s,Kubernetes' } }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;

  const first = await resolveSearchSynonyms('集群调度', {
    resolveEndpoint: () => OPENAI_ENDPOINT,
    fetchImpl: fakeFetch,
    bypassCache: false,
  });
  assert.equal(first.source, 'ai');
  assert.equal(first.cached, false);
  assert.deepEqual(first.terms, ['容器编排', 'K8s', 'Kubernetes']);
  assert.equal(calls, 1);

  const second = await resolveSearchSynonyms('集群调度', {
    resolveEndpoint: () => OPENAI_ENDPOINT,
    fetchImpl: fakeFetch,
    bypassCache: false,
  });
  assert.equal(second.source, 'ai');
  assert.equal(second.cached, true);
  assert.deepEqual(second.terms, ['容器编排', 'K8s', 'Kubernetes']);
  assert.equal(calls, 1, '重复查询应命中缓存，不再请求模型');
});

test('resolveSearchSynonyms 未配模型、请求失败或超时时自动回退只读内置词表', async () => {
  clearAiSynonymCache();

  // 1. 未配置模型
  const noModel = await resolveSearchSynonyms('怎么上线', {
    resolveEndpoint: () => null,
  });
  assert.equal(noModel.source, 'builtin');
  assert.ok(noModel.terms.includes('部署') && noModel.terms.includes('发布'));

  // 2. 接口返回非 200
  const httpFail = await resolveSearchSynonyms('怎么上线', {
    resolveEndpoint: () => OPENAI_ENDPOINT,
    fetchImpl: (async () => new Response('boom', { status: 500 })) as typeof fetch,
  });
  assert.equal(httpFail.source, 'builtin');
  assert.ok(httpFail.terms.includes('部署'));

  // 3. 网络抛错 / 超时
  const netFail = await resolveSearchSynonyms('怎么上线', {
    resolveEndpoint: () => OPENAI_ENDPOINT,
    fetchImpl: (async () => {
      throw new Error('timeout');
    }) as typeof fetch,
  });
  assert.equal(netFail.source, 'builtin');
  assert.ok(netFail.terms.includes('部署'));

  // 4. 模型返回 NONE 时仍允许内置词表兜底；无内置命中的词返回 none
  const noneBoth = await resolveSearchSynonyms('银河窗口', {
    resolveEndpoint: () => OPENAI_ENDPOINT,
    fetchImpl: (async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: 'NONE' } }] }), {
        status: 200,
      })) as typeof fetch,
  });
  assert.equal(noneBoth.source, 'none');
  assert.deepEqual(noneBoth.terms, []);
});

test('单字查询跳过 AI 请求，避免无效调用', async () => {
  let called = false;
  const res = await resolveSearchSynonyms('器', {
    resolveEndpoint: () => OPENAI_ENDPOINT,
    fetchImpl: (async () => {
      called = true;
      return new Response('{}', { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(called, false);
  assert.equal(res.source, 'none');
  assert.deepEqual(res.terms, []);
});
