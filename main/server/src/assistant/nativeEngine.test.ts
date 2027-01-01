import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LlmStreamError, shouldSendOpenAiCacheKey, streamLlmStep } from './llmStream.js';
import {
  executeWebFetch,
  executeWebSearch,
  extractReadableText,
  isBlockedFetchHost,
  parseBingHtml,
  parseDeepSeekMessagesSearchResponse,
  parseDuckDuckGoHtml,
  resolveDeepSeekMessagesEndpoint,
  resolveDeepSeekToolsEndpoint,
} from './webTools.js';
import { compactMessagesIfNeeded, estimateTextTokens, pruneOldToolOutputs } from './contextCompaction.js';
import { buildNativePromptBundle } from './prompts.js';
import { selectCacheFriendlyHistory } from './nativeRuntime.js';
import type { ResolvedAgentEndpoint } from './nativeConfig.js';

function sseResponse(frames: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(frame));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  });
}

const baseEndpoint: ResolvedAgentEndpoint = {
  provider: 'deepseek-official',
  providerLabel: 'DeepSeek',
  model: 'deepseek-chat',
  api: 'openai-completions',
  baseUrl: 'https://api.deepseek.com',
  apiKey: 'sk-unit-test',
  contextWindow: 128000,
  supportsImage: false,
};

test('llmStream (openai-completions)：支持逐字正文流、思考流、工具调用增量拼接与缓存用量归一化', async () => {
  const textChunks: string[] = [];
  const reasoningChunks: string[] = [];

  const fakeFetch: typeof fetch = async () =>
    sseResponse([
      'data: {"choices":[{"delta":{"reasoning_content":"先查"}}]}\n\n',
      'data: {"choices":[{"delta":{"reasoning_content":"知识库"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"好的，"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"马上查。"}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"knowledge_search","arguments":"{\\"query\\":"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"Engram\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":200,"prompt_cache_hit_tokens":600,"total_tokens":1200}}\n\n',
      'data: [DONE]\n\n',
    ]);

  const result = await streamLlmStep({
    endpoint: baseEndpoint,
    messages: [{ role: 'user', content: '查一下 Engram' }],
    tools: [{ name: 'knowledge_search', description: 'search', parameters: { type: 'object', properties: {} } }],
    fetchImpl: fakeFetch,
    onTextDelta: (d) => textChunks.push(d),
    onReasoningDelta: (d) => reasoningChunks.push(d),
  });

  assert.deepEqual(reasoningChunks, ['先查', '知识库']);
  assert.deepEqual(textChunks, ['好的，', '马上查。']);
  assert.equal(result.reasoning, '先查知识库');
  assert.equal(result.text, '好的，马上查。');
  assert.equal(result.toolCalls.length, 1);
  assert.deepEqual(result.toolCalls[0], {
    id: 'call_1',
    name: 'knowledge_search',
    arguments: '{"query":"Engram"}',
  });
  // inputTokens 为 disjoint 计数：1000 - 600 = 400
  assert.deepEqual(result.usage, {
    inputTokens: 400,
    outputTokens: 200,
    cacheReadTokens: 600,
    totalTokens: 1200,
  });
});

test('llmStream (anthropic-messages)：支持 thinking、text 与 tool_use 流式解析', async () => {
  const textChunks: string[] = [];
  const fakeFetch: typeof fetch = async () =>
    sseResponse([
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":500,"cache_read_input_tokens":300,"output_tokens":0}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"分析中"}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"结果如下"}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"tu_1","name":"pages_read"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"ref\\":\\"首页\\"}"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":80}}\n\n',
    ]);

  const result = await streamLlmStep({
    endpoint: { ...baseEndpoint, api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' },
    messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }],
    fetchImpl: fakeFetch,
    onTextDelta: (d) => textChunks.push(d),
  });

  assert.deepEqual(textChunks, ['结果如下']);
  assert.equal(result.reasoning, '分析中');
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0].name, 'pages_read');
  assert.equal(result.toolCalls[0].arguments, '{"ref":"首页"}');
  assert.equal(result.usage?.inputTokens, 500);
  assert.equal(result.usage?.cacheReadTokens, 300);
  assert.equal(result.usage?.outputTokens, 80);
});

