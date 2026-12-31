import test from 'node:test';
import assert from 'node:assert/strict';
import { compactMessagesIfNeeded, estimateTextTokens } from './contextCompaction.js';
import { buildInitialMessages, resolveAgentContextWindow } from './nativeRuntime.js';
import { hydrateTranscript, sanitizeTranscriptForStorage } from './transcriptCodec.js';
import type { LlmMessage } from './llmStream.js';
import type { ResolvedAgentEndpoint } from './nativeConfig.js';

const endpoint: ResolvedAgentEndpoint = {
  provider: 'deepseek-official',
  providerLabel: 'DeepSeek',
  model: 'deepseek-flash',
  api: 'openai-completions',
  baseUrl: 'https://api.deepseek.com',
  apiKey: 'sk-unit-test',
  contextWindow: 1_000_000,
  supportsImage: false,
};

test('resolveAgentContextWindow：模型目录声明的 1M 窗口优先，settings 仅在未声明时兜底', () => {
  assert.equal(resolveAgentContextWindow(1_000_000, 128_000), 1_000_000);
  assert.equal(resolveAgentContextWindow(1_000_000, undefined), 1_000_000);
  assert.equal(resolveAgentContextWindow(undefined, 128_000), 128_000);
  assert.equal(resolveAgentContextWindow(0, 64_000), 64_000);
  assert.equal(resolveAgentContextWindow(undefined, undefined), 1_000_000);
});

test('buildInitialMessages：有完整转写时逐字原样回放（含 tool_calls / tool 结果 / 精确 userContent），不再 24 条截断', () => {
  const longTool = '长文工具结果'.repeat(3_000);
  const priorTurn: LlmMessage[] = [
    { role: 'user', content: '<界面上下文>\n当前文件：a.xlsx\n</界面上下文>\n\n第一轮问题' },
    {
      role: 'assistant',
      content: '先读文件',
      reasoning: '先想一下',
      toolCalls: [{ id: 'call-1', name: 'inbox_read', arguments: '{"path":"a.xlsx"}' }],
    },
    { role: 'tool', toolCallId: 'call-1', toolName: 'inbox_read', content: longTool },
    { role: 'assistant', content: '第一轮最终回答' },
  ];
  // 超过旧的 24 条窗口仍原样保留
  const padded: LlmMessage[] = [
    ...Array.from({ length: 26 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `历史消息-${i}`,
    })),
    ...priorTurn,
  ];
  const messages = buildInitialMessages(
    {
      key: 'session-cache',
      systemPrompt: 'SYS',
      historyTranscript: padded,
      userContent: '第二轮问题',
      onEvent: () => {},
    },
    false,
  );
  assert.equal(messages[0].role, 'system');
  const replayed = messages.slice(1, 1 + padded.length);
  assert.deepEqual(replayed, padded, '历史前缀必须与上一轮实际送入模型的消息逐字段一致');
  const last = messages[messages.length - 1];
  assert.equal(last.role, 'user');
  assert.equal(last.content, '第二轮问题');
});

test('transcriptCodec：持久化可还原文本 / 工具调用 / 小图，最终回答不保存 reasoning，大图确定性省略', () => {
  const smallBase64 = 'A'.repeat(100);
  const bigBase64 = 'B'.repeat(500_000);
  const messages: LlmMessage[] = [
    { role: 'system', content: 'SYS' },
    {
      role: 'user',
      content: [
        { type: 'text', text: '看图' },
        { type: 'image', mimeType: 'image/png', dataBase64: smallBase64 },
        { type: 'image', mimeType: 'image/png', dataBase64: bigBase64 },
      ],
    },
    { role: 'assistant', content: '', reasoning: '工具循环内思考', toolCalls: [{ id: 't1', name: 'tool', arguments: '{"a":1}' }] },
    { role: 'tool', toolCallId: 't1', toolName: 'tool', content: '工具结果', images: [{ mimeType: 'image/png', dataBase64: smallBase64 }] },
    { role: 'assistant', content: '最终回答', reasoning: '最终回答的思考不参与后续上下文' },
  ];
  const stored = sanitizeTranscriptForStorage(messages);
  assert.equal(stored.some((m) => m.role === 'system'), false, '转写不保存 system，固定前缀由运行时拼在最前');
  assert.equal(stored.length, 4);
  const restored = hydrateTranscript(JSON.parse(JSON.stringify(stored)));
  assert.deepEqual(restored, [
    {
      role: 'user',
      content: [
        { type: 'text', text: '看图' },
        { type: 'image', mimeType: 'image/png', dataBase64: smallBase64 },
        { type: 'text', text: '[图片内容已省略（体积过大）]' },
      ],
    },
    {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 't1', name: 'tool', arguments: '{"a":1}' }],
      reasoning: '工具循环内思考',
    },
    {
      role: 'tool',
      toolCallId: 't1',
      toolName: 'tool',
      content: '工具结果',
      images: [{ mimeType: 'image/png', dataBase64: smallBase64 }],
    },
    { role: 'assistant', content: '最终回答' },
  ]);
});

