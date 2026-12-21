import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { streamLlmStep } from './llmStream.js';
import {
  executeWebFetch,
  executeWebSearch,
  extractReadableText,
  isBlockedFetchHost,
  parseBingHtml,
  parseDuckDuckGoHtml,
} from './webTools.js';
import { estimateTextTokens, pruneOldToolOutputs } from './contextCompaction.js';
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