test('llmStream：自定义端点 maxTokens 透传到三种协议请求体，显式 options.maxTokens 优先，未配置回退 128K', async () => {
  const bodies: Array<Record<string, any>> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    bodies.push(JSON.parse(String(init?.body || '{}')) as Record<string, any>);
    const url = String(input);
    if (url.endsWith('/responses')) {
      return sseResponse(['event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n']);
    }
    if (url.endsWith('/messages')) {
      return sseResponse(['event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n']);
    }
    return sseResponse([
      'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ]);
  };

  for (const [api, baseUrl, field] of [
    ['openai-completions', 'https://gw.example/v1', 'max_tokens'],
    ['anthropic-messages', 'https://anthropic.example', 'max_tokens'],
    ['openai-responses', 'https://gw.example/v1', 'max_output_tokens'],
  ] as const) {
    const endpoint: ResolvedAgentEndpoint = {
      ...baseEndpoint,
      api,
      baseUrl,
      model: 'custom-model',
      maxTokens: 16384,
    };
    await streamLlmStep({ endpoint, messages: [{ role: 'user', content: 'hi' }], fetchImpl: fakeFetch });
    assert.equal(bodies[bodies.length - 1][field], 16384, `${api} 请求体 ${field} 应使用 endpoint.maxTokens`);
  }

  await streamLlmStep({
    endpoint: { ...baseEndpoint, maxTokens: 16384 },
    messages: [{ role: 'user', content: 'hi' }],
    maxTokens: 2048,
    fetchImpl: fakeFetch,
  });
  assert.equal(bodies[bodies.length - 1].max_tokens, 2048, '调用方显式传入的 maxTokens 优先');

  await streamLlmStep({
    endpoint: { ...baseEndpoint, maxTokens: undefined },
    messages: [{ role: 'user', content: 'hi' }],
    fetchImpl: fakeFetch,
  });
  assert.equal(bodies[bodies.length - 1].max_tokens, 128_000, '未配置 maxTokens 时默认 128K');
});

test('webTools：SSRF 防护、HTML 提取与免 Key 公共搜索解析', async () => {
  assert.equal(isBlockedFetchHost('127.0.0.1'), true);
  assert.equal(isBlockedFetchHost('169.254.169.254'), true);
  assert.equal(isBlockedFetchHost('192.168.1.101'), true);
  assert.equal(isBlockedFetchHost('localhost'), true);
  assert.equal(isBlockedFetchHost('example.com'), false);

  await assert.rejects(() => executeWebFetch('http://127.0.0.1:8080/secret'), /禁止抓取内网/);

  const extracted = extractReadableText('<html><head><title>测试页</title><style>body{}</style></head><body><script>bad()</script><h1>标题</h1><p>正文内容 &amp; 细节</p></body></html>');
  assert.equal(extracted.title, '测试页');
  assert.match(extracted.content, /正文内容 & 细节/);
  assert.equal(extracted.content.includes('bad()'), false);

  const ddgHits = parseDuckDuckGoHtml(
    '<div class="result__body"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa">示例公司工商信息</a><a class="result__snippet">法定代表人：张三</a></div>',
    5,
  );
  assert.equal(ddgHits.length, 1);
  assert.equal(ddgHits[0].url, 'https://example.com/a');
  assert.equal(ddgHits[0].title, '示例公司工商信息');

  const bingHits = parseBingHtml(
    '<li class="b_algo"><h2><a href="https://example.org/b">必应结果</a></h2><p>摘要内容</p></li>',
    5,
  );
  assert.equal(bingHits.length, 1);
  assert.equal(bingHits[0].url, 'https://example.org/b');

  // 模拟主搜索无 Key 时自动走免 Key 公共检索兜底
  const outcome = await executeWebSearch('Engram', {
    config: { enabled: true, provider: 'auto', apiKey: '', baseUrl: '', fallbackDuckDuckGo: true, maxResults: 5 },
    fetchImpl: async () =>
      new Response(
        '<div class="result__body"><a class="result__a" href="https://engram.test">Engram 官网</a><div class="result__snippet">个人知识大脑</div></div>',
        { status: 200, headers: { 'content-type': 'text/html' } },
      ),
  });
  assert.equal(outcome.fallbackUsed, true);
  assert.equal(outcome.hits.length, 1);
});

test('contextCompaction：token 估算与旧工具输出折叠', () => {
  assert.ok(estimateTextTokens('这是一段中文测试文本') > 5);
  const longText = '很长的原文内容'.repeat(400);
  const messages = [
    { role: 'system' as const, content: 'sys' },
    { role: 'tool' as const, toolCallId: '1', toolName: 'files_read', content: longText },
    { role: 'user' as const, content: 'u1' },
    { role: 'assistant' as const, content: 'a1' },
    { role: 'user' as const, content: 'u2' },
    { role: 'assistant' as const, content: 'a2' },
  ];
  const pruned = pruneOldToolOutputs(messages, 4);
  assert.ok(pruned[1].role === 'tool' && pruned[1].content.length < longText.length);
  assert.match(pruned[1].role === 'tool' ? pruned[1].content : '', /已折叠/);
});

test('nativeConfig 与 nativeTools：只读权限模式剥离写工具，旧 DSH 配置可自动迁移', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-native-engine-'));
  const prevDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = tmp;
  let dbMod: typeof import('../lib/db.js') | null = null;
  try {
    dbMod = await import('../lib/db.js');
    dbMod.migrate();
    const { setAgentConfig } = await import('./config.js');
    const { resolveNativeToolRegistry } = await import('./nativeTools.js');
    setAgentConfig({ permissionMode: 'read-only' });
    const ro = resolveNativeToolRegistry();
    assert.equal(ro.definitions.some((d) => d.name === 'knowledge_search'), true);
    assert.equal(ro.definitions.some((d) => d.name === 'pages_write'), false, '只读模式不得注册写工具');
    assert.equal(ro.definitions.some((d) => d.name === 'inbox_convert'), false, '只读模式不得注册会写产物的分块转换工具');

    setAgentConfig({ permissionMode: 'danger-full-access' });
    const rw = resolveNativeToolRegistry();
    assert.equal(rw.definitions.some((d) => d.name === 'pages_write'), true, '完全访问模式应注册写工具');
  } finally {
    try { dbMod?.db.close(); } catch { /* ignore */ }
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('contextCompaction：未超预算时严格 append-only 不改写旧消息，超预算才批量裁剪或摘要', async () => {
  const longTool = '这是很长的知识库文档原文片段。'.repeat(300); // > 4000 字
  const messages = [
    { role: 'system' as const, content: 'sys' },
    { role: 'user' as const, content: '整理资料' },
    { role: 'assistant' as const, content: '', toolCalls: [{ id: 'c1', name: 'files_read', arguments: '{}' }] },
    { role: 'tool' as const, toolCallId: 'c1', toolName: 'files_read', content: longTool },
    ...Array.from({ length: 8 }, (_, i) => ({
      role: (i % 2 === 0 ? 'assistant' : 'user') as 'assistant' | 'user',
      content: `短消息-${i}`,
    })),
  ];

  // 预算远高于当前 token → 严格保持原数组，保护单轮多步 KV 前缀缓存
  const underBudget = await compactMessagesIfNeeded({
    messages,
    endpoint: baseEndpoint,
    contextWindow: 128000,
    thresholdRatio: 0.75,
  });
  assert.equal(underBudget.compacted, false);
  assert.equal(underBudget.stage, 'none');
  assert.equal(underBudget.messages, messages, '未超预算时不得改写任何历史消息');

  // 构造超过 8000 token 最小预算的大工具载荷 → 触发一级批量裁剪并回落到滞回目标内
  const hugeTool = '文档证据段落一二三四五六七八九十。'.repeat(700); // 约 9000+ 估算 token
  const overMessages = [
    { role: 'system' as const, content: 'sys' },
    { role: 'user' as const, content: '整理资料' },
    { role: 'assistant' as const, content: '', toolCalls: [{ id: 'c1', name: 'files_read', arguments: '{}' }] },
    { role: 'tool' as const, toolCallId: 'c1', toolName: 'files_read', content: hugeTool },
    ...Array.from({ length: 8 }, (_, i) => ({
      role: (i % 2 === 0 ? 'assistant' : 'user') as 'assistant' | 'user',
      content: `后续步骤-${i}`,
    })),
  ];
  const prunedOut = await compactMessagesIfNeeded({
    messages: overMessages,
    endpoint: baseEndpoint,
    contextWindow: 12000,
    thresholdRatio: 0.75,
  });
  assert.equal(prunedOut.compacted, true);
  assert.equal(prunedOut.stage, 'pruned');
  assert.ok(prunedOut.messages[3].role === 'tool' && prunedOut.messages[3].content.includes('已折叠'));

  // 若裁剪后仍然超出滞回目标 → 触发二级模型摘要
  const massiveChat = [
    { role: 'system' as const, content: 'sys' },
    { role: 'user' as const, content: '初始任务目标' },
    ...Array.from({ length: 12 }, (_, i) => ({
      role: (i % 2 === 0 ? 'assistant' : 'user') as 'assistant' | 'user',
      content: `第${i}轮长讨论内容：${'知识库分析细节'.repeat(220)}`,
    })),
  ];
  const summarized = await compactMessagesIfNeeded({
    messages: massiveChat,
    endpoint: baseEndpoint,
    contextWindow: 12000,
    thresholdRatio: 0.75,
    fetchImpl: async () =>
      sseResponse([
        'data: {"choices":[{"delta":{"content":"已压缩的工作纪要：保留关键路径与结论。"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ]),
  });
  assert.equal(summarized.compacted, true);
  assert.equal(summarized.stage, 'summarized');
  assert.ok(summarized.messages.some((m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('早期步骤工作纪要')));
});

test('contextCompaction：摘要请求优先复用热前缀（原 system/消息 + 同套工具定义），仅尾部追加压缩指令', async () => {
  const long = '长讨论内容'.repeat(300);
  const messages = [
    { role: 'system' as const, content: 'SYS HOT' },
    { role: 'user' as const, content: '初始任务' },
    ...Array.from({ length: 10 }, (_, i) => ({
      role: (i % 2 === 0 ? 'assistant' : 'user') as 'assistant' | 'user',
      content: `第${i}轮：${long}`,
    })),
  ];
  const tools = [{ name: 'knowledge_search', description: 'search', parameters: { type: 'object', properties: {} } }];
  const bodies: any[] = [];
  const usages: any[] = [];
  const out = await compactMessagesIfNeeded({
    messages,
    endpoint: baseEndpoint,
    contextWindow: 20000,
    thresholdRatio: 0.4,
    tools,
    onUsage: (usage) => usages.push(usage),
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body || '{}')));
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"热前缀摘要结果"},"finish_reason":"stop"}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":9000,"completion_tokens":50,"prompt_cache_hit_tokens":8000,"total_tokens":9050}}\n\n',
        'data: [DONE]\n\n',
      ]);
    },
  });
  assert.equal(out.compacted, true);
  assert.equal(out.stage, 'summarized');
  assert.equal(bodies.length, 1, '输入装得下时只发一次热前缀摘要请求');
  const sent = bodies[0];
  assert.equal(sent.messages[0].content, 'SYS HOT');
  assert.equal(sent.messages[1].content, '初始任务');
  // 前缀逐条等于原会话（不含末尾被保留的 tail），最后才是压缩指令
  const instruction = sent.messages[sent.messages.length - 1];
  assert.match(instruction.content, /系统请求/);
  assert.equal(sent.messages.length, 12, '原会话前 11 条 + 1 条压缩指令');
  for (let i = 0; i < 11; i += 1) {
    assert.deepEqual(sent.messages[i], { role: messages[i].role, content: messages[i].content });
  }
  assert.equal(Array.isArray(sent.tools), true, '热前缀摘要请求必须携带同一套工具定义以保持前缀一致');
  assert.equal(sent.tools[0].function.name, 'knowledge_search');
  assert.equal(usages.length, 1);
  assert.equal(usages[0].cacheReadTokens, 8000);
  assert.ok(out.messages.some((m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('热前缀摘要结果')));
});