test('contextCompaction：1M 模型窗口下 150k 估算 token 严格 append-only 不触发压缩', async () => {
  const longTool = '这是一段很长的知识库原文。'.repeat(15_000);
  const messages: LlmMessage[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: '整理这份大表' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'inbox_read', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'c1', toolName: 'inbox_read', content: longTool },
    { role: 'assistant', content: '继续' },
  ];
  const estimated = estimateTextTokens(longTool);
  assert.ok(estimated > 100_000, `测试样本应超过旧 96k 压缩线，实际 ${estimated}`);
  const result = await compactMessagesIfNeeded({
    messages,
    endpoint,
    contextWindow: resolveAgentContextWindow(1_000_000, 128_000),
    thresholdRatio: 0.75,
    reserveTokens: 8_000,
  });
  assert.equal(result.compacted, false);
  assert.equal(result.messages, messages, '未接近真实窗口前不得改写任何历史消息');
});

test('contextCompaction：触发压缩后回落到预算的 55%，尾部只保留当前工具批次', async () => {
  const huge = '大表格工具结果内容。'.repeat(2_500);
  const filler: LlmMessage[] = [];
  for (let i = 0; i < 6; i += 1) {
    filler.push({ role: 'user', content: `第 ${i} 轮问题` });
    filler.push({ role: 'assistant', content: '', toolCalls: [{ id: `c${i}`, name: 'inbox_read', arguments: '{}' }] });
    filler.push({ role: 'tool', toolCallId: `c${i}`, toolName: 'inbox_read', content: huge });
  }
  const messages: LlmMessage[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: '整理资料' },
    ...filler,
  ];
  const summarized = await compactMessagesIfNeeded({
    messages,
    endpoint: { ...endpoint, contextWindow: 128_000 },
    contextWindow: 128_000,
    thresholdRatio: 0.75,
    reserveTokens: 8_000,
    fetchImpl: async () =>
      new Response(
        'data: {"choices":[{"delta":{"content":"已压缩的工作纪要。"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
      ),
  });
  assert.equal(summarized.compacted, true);
  assert.equal(summarized.stage, 'summarized');
  assert.ok(
    summarized.messages.some((m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('早期步骤工作纪要')),
  );
  // 尾部只保留最后一个工具批次（assistant toolCalls + tool 结果），不是固定留最近 6 条
  assert.equal(summarized.messages.length, 2 + 1 + 2);
  const lastTwo = summarized.messages.slice(-2);
  assert.equal(lastTwo[0].role, 'assistant');
  assert.equal(lastTwo[1].role, 'tool');
});

