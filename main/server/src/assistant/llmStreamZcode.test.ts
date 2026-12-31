import test from 'node:test';
import assert from 'node:assert/strict';
import { streamLlmStep, type LlmMessage } from './llmStream.js';
import type { ResolvedAgentEndpoint } from './nativeConfig.js';

function sseResponse(frames: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  });
}

function endpoint(overrides: Partial<ResolvedAgentEndpoint>): ResolvedAgentEndpoint {
  return {
    provider: 'custom',
    providerLabel: 'Custom',
    model: 'test-model',
    api: 'openai-completions',
    baseUrl: 'https://api.example.test/v1',
    apiKey: 'sk-test',
    contextWindow: 200000,
    supportsImage: true,
    ...overrides,
  };
}

test('llmStream openai-completions：ZCode option map 取代旧 reasoning_effort 并改写 max_tokens', async () => {
  const captured: Record<string, unknown>[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    captured.push(await new Request(input, init).clone().json() as Record<string, unknown>);
    return sseResponse([
      'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ]);
  };
  const result = await streamLlmStep({
    endpoint: endpoint({
      model: 'glm-test',
      reasoningEffort: 'max',
      reasoningEffortValue: 'legacy-value',
      reasoningLevelMap: 'reasoningLevel == "disabled" ? { "thinking": { "type": "disabled" } } : { "thinking": { "type": "enabled" }, "reasoning_effort": reasoningLevel }',
      maxOutputTokensMap: '{"max_tokens": maxOutputTokens}',
    }),
    messages: [{ role: 'user', content: 'hi' }],
    maxTokens: 4096,
    fetchImpl,
  });
  assert.equal(result.text, 'ok');
  assert.equal(captured.length, 1);
  assert.equal(captured[0]!.max_tokens, 4096);
  assert.deepEqual(captured[0]!.thinking, { type: 'enabled' });
  assert.equal(captured[0]!.reasoning_effort, 'max', 'map 使用档位名生成请求字段，不使用旧发送值');
  assert.equal(JSON.stringify(captured[0]).includes('legacy-value'), false);
});

test('llmStream anthropic-messages：option map 生成 thinking/output_config 并覆盖 max_tokens', async () => {
  const captured: Record<string, unknown>[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    captured.push(await new Request(input, init).clone().json() as Record<string, unknown>);
    return new Response(JSON.stringify({
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const result = await streamLlmStep({
    endpoint: endpoint({
      api: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com',
      model: 'claude-test',
      reasoningEffort: 'max',
      reasoningLevelMap: 'reasoningLevel == "disabled" ? { "thinking": { "type": "disabled" } } : { "thinking": { "type": "adaptive" }, "output_config": { "effort": reasoningLevel == "enabled" ? "high" : reasoningLevel } }',
      maxOutputTokensMap: '{"max_tokens": maxOutputTokens}',
    }),
    messages: [{ role: 'user', content: 'hi' }],
    maxTokens: 4096,
    fetchImpl,
  });
  assert.equal(result.text, 'ok');
  assert.equal(captured[0]!.max_tokens, 4096);
  assert.deepEqual(captured[0]!.thinking, { type: 'adaptive' });
  assert.deepEqual(captured[0]!.output_config, { effort: 'max' });
  assert.equal(JSON.stringify(captured[0]).includes('budget_tokens'), false);
});

test('llmStream google-generative-ai：请求体/option map/流式正文工具调用与 thoughtSignature 回放', async () => {
  const requests: Array<{ url: string; headers: Headers; body: any }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    requests.push({ url: req.url, headers: req.headers, body: await req.clone().json() });
    if (requests.length === 1) {
      return sseResponse([
        'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"hi","thoughtSignature":"SIG_TEXT"},{"functionCall":{"id":"call_1","name":"Read","args":{"path":"a.txt"}},"thoughtSignature":"SIG_CALL"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":5,"totalTokenCount":15}}\n\n',
      ]);
    }
    return sseResponse([
      'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"done","thoughtSignature":"SIG_DONE"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":20,"candidatesTokenCount":2,"totalTokenCount":22}}\n\n',
    ]);
  };
  const ep = endpoint({
    api: 'google-generative-ai',
    baseUrl: 'https://g.example.test/v1beta',
    model: 'gemini-test',
    reasoningEffort: 'high',
    reasoningLevelMap: '{"generationConfig":{"thinkingConfig":{"thinkingLevel": reasoningLevel}}}',
    maxOutputTokensMap: '{"generationConfig":{"maxOutputTokens": maxOutputTokens}}',
  });
  const first = await streamLlmStep({
    endpoint: ep,
    messages: [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'read it' },
    ],
    tools: [{ name: 'Read', description: 'read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
    maxTokens: 2048,
    fetchImpl,
  });

  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.url, 'https://g.example.test/v1beta/models/gemini-test:streamGenerateContent?alt=sse');
  assert.equal(requests[0]!.headers.get('x-goog-api-key'), 'sk-test');
  assert.deepEqual(requests[0]!.body.systemInstruction, { parts: [{ text: 'system prompt' }] });
  assert.deepEqual(requests[0]!.body.generationConfig, {
    maxOutputTokens: 2048,
    thinkingConfig: { thinkingLevel: 'high' },
  });
  assert.equal(requests[0]!.body.tools[0].functionDeclarations[0].name, 'Read');
  assert.equal(first.text, 'hi');
  assert.equal(first.googleThoughtSignature, 'SIG_TEXT');
  assert.equal(first.toolCalls.length, 1);
  assert.deepEqual(first.toolCalls[0], {
    id: 'call_1',
    name: 'Read',
    arguments: '{"path":"a.txt"}',
    thoughtSignature: 'SIG_CALL',
  });
  assert.equal(first.finishReason, 'tool_calls');
  assert.equal(first.usage?.totalTokens, 15);

  const history: LlmMessage[] = [
    { role: 'user', content: 'read it' },
    {
      role: 'assistant',
      content: first.text,
      googleThoughtSignature: first.googleThoughtSignature,
      toolCalls: first.toolCalls,
    },
    { role: 'tool', toolCallId: 'call_1', toolName: 'Read', content: 'file content' },
  ];
  const second = await streamLlmStep({
    endpoint: ep,
    messages: history,
    maxTokens: 2048,
    fetchImpl,
  });
  assert.equal(second.text, 'done');
  assert.equal(second.googleThoughtSignature, 'SIG_DONE');
  const secondParts = requests[1]!.body.contents;
  const modelTurn = secondParts.find((item: any) => item.role === 'model');
  assert.deepEqual(modelTurn.parts, [
    { text: 'hi', thoughtSignature: 'SIG_TEXT' },
    { functionCall: { id: 'call_1', name: 'Read', args: { path: 'a.txt' } }, thoughtSignature: 'SIG_CALL' },
  ]);
  const responseTurn = secondParts.find((item: any) => item.role === 'user' && item.parts[0]?.functionResponse);
  assert.deepEqual(responseTurn.parts[0].functionResponse, {
    id: 'call_1',
    name: 'Read',
    response: { name: 'Read', content: 'file content' },
  });
});

test('llmStream google-interactions：无状态请求、option map 与 thought/function_call 签名回放', async () => {
  const requests: Array<{ url: string; headers: Headers; body: any }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    requests.push({ url: req.url, headers: req.headers, body: await req.clone().json() });
    if (requests.length === 1) {
      return sseResponse([
        'data: {"event_type":"interaction.created","interaction":{"model":"gemini-test","status":"in_progress"}}\n\n',
        'data: {"event_type":"step.start","index":0,"step":{"type":"thought","signature":"SIG_THOUGHT"}}\n\n',
        'data: {"event_type":"step.delta","index":0,"delta":{"type":"thought_summary","content":{"type":"text","text":"thinking..."}}}\n\n',
        'data: {"event_type":"step.stop","index":0}\n\n',
        'data: {"event_type":"step.start","index":1,"step":{"type":"function_call","id":"call_1","name":"Read","signature":"SIG_CALL"}}\n\n',
        'data: {"event_type":"step.delta","index":1,"delta":{"type":"arguments_delta","arguments":"{\\"path\\":\\"a.txt\\"}"}}\n\n',
        'data: {"event_type":"step.stop","index":1}\n\n',
        'data: {"event_type":"interaction.requires_action","status":"requires_action"}\n\n',
        'data: {"event_type":"interaction.completed","interaction":{"status":"requires_action","usage":{"total_input_tokens":20,"total_output_tokens":4,"total_tokens":24}}}\n\n',
      ]);
    }
    return sseResponse([
      'data: {"event_type":"interaction.created","interaction":{"model":"gemini-test","status":"in_progress"}}\n\n',
      'data: {"event_type":"step.start","index":0,"step":{"type":"model_output"}}\n\n',
      'data: {"event_type":"step.delta","index":0,"delta":{"type":"text","text":"upstream-ok"}}\n\n',
      'data: {"event_type":"step.stop","index":0}\n\n',
      'data: {"event_type":"interaction.completed","interaction":{"status":"completed","usage":{"total_input_tokens":30,"total_output_tokens":2,"total_tokens":32}}}\n\n',
    ]);
  };
  const ep = endpoint({
    api: 'google-interactions',
    baseUrl: 'https://g.example.test/v1beta',
    model: 'gemini-test',
    reasoningEffort: 'high',
    reasoningLevelMap: '{"generation_config":{"thinking_level": reasoningLevel,"thinking_summaries":"auto"}}',
    maxOutputTokensMap: '{"generation_config":{"max_output_tokens": maxOutputTokens}}',
  });
  const first = await streamLlmStep({
    endpoint: ep,
    messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'read it' }],
    tools: [{ name: 'Read', description: 'read', parameters: { type: 'object', properties: {} } }],
    maxTokens: 2048,
    fetchImpl,
  });
  assert.equal(requests[0]!.url, 'https://g.example.test/v1beta/interactions');
  assert.equal(requests[0]!.headers.get('Api-Revision'), '2026-05-20');
  assert.equal(requests[0]!.headers.get('x-goog-api-key'), 'sk-test');
  assert.equal(requests[0]!.body.store, false);
  assert.equal(requests[0]!.body.stream, true);
  assert.equal(requests[0]!.body.system_instruction, 'sys');
  assert.deepEqual(requests[0]!.body.generation_config, {
    max_output_tokens: 2048,
    thinking_level: 'high',
    thinking_summaries: 'auto',
  });
  assert.deepEqual(requests[0]!.body.input[0], { type: 'user_input', content: [{ type: 'text', text: 'read it' }] });
  assert.equal(requests[0]!.body.tools[0].type, 'function');
  assert.equal(first.reasoning, 'thinking...');
  assert.equal(first.googleReasoningSignature, 'SIG_THOUGHT');
  assert.equal(first.toolCalls.length, 1);
  assert.deepEqual(first.toolCalls[0], {
    id: 'call_1',
    name: 'Read',
    arguments: '{"path":"a.txt"}',
    thoughtSignature: 'SIG_CALL',
  });
  assert.equal(first.finishReason, 'tool_calls');
  assert.equal(first.usage?.totalTokens, 24);

  const second = await streamLlmStep({
    endpoint: ep,
    messages: [
      { role: 'user', content: 'read it' },
      {
        role: 'assistant',
        content: '',
        reasoning: first.reasoning,
        googleReasoningSignature: first.googleReasoningSignature,
        toolCalls: first.toolCalls,
      },
      { role: 'tool', toolCallId: 'call_1', toolName: 'Read', content: 'contents' },
    ],
    maxTokens: 2048,
    fetchImpl,
  });
  assert.equal(second.text, 'upstream-ok');
  assert.equal(second.finishReason, 'stop');
  const replayInput = requests[1]!.body.input;
  assert.deepEqual(replayInput.find((item: any) => item.type === 'thought'), {
    type: 'thought',
    signature: 'SIG_THOUGHT',
    summary: [{ type: 'text', text: 'thinking...' }],
  });
  assert.deepEqual(replayInput.find((item: any) => item.type === 'function_call'), {
    type: 'function_call',
    id: 'call_1',
    name: 'Read',
    arguments: { path: 'a.txt' },
    signature: 'SIG_CALL',
  });
  assert.deepEqual(replayInput.find((item: any) => item.type === 'function_result'), {
    type: 'function_result',
    call_id: 'call_1',
    name: 'Read',
    result: 'contents',
  });
});

test('llmStream google-generative-ai：非流式 JSON 响应容错并映射错误消息', async () => {
  const okFetch: typeof fetch = async () => new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text: 'json-ok' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  const result = await streamLlmStep({
    endpoint: endpoint({ api: 'google-generative-ai', baseUrl: 'https://g.example.test/v1beta', model: 'gemini-test' }),
    messages: [{ role: 'user', content: 'hi' }],
    fetchImpl: okFetch,
  });
  assert.equal(result.text, 'json-ok');
  assert.equal(result.finishReason, 'stop');

  const errFetch: typeof fetch = async () => new Response(JSON.stringify({
    type: 'error',
    error: { type: 'MissingSessionID', message: 'Request is missing x-opencode-session' },
  }), { status: 400, headers: { 'content-type': 'application/json' } });
  await assert.rejects(
    () => streamLlmStep({
      endpoint: endpoint({ api: 'google-generative-ai', baseUrl: 'https://g.example.test/v1beta', model: 'gemini-test' }),
      messages: [{ role: 'user', content: 'hi' }],
      fetchImpl: errFetch,
      maxRetries: 0,
    }),
    /Request is missing x-opencode-session/,
  );
});

test('llmStream openai-completions：网关拒绝 ZCode map 字段时自动降级回旧 reasoning_effort 路径', async () => {
  const captured: Record<string, unknown>[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const body = await new Request(input, init).clone().json() as Record<string, unknown>;
    captured.push(body);
    if (captured.length === 1) {
      return new Response(JSON.stringify({ error: { message: 'unknown field: thinking' } }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    }
    return sseResponse([
      'data: {"choices":[{"delta":{"content":"fallback-ok"},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ]);
  };
  const result = await streamLlmStep({
    endpoint: endpoint({
      model: 'glm-test',
      reasoningEffort: 'max',
      reasoningEffortValue: 'max',
      reasoningLevelMap: '{"thinking": {"type": "enabled"}, "reasoning_effort": reasoningLevel}',
      maxOutputTokensMap: '{"max_tokens": maxOutputTokens}',
    }),
    messages: [{ role: 'user', content: 'hi' }],
    maxTokens: 4096,
    fetchImpl,
  });
  assert.equal(result.text, 'fallback-ok');
  assert.equal(captured.length, 2);
  assert.equal('thinking' in captured[0]!, true);
  assert.equal(captured[0]!.reasoning_effort, 'max');
  assert.equal('thinking' in captured[1]!, false, '第二次请求移除 ZCode 映射字段');
  assert.equal(captured[1]!.reasoning_effort, 'max', '降级后使用旧的档位发送值');
  assert.equal(captured[1]!.max_tokens, 4096, '最大输出映射保留');
});