test('contextCompaction：热前缀超出窗口时跳过，退回独立 transcript 摘要；热前缀失败时也能回退成功', async () => {
  const huge = '超长记录内容'.repeat(600);
  const tooLarge = [
    { role: 'system' as const, content: 'SYS' },
    { role: 'user' as const, content: '任务' },
    ...Array.from({ length: 6 }, (_, i) => ({
      role: 'assistant' as const,
      content: `段落${i}：${huge}`,
    })),
    { role: 'user' as const, content: '最后问题' },
  ];
  const bodies: any[] = [];
  const out = await compactMessagesIfNeeded({
    messages: tooLarge,
    endpoint: baseEndpoint,
    contextWindow: 12000,
    thresholdRatio: 0.4,
    tools: [{ name: 'knowledge_search', description: 'search', parameters: { type: 'object', properties: {} } }],
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body || '{}')));
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"回退摘要结果"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    },
  });
  assert.equal(out.compacted, true);
  assert.equal(out.stage, 'summarized');
  assert.equal(bodies.length, 1, '放不下热前缀时直接走独立摘要，不浪费一次超长请求');
  assert.match(bodies[0].messages[0].content, /上下文压缩助手/);
  assert.equal(bodies[0].tools, undefined);
  assert.ok(out.messages.some((m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('回退摘要结果')));

  // 热前缀请求失败（如网关仍判超长）→ 自动退回独立 transcript 摘要
  const fallbackBodies: any[] = [];
  const long = '长讨论内容'.repeat(300);
  const fitting = [
    { role: 'system' as const, content: 'SYS HOT' },
    { role: 'user' as const, content: '初始任务' },
    ...Array.from({ length: 10 }, (_, i) => ({
      role: (i % 2 === 0 ? 'assistant' : 'user') as 'assistant' | 'user',
      content: `第${i}轮：${long}`,
    })),
  ];
  const out2 = await compactMessagesIfNeeded({
    messages: fitting,
    endpoint: baseEndpoint,
    contextWindow: 20000,
    thresholdRatio: 0.4,
    tools: [{ name: 'knowledge_search', description: 'search', parameters: { type: 'object', properties: {} } }],
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      fallbackBodies.push(body);
      const last = body.messages?.[body.messages.length - 1];
      if (String(last?.content || '').includes('系统请求')) {
        return new Response(JSON.stringify({ error: { message: 'This model maximum context length is 12000 tokens.' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"回退摘要成功"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    },
  });
  assert.equal(out2.compacted, true);
  assert.equal(out2.stage, 'summarized');
  assert.ok(fallbackBodies.some((b) => String(b.messages?.at(-1)?.content || '').includes('系统请求')), '应先尝试过热前缀');
  assert.ok(fallbackBodies.some((b) => String(b.messages?.[0]?.content || '').includes('上下文压缩助手')), '失败后应回退独立摘要');
  assert.ok(out2.messages.some((m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('回退摘要成功')));
});

test('llmStream (anthropic-messages)：自动写入 tools/system/末条消息 cache_control 断点，不支持时 400 自动降级', async () => {
  const bodies: any[] = [];
  const fakeFetch: typeof fetch = async (_url, init) => {
    const parsed = JSON.parse(String(init?.body || '{}'));
    bodies.push(parsed);
    if (bodies.length === 1) {
      return new Response(JSON.stringify({ error: { message: 'cache_control is not supported by this proxy' } }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    }
    return sseResponse([
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"降级成功"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":10}}\n\n',
    ]);
  };

  const res = await streamLlmStep({
    endpoint: { ...baseEndpoint, api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' },
    messages: [
      { role: 'system', content: '固定系统提示词' },
      { role: 'user', content: '第一问' },
      { role: 'assistant', content: '第一答' },
      { role: 'user', content: '第二问' },
    ],
    tools: [
      { name: 'knowledge_search', description: 'search', parameters: { type: 'object', properties: {} } },
      { name: 'pages_read', description: 'read', parameters: { type: 'object', properties: {} } },
    ],
    fetchImpl: fakeFetch,
  });

  assert.equal(res.text, '降级成功');
  assert.equal(bodies.length, 2);
  // 首次请求包含 3 处 ephemeral 断点
  const first = bodies[0];
  assert.deepEqual(first.system, [{ type: 'text', text: '固定系统提示词', cache_control: { type: 'ephemeral' } }]);
  assert.equal(first.tools[0].cache_control, undefined);
  assert.deepEqual(first.tools[1].cache_control, { type: 'ephemeral' });
  assert.deepEqual(first.messages[2].content, [{ type: 'text', text: '第二问', cache_control: { type: 'ephemeral' } }]);
  // 降级重发剥离所有 cache_control 且 system 退回纯字符串
  const second = bodies[1];
  assert.equal(second.system, '固定系统提示词');
  assert.equal(second.tools[1].cache_control, undefined);
  assert.equal(second.messages[2].content, '第二问');
});

test('llmStream (openai)：按端点条件透传 prompt_cache_key 并在 400 时自动降级', async () => {
  const openaiEndpoint: ResolvedAgentEndpoint = {
    ...baseEndpoint,
    provider: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4.1',
  };
  assert.equal(shouldSendOpenAiCacheKey(baseEndpoint), false, 'DeepSeek 端点不发 prompt_cache_key');
  assert.equal(shouldSendOpenAiCacheKey(openaiEndpoint), true, 'OpenAI 端点应发 prompt_cache_key');
  assert.equal(
    shouldSendOpenAiCacheKey({ ...baseEndpoint, api: 'openai-responses' }),
    true,
    'Responses 协议应发 prompt_cache_key',
  );

  const sentBodies: any[] = [];
  const result = await streamLlmStep({
    endpoint: openaiEndpoint,
    messages: [{ role: 'user', content: 'ping' }],
    cacheKey: 'engram:sess-123',
    fetchImpl: async (_url, init) => {
      const parsed = JSON.parse(String(init?.body || '{}'));
      sentBodies.push(parsed);
      if (sentBodies.length === 1) {
        return new Response(JSON.stringify({ error: { message: 'Unknown parameter: prompt_cache_key' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"pong"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    },
  });
  assert.equal(result.text, 'pong');
  assert.equal(sentBodies[0].prompt_cache_key, 'engram:sess-123');
  assert.equal(sentBodies[1].prompt_cache_key, undefined);
});

test('prompts：buildNativePromptBundle 保持 systemPrompt 100% 静态，动态手册与调研约束下沉至 userContent', () => {
  const plain = buildNativePromptBundle('你好');
  const weeklyDay1 = buildNativePromptBundle('下周的工作任务有哪些', undefined, new Date('2026-12-21T09:00:00+08:00'));
  const weeklyDay2 = buildNativePromptBundle('下周的工作任务有哪些', undefined, new Date('2026-12-22T09:00:00+08:00'));
  const research = buildNativePromptBundle('调研一下这家公司', {
    currentPage: { id: 'p1', title: '客户笔记' },
    researchTaskId: 'task-abc',
    researchTask: { taskId: 'task-abc', target: '示例科技' },
  });

  assert.equal(plain.systemPrompt, weeklyDay1.systemPrompt);
  assert.equal(weeklyDay1.systemPrompt, weeklyDay2.systemPrompt);
  assert.equal(weeklyDay1.systemPrompt, research.systemPrompt);
  assert.match(weeklyDay1.userContent, /【本轮专项作业手册】/);
  assert.match(research.userContent, /【客户调研任务约束】/);
  assert.ok(research.userContent.indexOf('【客户调研任务约束】') > research.userContent.indexOf('</界面上下文>'));
  assert.ok(research.userContent.trimEnd().endsWith('调研一下这家公司'));
});

test('nativeRuntime：selectCacheFriendlyHistory 按块锚定起点，避免超 24 条后每轮前移击穿缓存', () => {
  const makeHistory = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `m-${i}`,
    }));

  const h24 = selectCacheFriendlyHistory(makeHistory(24));
  assert.equal(h24.length, 24);
  assert.equal(h24[0].content, 'm-0');

  // 25~32 条连续 8 轮起点均稳定锚定在 m-8，前缀完全不变
  const h25 = selectCacheFriendlyHistory(makeHistory(25));
  const h28 = selectCacheFriendlyHistory(makeHistory(28));
  const h32 = selectCacheFriendlyHistory(makeHistory(32));
  assert.equal(h25[0].content, 'm-8');
  assert.equal(h28[0].content, 'm-8');
  assert.equal(h32[0].content, 'm-8');
  assert.equal(h32.length, 24);
  assert.equal(h25[0].role, 'user');

  // 第 33 条整块推进到 m-16
  const h33 = selectCacheFriendlyHistory(makeHistory(33));
  assert.equal(h33[0].content, 'm-16');
  assert.equal(h33[0].role, 'user');
});

test('webTools (DeepSeek)：端点规范化、Search API 复用官方 Key 与 Fetch API 优先/回退', async () => {
  assert.equal(resolveDeepSeekToolsEndpoint('', 'search'), 'https://api.deepseek.com/v1/tools/search');
  assert.equal(resolveDeepSeekToolsEndpoint('https://api.deepseek.com', 'fetch'), 'https://api.deepseek.com/v1/tools/fetch');
  assert.equal(resolveDeepSeekToolsEndpoint('https://proxy.example.com/v1/tools/', 'search'), 'https://proxy.example.com/v1/tools/search');
  assert.equal(resolveDeepSeekToolsEndpoint('https://proxy.example.com/v1/tools/search', 'fetch'), 'https://proxy.example.com/v1/tools/fetch');
  assert.equal(resolveDeepSeekMessagesEndpoint(''), 'https://api.deepseek.com/anthropic/v1/messages');
  assert.equal(resolveDeepSeekMessagesEndpoint('https://api.deepseek.com'), 'https://api.deepseek.com/anthropic/v1/messages');
  assert.equal(resolveDeepSeekMessagesEndpoint('https://proxy.example.com/anthropic'), 'https://proxy.example.com/anthropic/v1/messages');

  const calls: Array<{ url: string; auth: string | null; body: any }> = [];
  const searchOutcome = await executeWebSearch('Engram 知识库', {
    config: {
      enabled: true,
      provider: 'deepseek',
      apiKey: '',
      baseUrl: '',
      fallbackDuckDuckGo: false,
      maxResults: 6,
    },
    officialApiKey: 'sk-ds-official-reuse',
    fetchImpl: async (url, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(url),
        auth: headers.get('authorization'),
        body: JSON.parse(String(init?.body || '{}')),
      });
      return new Response(JSON.stringify({
        results: [
          { url: 'https://example.com/a', title: '结果 A', snippet: '原始摘要', summary: '提炼摘要 A', date: '2026-12-20' },
          { url: 'https://example.com/b', title: '结果 B', snippet: '仅摘要 B', date: null },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  assert.equal(searchOutcome.provider, 'deepseek');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.deepseek.com/v1/tools/search');
  assert.equal(calls[0].auth, 'Bearer sk-ds-official-reuse');
  assert.deepEqual(calls[0].body, { query: 'Engram 知识库', count: 6, need_content: false });
  assert.equal(searchOutcome.hits.length, 2);
  assert.equal(searchOutcome.hits[0].snippet, '提炼摘要 A');
  assert.equal(searchOutcome.hits[0].source, '2026-12-20');
  assert.equal(searchOutcome.hits[1].snippet, '仅摘要 B');

  // Fetch API 优先拿干净 Markdown
  const fetchedMd = await executeWebFetch('https://example.com/doc', {
    config: {
      enabled: true,
      provider: 'deepseek',
      apiKey: '',
      baseUrl: '',
      fallbackDuckDuckGo: true,
      maxResults: 6,
    },
    officialApiKey: 'sk-ds-official-reuse',
    fetchImpl: async (url) => {
      assert.equal(String(url), 'https://api.deepseek.com/v1/tools/fetch');
      return new Response(JSON.stringify({ content: '# 文档标题\n\n干净正文内容' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.equal(fetchedMd.title, '文档标题');
  assert.match(fetchedMd.content, /干净正文内容/);

  // DeepSeek Fetch API 返回 404 时平滑回退本机直连抓取
  const fetchUrls: string[] = [];
  const fetchedFallback = await executeWebFetch('https://example.com/raw', {
    config: {
      enabled: true,
      provider: 'deepseek',
      apiKey: 'sk-search-own',
      baseUrl: '',
      fallbackDuckDuckGo: true,
      maxResults: 6,
    },
    fetchImpl: async (url) => {
      fetchUrls.push(String(url));
      if (String(url).includes('/v1/tools/fetch')) {
        return new Response(JSON.stringify({ error: { message: 'not found' } }), { status: 404 });
      }
      return new Response('<html><head><title>直连标题</title></head><body><p>直连正文</p></body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    },
  });
  assert.deepEqual(fetchUrls, ['https://api.deepseek.com/v1/tools/fetch', 'https://example.com/raw']);
  assert.equal(fetchedFallback.title, '直连标题');
  assert.match(fetchedFallback.content, /直连正文/);
});

test('webTools (DeepSeek Messages)：web_search_20250305 解析、citation 摘要补齐与模型名降级', async () => {
  const parsed = parseDeepSeekMessagesSearchResponse({
    content: [
      {
        type: 'web_search_tool_result',
        content: [
          { type: 'web_search_result', url: 'https://example.com/1', title: '条目一', snippet: '' },
          { type: 'web_search_result', url: 'https://example.com/1', title: '重复项', snippet: 'dup' },
          { type: 'web_search_result', url: 'https://example.com/2', title: '条目二', snippet: '自带摘要', page_age: '2d' },
        ],
      },
      {
        type: 'text',
        text: '说明',
        citations: [{ url: 'https://example.com/1', cited_text: '来自引用的补齐摘要' }],
      },
    ],
  }, 5);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].snippet, '来自引用的补齐摘要');
  assert.equal(parsed[1].source, '2d');

  const triedModels: string[] = [];
  const out = await executeWebSearch('某科技有限公司工商注册', {
    config: {
      enabled: true,
      provider: 'deepseek-messages',
      apiKey: '',
      baseUrl: '',
      fallbackDuckDuckGo: false,
      maxResults: 5,
    },
    officialApiKey: 'sk-ds-msg-key',
    fetchImpl: async (url, init) => {
      assert.equal(String(url), 'https://api.deepseek.com/anthropic/v1/messages');
      const headers = new Headers(init?.headers);
      assert.equal(headers.get('x-api-key'), 'sk-ds-msg-key');
      assert.equal(headers.get('anthropic-version'), '2023-06-01');
      const body = JSON.parse(String(init?.body || '{}'));
      triedModels.push(body.model);
      if (triedModels.length === 1) {
        return new Response(JSON.stringify({ error: { message: 'model deepseek-v4-flash not found' } }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      assert.equal(body.tools[0].type, 'web_search_20250305');
      assert.deepEqual(body.thinking, { type: 'disabled' });
      return new Response(JSON.stringify({
        content: [
          {
            type: 'web_search_tool_result',
            content: [{ type: 'web_search_result', url: 'https://example.com/corp', title: '某科技有限公司', snippet: '统一社会信用代码...' }],
          },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  assert.deepEqual(triedModels, ['deepseek-v4-flash', 'deepseek-chat']);
  assert.equal(out.provider, 'deepseek-messages');
  assert.equal(out.hits[0].title, '某科技有限公司');
});

test('webTools (auto)：无独立搜索 Key 但存在 DeepSeek 官方 Key 时自动走 DeepSeek 搜索并支持降级', async () => {
  const urls: string[] = [];
  const out = await executeWebSearch('DeepSeek auto search', {
    config: {
      enabled: true,
      provider: 'auto',
      apiKey: '',
      baseUrl: '',
      fallbackDuckDuckGo: false,
      maxResults: 4,
    },
    officialApiKey: 'sk-ds-auto',
    fetchImpl: async (url) => {
      urls.push(String(url));
      if (String(url).includes('/v1/tools/search')) {
        return new Response(JSON.stringify({ error: { message: 'endpoint unavailable' } }), { status: 404 });
      }
      return new Response(JSON.stringify({
        content: [
          {
            type: 'web_search_tool_result',
            content: [{ type: 'web_search_result', url: 'https://example.com/auto', title: 'Auto 命中', snippet: '摘要' }],
          },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  assert.deepEqual(urls, [
    'https://api.deepseek.com/v1/tools/search',
    'https://api.deepseek.com/anthropic/v1/messages',
  ]);
  assert.equal(out.provider, 'deepseek-messages');
  assert.equal(out.hits[0].url, 'https://example.com/auto');
});

test('llmStream (OpenAI)：多工具调用带图不破坏 tool 连续性，且支持 reasoning_effort 与 400 自动降级', async () => {
  const bodies: any[] = [];
  let attempt = 0;
  const endpoint: ResolvedAgentEndpoint = {
    provider: 'openai',
    providerLabel: 'OpenAI',
    model: 'o3-mini',
    api: 'openai-completions',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-test',
    contextWindow: 128000,
    supportsImage: true,
    reasoningEffort: 'high',
    reasoningEffortValue: 'max',
  };

  const result = await streamLlmStep({
    endpoint,
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '看这两项' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'c1', name: 'pages_asset_read', arguments: '{"ref":"assets/a/1.png"}' },
          { id: 'c2', name: 'pages_read', arguments: '{"ref":"Wiki/测试.md"}' },
        ],
      },
      {
        role: 'tool',
        toolCallId: 'c1',
        toolName: 'pages_asset_read',
        content: '已加载图片',
        images: [{ mimeType: 'image/png', dataBase64: 'AAAA' }],
      },
      {
        role: 'tool',
        toolCallId: 'c2',
        toolName: 'pages_read',
        content: '正文内容',
      },
    ],
    fetchImpl: async (_url, init) => {
      attempt += 1;
      bodies.push(JSON.parse(String(init?.body || '{}')));
      if (attempt === 1) {
        return new Response(JSON.stringify({ error: { message: 'unknown field: reasoning_effort' } }), { status: 400 });
      }
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"完成"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    },
  });

  assert.equal(attempt, 2);
  assert.equal(bodies[0].reasoning_effort, 'max', 'OpenAI Chat 必须发送模型档位映射出的真实发送值');
  assert.equal('reasoning_effort' in bodies[1], false);
  // 校验 tool(c1) 与 tool(c2) 紧邻，多模态图片 user 消息在整批 tool 之后
  const roles = bodies[1].messages.map((m: any) => m.role);
  assert.deepEqual(roles, ['system', 'user', 'assistant', 'tool', 'tool', 'user']);
  assert.equal(bodies[1].messages[3].tool_call_id, 'c1');
  assert.equal(bodies[1].messages[4].tool_call_id, 'c2');
  assert.equal(result.text, '完成');
});

test('llmStream (openai-completions)：请求体不带 temperature（普通模型与 Kimi K3 一视同仁）', async () => {
  for (const model of ['custom-m', 'kimi-k3.2-flash']) {
    const bodies: any[] = [];
    const result = await streamLlmStep({
      endpoint: { ...baseEndpoint, model, baseUrl: 'https://api.moonshot.cn/v1' },
      messages: [{ role: 'user', content: 'hi' }],
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body || '{}')));
        return sseResponse([
          'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      },
    });
    assert.equal(result.text, 'ok');
    assert.equal(bodies.length, 1);
    assert.equal('temperature' in bodies[0], false, model);
  }
});

test('llmStream (Anthropic)：合并连续 user、保留思考 signature 回传、捕获 SSE error 与激活 thinking effort', async () => {
  const captured: any[] = [];
  const endpoint: ResolvedAgentEndpoint = {
    provider: 'anthropic',
    providerLabel: 'Anthropic',
    model: 'claude-sonnet-4-20250514',
    api: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'sk-ant',
    maxTokens: 16000,
    contextWindow: 200000,
    supportsImage: true,
    reasoningEffort: '超强思考',
    reasoningEffortValue: '8192',
  };

  const res = await streamLlmStep({
    endpoint,
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '原始任务' },
      { role: 'user', content: '【早期步骤工作纪要】已检索页面 A' },
      {
        role: 'assistant',
        content: '',
        reasoning: '先思考一下',
        reasoningSignature: 'sig-prev-123',
        redactedThinking: ['enc-blob'],
        toolCalls: [{ id: 'tu1', name: 'pages_read', arguments: '{"ref":"A"}' }],
      },
      { role: 'tool', toolCallId: 'tu1', toolName: 'pages_read', content: '页面 A 正文' },
    ],
    fetchImpl: async (_url, init) => {
      captured.push(JSON.parse(String(init?.body || '{}')));
      return sseResponse([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"第二步思考"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig-next-456"}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"最终结论"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":20}}\n\n',
      ]);
    },
  });

  assert.equal(captured.length, 1);
  assert.deepEqual(captured[0].thinking, { type: 'enabled', budget_tokens: 8192 }, 'Anthropic 按自定义发送值（数字）构造思考预算');
  // 连续两条 user 被合并成一条，严格交替 user -> assistant -> user
  assert.deepEqual(captured[0].messages.map((m: any) => m.role), ['user', 'assistant', 'user']);
  assert.equal(captured[0].messages[0].content.length, 2);
  // assistant 保留了 thinking(signature) 与 redacted_thinking 块
  assert.equal(captured[0].messages[1].content[0].type, 'thinking');
  assert.equal(captured[0].messages[1].content[0].signature, 'sig-prev-123');
  assert.equal(captured[0].messages[1].content[1].type, 'redacted_thinking');
  assert.equal(res.reasoning, '第二步思考');
  assert.equal(res.reasoningSignature, 'sig-next-456');
  assert.equal(res.text, '最终结论');

  // Anthropic SSE error 事件必须抛错而不是静默空输出
  await assert.rejects(
    () => streamLlmStep({
      endpoint,
      maxRetries: 0,
      messages: [{ role: 'user', content: 'hi' }],
      fetchImpl: async () => sseResponse([
        'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
      ]),
    }),
    /Overloaded/,
  );
});

test('llmStream (Responses)：支持多工具插图顺延、reasoning.effort、function_call_arguments.done 与 response.failed 抛错', async () => {
  const bodies: any[] = [];
  const endpoint: ResolvedAgentEndpoint = {
    provider: 'openai',
    providerLabel: 'OpenAI',
    model: 'gpt-5',
    api: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-test',
    contextWindow: 200000,
    supportsImage: true,
    reasoningEffort: '低',
    reasoningEffortValue: 'xhigh',
  };

  const ok = await streamLlmStep({
    endpoint,
    messages: [
      { role: 'user', content: '查图并读文' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'fc1', name: 'pages_asset_read', arguments: '{}' },
          { id: 'fc2', name: 'pages_read', arguments: '{}' },
        ],
      },
      {
        role: 'tool',
        toolCallId: 'fc1',
        toolName: 'pages_asset_read',
        content: '图',
        images: [{ mimeType: 'image/png', dataBase64: 'BBBB' }],
      },
      { role: 'tool', toolCallId: 'fc2', toolName: 'pages_read', content: '文' },
    ],
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body || '{}')));
      return sseResponse([
        'data: {"type":"response.output_item.added","item":{"type":"function_call","id":"item_1","call_id":"call_done","name":"pages_list"}}\n\n',
        'data: {"type":"response.function_call_arguments.done","item_id":"item_1","arguments":"{\\"outdated\\":true}"}\n\n',
        'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":100,"output_tokens":20}}}\n\n',
      ]);
    },
  });

  assert.deepEqual(bodies[0].reasoning, { effort: 'xhigh' }, 'OpenAI Responses 必须发送模型档位映射出的真实发送值');
  const types = bodies[0].input.map((item: any) => item.type || item.role);
  assert.deepEqual(types, ['user', 'function_call', 'function_call', 'function_call_output', 'function_call_output', 'user']);
  assert.equal(ok.toolCalls.length, 1);
  assert.equal(ok.toolCalls[0].arguments, '{"outdated":true}');

  await assert.rejects(
    () => streamLlmStep({
      endpoint,
      maxRetries: 0,
      messages: [{ role: 'user', content: 'hi' }],
      fetchImpl: async () => sseResponse([
        'data: {"type":"response.failed","response":{"error":{"message":"server_error_from_stream"}}}\n\n',
      ]),
    }),
    /server_error_from_stream/,
  );
});

test('llmStream：档位发送值留空时不发送 reasoning 参数，Anthropic 显式关闭思考', async () => {
  const bodies: any[] = [];
  const endpointBase: Omit<ResolvedAgentEndpoint, 'api'> = {
    provider: 'custom',
    providerLabel: 'Custom',
    model: 'custom-model',
    baseUrl: 'https://example.com/v1',
    apiKey: 'sk-test',
    contextWindow: 128000,
    supportsImage: false,
    reasoningEffort: '关闭',
    reasoningEffortValue: '',
  };
  const chat = await streamLlmStep({
    endpoint: { ...endpointBase, api: 'openai-completions' },
    messages: [{ role: 'user', content: 'hi' }],
    maxRetries: 0,
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body || '{}')));
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    },
  });
  assert.equal(chat.text, 'ok');
  assert.equal('reasoning_effort' in bodies[0], false, '发送值为空时 OpenAI Chat 不发送 reasoning_effort');

  await streamLlmStep({
    endpoint: { ...endpointBase, api: 'openai-responses' },
    messages: [{ role: 'user', content: 'hi' }],
    maxRetries: 0,
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body || '{}')));
      return sseResponse([
        'data: {"type":"response.output_text.delta","delta":"ok"}\n\n',
        'data: {"type":"response.completed","response":{"status":"completed"}}\n\n',
      ]);
    },
  });
  assert.equal('reasoning' in bodies[1], false, '发送值为空时 OpenAI Responses 不发送 reasoning');

  await streamLlmStep({
    endpoint: { ...endpointBase, api: 'anthropic-messages' },
    messages: [{ role: 'user', content: 'hi' }],
    maxRetries: 0,
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body || '{}')));
      return sseResponse([
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
      ]);
    },
  });
  assert.deepEqual(bodies[2].thinking, { type: 'disabled' }, '发送值为空时 Anthropic 显式关闭思考');
});

test('webTools SSRF 与 OOM 加固：拦截 IPv4-mapped IPv6/DNS 解析私网/302 跳内网，且流式按上限断流', async () => {
  // 1. IPv4-mapped IPv6、未指定地址与 .localhost 全部拦截
  assert.equal(isBlockedFetchHost('::'), true);
  assert.equal(isBlockedFetchHost('::1'), true);
  assert.equal(isBlockedFetchHost('::ffff:127.0.0.1'), true);
  assert.equal(isBlockedFetchHost('[::ffff:7f00:1]'), true);
  assert.equal(isBlockedFetchHost('::ffff:169.254.169.254'), true);
  assert.equal(isBlockedFetchHost('::ffff:10.0.0.5'), true);
  assert.equal(isBlockedFetchHost('sub.localhost'), true);
  assert.equal(isBlockedFetchHost('localhost.'), true);
  assert.equal(isBlockedFetchHost('93.184.216.34'), false);
  assert.equal(isBlockedFetchHost('2606:2800:220:1:248:1893:25c8:1946'), false);

  // 2. DNS 解析到内网地址在发请求前直接拦截（零请求发出）
  let dnsFetchCount = 0;
  await assert.rejects(
    () => executeWebFetch('https://rebind.example.com/secret', {
      config: { enabled: true, provider: 'duckduckgo', apiKey: '', baseUrl: '', fallbackDuckDuckGo: true, maxResults: 5 },
      lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
      fetchImpl: async () => {
        dnsFetchCount += 1;
        return new Response('should not happen');
      },
    }),
    /内网或本机地址/,
  );
  assert.equal(dnsFetchCount, 0);

  // 3. 302 重定向指向内网地址时，在发出第二跳前即拦截（内网目标零命中）
  const hitUrls: string[] = [];
  await assert.rejects(
    () => executeWebFetch('https://public.example.com/jump', {
      config: { enabled: true, provider: 'duckduckgo', apiKey: '', baseUrl: '', fallbackDuckDuckGo: true, maxResults: 5 },
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async (url) => {
        hitUrls.push(String(url));
        return new Response('', { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } });
      },
    }),
    /禁止抓取内网或本机地址/,
  );
  assert.deepEqual(hitUrls, ['https://public.example.com/jump']);

  // 4. 大流式响应在达到 FETCH_MAX_BYTES 后立即 cancel 断流，不读完整个响应
  let chunksPushed = 0;
  let cancelled = false;
  const bigStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      chunksPushed += 1;
      if (chunksPushed > 100) {
        controller.close();
        return;
      }
      controller.enqueue(new Uint8Array(256 * 1024).fill(65)); // 256KB 'A' per chunk -> 25MB total if unchecked
    },
    cancel() {
      cancelled = true;
    },
  });
  const bigOutcome = await executeWebFetch('https://public.example.com/huge.txt', {
    maxChars: 2000,
    config: { enabled: true, provider: 'duckduckgo', apiKey: '', baseUrl: '', fallbackDuckDuckGo: true, maxResults: 5 },
    fetchImpl: async () => new Response(bigStream, { status: 200, headers: { 'content-type': 'text/plain' } }),
  });
  assert.equal(cancelled, true, '超出 FETCH_MAX_BYTES 必须立刻 cancel 流，防止大响应 OOM');
  assert.ok(chunksPushed <= 8, `应在前几个分块就断流，实际拉取了 ${chunksPushed} 块`);
  assert.equal(bigOutcome.truncated, true);
});

test('llmStream 容错重试：429 / 503 退避重试成功；已输出正文后中途断流绝不盲目重发；400 上下文溢出准确归类', async () => {
  const endpoint: ResolvedAgentEndpoint = {
    provider: 'openai',
    providerLabel: 'OpenAI',
    model: 'gpt-4.1',
    api: 'openai-completions',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-retry',
    contextWindow: 128000,
    supportsImage: true,
  };

  // 1. 连续 429 与 503 后第 3 次成功，且触发 onRetry 回调
  let attempts = 0;
  const retries: string[] = [];
  const recovered = await streamLlmStep({
    endpoint,
    messages: [{ role: 'user', content: '重试测试' }],
    retryBaseDelayMs: 2,
    maxRetries: 3,
    onRetry: (info) => retries.push(`${info.code}#${info.attempt}`),
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response(JSON.stringify({ error: { message: 'Too Many Requests' } }), { status: 429 });
      }
      if (attempts === 2) {
        return new Response(JSON.stringify({ error: { message: 'Service Unavailable' } }), { status: 503 });
      }
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"恢复成功"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    },
  });
  assert.equal(attempts, 3);
  assert.deepEqual(retries, ['rate_limit#1', 'server_error#2']);
  assert.equal(recovered.text, '恢复成功');

  // 2. 流空闲超时（idleTimeoutMs）触发 idle_timeout 并自动重试恢复
  let idleAttempt = 0;
  const idleRecovered = await streamLlmStep({
    endpoint,
    messages: [{ role: 'user', content: '空闲超时恢复' }],
    idleTimeoutMs: 40,
    retryBaseDelayMs: 2,
    maxRetries: 2,
    fetchImpl: async () => {
      idleAttempt += 1;
      if (idleAttempt === 1) {
        const stalled = new ReadableStream<Uint8Array>({
          start() {
            /* 永不推送数据，触发空闲超时 */
          },
        });
        return new Response(stalled, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"超时重试成功"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    },
  });
  assert.equal(idleAttempt, 2);
  assert.equal(idleRecovered.text, '超时重试成功');

  // 3. 已吐出正文片段后流中途断流，绝不重复发请求导致正文翻倍
  let partialAttempt = 0;
  const deltas: string[] = [];
  await assert.rejects(
    () => streamLlmStep({
      endpoint,
      messages: [{ role: 'user', content: '中途断流' }],
      retryBaseDelayMs: 2,
      maxRetries: 3,
      onTextDelta: (d) => deltas.push(d),
      fetchImpl: async () => {
        partialAttempt += 1;
        const encoder = new TextEncoder();
        let step = 0;
        const broken = new ReadableStream<Uint8Array>({
          pull(controller) {
            step += 1;
            if (step === 1) {
              controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"半截"}}]}\n\n'));
              return;
            }
            controller.error(new Error('socket hang up'));
          },
        });
        return new Response(broken, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      },
    }),
    (err: any) => err instanceof LlmStreamError && err.code === 'network_error' && err.partialEmitted === true,
  );
  assert.equal(partialAttempt, 1, '已输出正文后不得自动重试');
  assert.deepEqual(deltas, ['半截']);

  // 4. 400 上下文超长归类为 context_overflow（不可直接原样重试，交给上层压缩自愈）
  let overflowAttempt = 0;
  await assert.rejects(
    () => streamLlmStep({
      endpoint,
      messages: [{ role: 'user', content: '超长' }],
      retryBaseDelayMs: 2,
      maxRetries: 3,
      fetchImpl: async () => {
        overflowAttempt += 1;
        return new Response(
          JSON.stringify({ error: { message: 'This model maximum context length is 128000 tokens.' } }),
          { status: 400 },
        );
      },
    }),
    (err: any) => err instanceof LlmStreamError && err.code === 'context_overflow' && err.retryable === false,
  );
  assert.equal(overflowAttempt, 1);
});

test('contextCompaction：真实 usage 校准、少条数超大工具输出降载、强制溢出压缩与摘要用量上报', async () => {
  const endpoint: ResolvedAgentEndpoint = {
    provider: 'deepseek-official',
    providerLabel: 'DeepSeek',
    model: 'deepseek-chat',
    api: 'openai-completions',
    baseUrl: 'https://api.deepseek.com',
    apiKey: 'sk-compact',
    contextWindow: 20_000,
    supportsImage: false,
  };

  // 少条数（仅 6 条）但含超大工具输出：旧实现 pruned.length <= 8 会直接跳过，新实现能折叠并压缩
  const hugeToolOutput = '原始资料正文段落。'.repeat(2500);
  let reportedUsage: any = null;
  const msgs = [
    { role: 'system' as const, content: '系统提示' },
    { role: 'user' as const, content: '请综合分析这几份长文档' },
    { role: 'assistant' as const, content: '', toolCalls: [{ id: 't1', name: 'files_read', arguments: '{}' }] },
    { role: 'tool' as const, toolCallId: 't1', toolName: 'files_read', content: hugeToolOutput },
    { role: 'assistant' as const, content: '', toolCalls: [{ id: 't2', name: 'files_read', arguments: '{}' }] },
    { role: 'tool' as const, toolCallId: 't2', toolName: 'files_read', content: hugeToolOutput },
  ];

  const forced = await compactMessagesIfNeeded({
    messages: msgs,
    endpoint,
    contextWindow: 20_000,
    thresholdRatio: 0.75,
    outputReserveTokens: 4000,
    calibrationFactor: 1.5,
    force: true,
    onUsage: (u) => { reportedUsage = u; },
    fetchImpl: async () => sseResponse([
      'data: {"choices":[{"delta":{"content":"已读取两份长文档关键结论"},"finish_reason":"stop"}],"usage":{"prompt_tokens":500,"completion_tokens":40,"total_tokens":540}}\n\n',
      'data: [DONE]\n\n',
    ]),
  });

  assert.equal(forced.compacted, true);
  assert.equal(forced.stage, 'summarized');
  assert.ok(reportedUsage && reportedUsage.totalTokens === 540, '二级摘要产生的用量必须通过 onUsage 上报');
  assert.ok(forced.messages.some((m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('已读取两份长文档关键结论')));
});