test('跨轮转写回放模拟：长会话续聊走同一前缀，Prompt Cache 命中率 ≥ 99%', () => {
  const SYSTEM = '你是 Engram 的内置 Agent。';
  const TOOLS_RESERVE = 8_000;
  const blockTokens = (prefixChars: string): number => Math.floor(estimateTextTokens(prefixChars) / 128) * 128;

  const storedLine = '历史知识库对话内容与结论记录。'.repeat(30);
  const seed: LlmMessage[] = [];
  for (let i = 0; i < 300; i += 1) {
    seed.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `${storedLine}#${i}` });
  }
  let transcript: LlmMessage[] = hydrateTranscript(sanitizeTranscriptForStorage(seed));
  let previousRequest: string | null = JSON.stringify([{ role: 'system', content: SYSTEM }, ...transcript]);
  let totalPromptTokens = 0;
  let totalCachedTokens = 0;

  const callModel = (messages: LlmMessage[]): void => {
    const serialized = JSON.stringify(messages);
    const promptTokens = estimateTextTokens(serialized) + TOOLS_RESERVE;
    let cached = 0;
    if (previousRequest) {
      let common = 0;
      const limit = Math.min(previousRequest.length, serialized.length);
      while (common < limit && previousRequest.charCodeAt(common) === serialized.charCodeAt(common)) common += 1;
      cached = Math.min(promptTokens, TOOLS_RESERVE + blockTokens(serialized.slice(0, common)));
    }
    totalPromptTokens += promptTokens;
    totalCachedTokens += cached;
    previousRequest = serialized;
  };

  for (let turn = 2; turn <= 4; turn += 1) {
    const messages = buildInitialMessages(
      {
        key: 'long-session',
        systemPrompt: SYSTEM,
        historyTranscript: transcript,
        userContent: `第 ${turn} 轮追问`,
        onEvent: () => {},
      },
      false,
    );
    callModel(messages);
    messages.push({
      role: 'assistant',
      content: '',
      reasoning: `第 ${turn} 轮先调用工具`,
      toolCalls: [{ id: `call-${turn}`, name: 'knowledge_search', arguments: '{"query":"季度业绩"}' }],
    });
    messages.push({ role: 'tool', toolCallId: `call-${turn}`, toolName: 'knowledge_search', content: '命中两条知识库记录。' });
    callModel(messages);
    messages.push({ role: 'assistant', content: `第 ${turn} 轮最终回答。` });
    transcript = hydrateTranscript(sanitizeTranscriptForStorage(messages.slice(1)));
  }

  const hitRate = (totalCachedTokens / totalPromptTokens) * 100;
  assert.ok(hitRate >= 99, `续聊轮命中率应 ≥ 99%，实际 ${hitRate.toFixed(2)}%`);
});

test('transcriptCodec：保留并还原带工具调用步骤的 Anthropic thinking signature 与 redactedThinking', () => {
  const raw: LlmMessage[] = [
    { role: 'user', content: '查页面' },
    {
      role: 'assistant',
      content: '',
      reasoning: '思考内容',
      reasoningSignature: 'sig-abc-999',
      redactedThinking: ['blob-1'],
      toolCalls: [{ id: 'c1', name: 'pages_list', arguments: '{}' }],
    },
    { role: 'tool', toolCallId: 'c1', toolName: 'pages_list', content: '[]' },
    { role: 'assistant', content: '查完了', reasoning: '终态思考不落库', reasoningSignature: 'sig-drop' },
  ];
  const stored = sanitizeTranscriptForStorage(raw);
  const restored = hydrateTranscript(JSON.parse(JSON.stringify(stored)));
  assert.equal(restored.length, 4);
  const step1 = restored[1] as Extract<LlmMessage, { role: 'assistant' }>;
  assert.equal(step1.reasoning, '思考内容');
  assert.equal(step1.reasoningSignature, 'sig-abc-999');
  assert.deepEqual(step1.redactedThinking, ['blob-1']);
  const finalStep = restored[3] as Extract<LlmMessage, { role: 'assistant' }>;
  assert.equal(finalStep.reasoning, undefined);
  assert.equal(finalStep.reasoningSignature, undefined);
});

test('transcriptCodec：工具图片有 vault path 时仅存路径不落 base64，超大无路径图省略时附加明确标注', () => {
  const bigBase64 = 'A'.repeat(450_000);
  const raw: LlmMessage[] = [
    { role: 'user', content: '看图' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'files_read', arguments: '{}' }] },
    {
      role: 'tool',
      toolCallId: 'c1',
      toolName: 'files_read',
      content: '已加载图片',
      images: [
        { mimeType: 'image/png', dataBase64: bigBase64, path: '原始资料/文档/示例.png' },
        { mimeType: 'image/png', dataBase64: bigBase64 },
      ],
    },
  ];
  const stored = sanitizeTranscriptForStorage(raw);
  const toolStored = stored[2] as Extract<LlmMessage, { role: 'tool' }>;
  assert.equal(toolStored.images?.length, 1);
  assert.equal(toolStored.images?.[0].path, '原始资料/文档/示例.png');
  assert.equal(toolStored.images?.[0].dataBase64, '', '带 vault path 的工具图片不落 base64');
  assert.match(toolStored.content, /跨轮回放已省略/, '被省略的无路径大图必须留明确文本标注');
});
