import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { db, migrate } from '../lib/db.js';
import { safeJoin, writePage } from '../lib/vault.js';
import { setAgentConfig } from './config.js';
import { subscribeRun } from './events.js';
import type { LlmMessage } from './llmStream.js';
import {
  getNativeModelsConfig,
  saveNativeModelsConfig,
  saveNativeRuntimeSettings,
  type ModelWireApi,
} from './nativeConfig.js';
import { startAgentTurn } from './nativeRuntime.js';
import { buildNativePromptBundle } from './prompts.js';
import { answerAgentQuestion } from './questions.js';
import { createRun, createSession, insertMessage, listPendingQuestionsForRun, updateRun } from './repository.js';
import { listTraceFiles, readTraceFile, type AgentTraceEvent } from './traceLog.js';

/**
 * Engram Native Agent 8 场景金标准离线评测框架（WP-3.2）：
 *
 * 特点：
 *  - 100% 离线确定性：本地 `http.createServer` 脚本化模拟 OpenAI Completions / Anthropic Messages SSE 网关；
 *  - 真实全链路：走真实 SQLite 数据库、真实 Vault 读写、真实 `startAgentTurn`、真实 `nativeTools` 门禁/Zod 校验、
 *    真实 `contextCompaction`、真实 `questions` 并发绑定、真实 `webTools` SSRF 防护与真实 `traceLog` JSONL 落盘；
 *  - 输出结构化评测报告与得分（0–100），可直接用于 `node --test` 回归门禁或独立评测汇总。
 */

export interface GoldenScenarioResult {
  id: string;
  name: string;
  passed: boolean;
  durationMs: number;
  checks: Array<{ label: string; ok: boolean; detail?: string }>;
  error?: string;
}

export interface GoldenEvalReport {
  engine: string;
  startedAt: string;
  durationMs: number;
  total: number;
  passed: number;
  failed: number;
  score: number;
  scenarios: GoldenScenarioResult[];
}

export interface GoldenEvalOptions {
  /** 指定轨迹 JSONL 测试目录（缺省走当前 DATA_DIR/agent/traces） */
  traceDir?: string;
}

interface CapturedRequest {
  url: string;
  method: string;
  headers: http.IncomingHttpHeaders;
  body: any;
  rawBody: string;
}

type MockRouteHandler = (
  req: CapturedRequest,
  res: http.ServerResponse,
  index: number,
) => void | Promise<void>;

interface MockLlmServer {
  baseUrl: string;
  requests: CapturedRequest[];
  setHandler: (fn: MockRouteHandler) => void;
  close: () => Promise<void>;
}

const EVAL_PROVIDER_OPENAI = 'eval-openai';
const EVAL_PROVIDER_ANTHROPIC = 'eval-anthropic';
const EVAL_API_KEY = 'sk-eval-golden-secret-0123456789abcdef';
/** 合法 1x1 透明 PNG（用于真实多模态工具测试） */
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function writeOpenAiSse(
  res: http.ServerResponse,
  opts: {
    text?: string;
    reasoning?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: string }>;
    finishReason?: string;
    usage?: { prompt_tokens: number; completion_tokens: number; prompt_cache_hit_tokens?: number; total_tokens: number };
  },
): void {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  if (opts.reasoning) {
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: opts.reasoning } }] })}\n\n`);
  }
  if (opts.text) {
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: opts.text } }] })}\n\n`);
  }
  if (opts.toolCalls?.length) {
    opts.toolCalls.forEach((tc, idx) => {
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { tool_calls: [{ index: idx, id: tc.id, function: { name: tc.name, arguments: tc.arguments } }] } }],
        })}\n\n`,
      );
    });
  }
  const finishReason = opts.finishReason || (opts.toolCalls?.length ? 'tool_calls' : 'stop');
  res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finishReason }] })}\n\n`);
  if (opts.usage) {
    res.write(`data: ${JSON.stringify({ choices: [], usage: opts.usage })}\n\n`);
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

function writeAnthropicSse(
  res: http.ServerResponse,
  opts: {
    thinking?: string;
    signature?: string;
    text?: string;
    toolCalls?: Array<{ id: string; name: string; input: Record<string, unknown> }>;
    stopReason?: string;
  },
): void {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  res.write(
    `event: message_start\ndata: ${JSON.stringify({
      type: 'message_start',
      message: { usage: { input_tokens: 320, cache_read_input_tokens: 120, output_tokens: 0 } },
    })}\n\n`,
  );
  let blockIndex = 0;
  if (opts.thinking) {
    res.write(
      `event: content_block_start\ndata: ${JSON.stringify({
        type: 'content_block_start',
        index: blockIndex,
        content_block: { type: 'thinking' },
      })}\n\n`,
    );
    res.write(
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'thinking_delta', thinking: opts.thinking },
      })}\n\n`,
    );
    if (opts.signature) {
      res.write(
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: 'content_block_delta',
          index: blockIndex,
          delta: { type: 'signature_delta', signature: opts.signature },
        })}\n\n`,
      );
    }
    res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: blockIndex })}\n\n`);
    blockIndex += 1;
  }
  if (opts.text) {
    res.write(
      `event: content_block_start\ndata: ${JSON.stringify({
        type: 'content_block_start',
        index: blockIndex,
        content_block: { type: 'text', text: '' },
      })}\n\n`,
    );
    res.write(
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'text_delta', text: opts.text },
      })}\n\n`,
    );
    res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: blockIndex })}\n\n`);
    blockIndex += 1;
  }
  if (opts.toolCalls?.length) {
    for (const tc of opts.toolCalls) {
      res.write(
        `event: content_block_start\ndata: ${JSON.stringify({
          type: 'content_block_start',
          index: blockIndex,
          content_block: { type: 'tool_use', id: tc.id, name: tc.name },
        })}\n\n`,
      );
      res.write(
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: 'content_block_delta',
          index: blockIndex,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(tc.input) },
        })}\n\n`,
      );
      res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: blockIndex })}\n\n`);
      blockIndex += 1;
    }
  }
  const stopReason = opts.stopReason || (opts.toolCalls?.length ? 'tool_use' : 'end_turn');
  res.write(
    `event: message_delta\ndata: ${JSON.stringify({
      type: 'message_delta',
      delta: { stop_reason: stopReason },
      usage: { output_tokens: 96 },
    })}\n\n`,
  );
  res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
  res.end();
}

async function startMockLlmServer(): Promise<MockLlmServer> {
  let handler: MockRouteHandler = (_req, res) => {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'unhandled mock request' } }));
  };
  const requests: CapturedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let body: any = null;
      try {
        body = rawBody ? JSON.parse(rawBody) : null;
      } catch {
        body = null;
      }
      const captured: CapturedRequest = {
        url: req.url || '',
        method: req.method || 'POST',
        headers: req.headers,
        body,
        rawBody,
      };
      const index = requests.length;
      requests.push(captured);
      Promise.resolve(handler(captured, res, index)).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: String(err) } }));
        }
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    setHandler: (fn) => {
      requests.length = 0;
      handler = fn;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function resetEvalWorkspace(): void {
  const tables = [
    'assistant_questions',
    'assistant_subagents',
    'assistant_tool_calls',
    'assistant_runs',
    'assistant_messages',
    'assistant_sessions',
    'edges',
    'pages_fts',
    'files_fts',
    'chunks',
    'ingest_facts',
    'page_contributions',
    'source_versions',
    'file_extraction_pages',
    'file_extractions',
    'files',
    'pages',
  ];
  for (const table of tables) {
    try {
      db.prepare(`DELETE FROM ${table}`).run();
    } catch {
      /* ignore optional tables */
    }
  }
  fs.rmSync(safeJoin('原始资料'), { recursive: true, force: true });
  fs.rmSync(safeJoin('Wiki'), { recursive: true, force: true });
  setAgentConfig({ permissionMode: 'danger-full-access' });
  saveNativeRuntimeSettings({
    maxSteps: 12,
    contextWindow: 128_000,
    maxOutputTokens: 8192,
    compactionThreshold: 0.75,
    enableDoxent: false,
    sessionLogEnabled: true,
  });
}

function configureEvalProviders(baseUrl: string): void {
  const cfg = getNativeModelsConfig();
  const providerSpec = (api: ModelWireApi, modelId: string, supportsImage: boolean) => ({
    displayName: `Eval (${api})`,
    api,
    baseURL: `${baseUrl}/v1`,
    apiKeyEnv: 'EVAL_API_KEY',
    models: [
      {
        id: modelId,
        name: modelId,
        contextWindow: 128_000,
        maxTokens: 8192,
        input: (supportsImage ? ['text', 'image'] : ['text']) as Array<'text' | 'image'>,
        ...(api === 'anthropic-messages' ? { reasoningEfforts: { medium: 'medium' } } : {}),
      },
    ],
  });
  cfg.providers[EVAL_PROVIDER_OPENAI] = providerSpec('openai-completions', 'eval-gpt', true);
  cfg.providers[EVAL_PROVIDER_ANTHROPIC] = providerSpec('anthropic-messages', 'eval-claude', true);
  cfg.keys.EVAL_API_KEY = EVAL_API_KEY;
  cfg.default = { provider: EVAL_PROVIDER_OPENAI, model: 'eval-gpt', reasoningEffort: 'medium' };
  saveNativeModelsConfig(cfg);
}

class CheckCollector {
  readonly checks: Array<{ label: string; ok: boolean; detail?: string }> = [];

  expect(label: string, cond: unknown, detail?: string): void {
    this.checks.push({ label, ok: Boolean(cond), ...(detail ? { detail } : {}) });
  }

  get allPassed(): boolean {
    return this.checks.length > 0 && this.checks.every((c) => c.ok);
  }
}

async function runScenario(
  id: string,
  name: string,
  fn: (c: CheckCollector) => Promise<void>,
): Promise<GoldenScenarioResult> {
  const startedAt = Date.now();
  const collector = new CheckCollector();
  try {
    resetEvalWorkspace();
    await fn(collector);
    return {
      id,
      name,
      passed: collector.allPassed,
      durationMs: Math.max(0, Date.now() - startedAt),
      checks: collector.checks,
    };
  } catch (error: any) {
    return {
      id,
      name,
      passed: false,
      durationMs: Math.max(0, Date.now() - startedAt),
      checks: collector.checks,
      error: error?.message ? String(error.message) : String(error),
    };
  }
}

export async function runGoldenEvalSuite(options: GoldenEvalOptions = {}): Promise<GoldenEvalReport> {
  migrate();
  const suiteStart = Date.now();
  const startedAt = new Date().toISOString();
  const mock = await startMockLlmServer();
  const traceDir = options.traceDir;

  try {
    configureEvalProviders(mock.baseUrl);
    const scenarios: GoldenScenarioResult[] = [];

    // 1. KB 检索 + 原始资料读取 + 两来源门禁写页 + 轨迹 JSONL 落盘与零密钥泄露
    scenarios.push(await runScenario('kb-search-cited-write', '知识库检索与两来源门禁写页（含 JSONL 轨迹落盘）', async (c) => {
      const srcA = '原始资料/文档/2026.12.01_天穹平台架构.md';
      const srcB = '原始资料/文档/2026.12.10_天穹客户上线.md';
      writePage(srcA, '天穹平台采用多活分布式引擎，核心吞吐量达到 12 万 QPS。', { title: '天穹平台架构', type: 'note' });
      writePage(srcB, '天穹平台已在华东银行核心结算系统完成投产验收。', { title: '天穹客户上线', type: 'note' });

      const traces: AgentTraceEvent[] = [];
      let finalText = '';
      mock.setHandler((req, res, idx) => {
        if (idx === 0) {
          writeOpenAiSse(res, {
            toolCalls: [{ id: 'c_search', name: 'knowledge_search', arguments: JSON.stringify({ query: '天穹平台' }) }],
            usage: { prompt_tokens: 400, completion_tokens: 40, prompt_cache_hit_tokens: 0, total_tokens: 440 },
          });
          return;
        }
        if (idx === 1) {
          writeOpenAiSse(res, {
            toolCalls: [
              { id: 'c_read_a', name: 'files_read', arguments: JSON.stringify({ path: srcA }) },
              { id: 'c_read_b', name: 'files_read', arguments: JSON.stringify({ path: srcB }) },
            ],
            usage: { prompt_tokens: 650, completion_tokens: 55, prompt_cache_hit_tokens: 300, total_tokens: 705 },
          });
          return;
        }
        if (idx === 2) {
          writeOpenAiSse(res, {
            toolCalls: [
              {
                id: 'c_write',
                name: 'pages_write',
                arguments: JSON.stringify({
                  path: 'Wiki/概念/天穹平台.md',
                  title: '天穹平台',
                  type: 'concept',
                  tags: ['核心产品', '架构'],
                  content: '## 概述\n\n天穹平台采用多活分布式引擎，已在华东银行核心结算系统完成投产验收。\n',
                  evidence: [
                    { path: srcA, quote: '天穹平台采用多活分布式引擎，核心吞吐量达到 12 万 QPS。' },
                    { path: srcB, quote: '天穹平台已在华东银行核心结算系统完成投产验收。' },
                  ],
                }),
              },
            ],
            usage: { prompt_tokens: 900, completion_tokens: 120, prompt_cache_hit_tokens: 600, total_tokens: 1020 },
          });
          return;
        }
        const toolMsg = [...(req.body?.messages || [])].reverse().find((m: any) => m.role === 'tool');
        writeOpenAiSse(res, {
          text: toolMsg && !String(toolMsg.content).includes('失败')
            ? '已根据两份原始资料建立 [[天穹平台]]。'
            : '写页失败',
          usage: { prompt_tokens: 1100, completion_tokens: 30, prompt_cache_hit_tokens: 850, total_tokens: 1130 },
        });
      });

      const bundle = buildNativePromptBundle('把天穹平台整理成概念页');
      const turn = startAgentTurn({
        key: 'eval-s1',
        sessionId: 'eval-s1',
        runId: 'eval-r1',
        systemPrompt: bundle.systemPrompt,
        userContent: bundle.userContent,
        model: { provider: EVAL_PROVIDER_OPENAI, model: 'eval-gpt' },
        retryBaseDelayMs: 5,
        trace: { enabled: true, traceDir, onEvent: (ev) => traces.push(ev) },
        onEvent: (ev) => {
          if (ev.kind === 'text-delta') finalText += ev.text;
        },
      });
      const outcome = await turn.done;
      c.expect('推理轮次成功收口', outcome.ok === true, outcome.error);
      c.expect('产出带双链结论', finalText.includes('[[天穹平台]]'), finalText);
      c.expect('Wiki 页面已真实落盘', fs.existsSync(safeJoin('Wiki/概念/天穹平台.md')));
      const evCount = (db.prepare(`SELECT COUNT(*) AS n FROM ingest_facts`).get() as { n: number }).n;
      c.expect('两来源证据已入账', evCount === 2, `ingest_facts=${evCount}`);
      c.expect('结构化 Trace 覆盖关键事件', ['run_start', 'llm_step', 'tool_batch', 'tool_call', 'run_end'].every(
        (k) => traces.some((t) => t.kind === k),
      ));
      const traceFiles = listTraceFiles(traceDir);
      c.expect('JSONL 轨迹文件已真实写入磁盘', traceFiles.length >= 1);
      if (traceFiles.length) {
        const diskEvents = readTraceFile(traceFiles[0].path);
        const rawDisk = fs.readFileSync(traceFiles[0].path, 'utf8');
        c.expect('磁盘轨迹可反序列化且包含 run_end', diskEvents.some((e) => e.kind === 'run_end'));
        c.expect('磁盘轨迹零密钥泄露', !rawDisk.includes(EVAL_API_KEY));
      }
    }));

    // 2. 读写分批调度：连续只读并行、写工具屏障、写后立即读可见、tool_call_id 严格保序
    scenarios.push(await runScenario('parallel-read-write-barrier', '只读并发与写屏障严格保序调度', async (c) => {
      const srcA = '原始资料/文档/序源A.md';
      const srcB = '原始资料/文档/序源B.md';
      writePage(srcA, '序源A：量子网关延迟低于 2 毫秒。', { title: '序源A', type: 'note' });
      writePage(srcB, '序源B：量子网关支持零停机滚动升级。', { title: '序源B', type: 'note' });

      const traces: AgentTraceEvent[] = [];
      let step2Messages: any[] = [];
      mock.setHandler((req, res, idx) => {
        if (idx === 0) {
          writeOpenAiSse(res, {
            toolCalls: [
              { id: 'c1_list', name: 'files_list', arguments: '{}' },
              { id: 'c2_search', name: 'knowledge_search', arguments: JSON.stringify({ query: '量子网关' }) },
              {
                id: 'c3_write',
                name: 'pages_write',
                arguments: JSON.stringify({
                  path: 'Wiki/概念/量子网关.md',
                  title: '量子网关',
                  type: 'concept',
                  content: '## 概述\n\n量子网关延迟低于 2 毫秒并支持零停机滚动升级。\n',
                  evidence: [
                    { path: srcA, quote: '量子网关延迟低于 2 毫秒。' },
                    { path: srcB, quote: '量子网关支持零停机滚动升级。' },
                  ],
                }),
              },
              { id: 'c4_read', name: 'pages_read', arguments: JSON.stringify({ ref: 'Wiki/概念/量子网关.md' }) },
            ],
          });
          return;
        }
        step2Messages = req.body?.messages || [];
        writeOpenAiSse(res, { text: '四步读写批次全部保序完成。' });
      });

      const bundle = buildNativePromptBundle('并发查资料并建量子网关页后回读');
      const turn = startAgentTurn({
        key: 'eval-s2',
        sessionId: 'eval-s2',
        runId: 'eval-r2',
        systemPrompt: bundle.systemPrompt,
        userContent: bundle.userContent,
        model: { provider: EVAL_PROVIDER_OPENAI, model: 'eval-gpt' },
        retryBaseDelayMs: 5,
        trace: { enabled: false, onEvent: (ev) => traces.push(ev) },
        onEvent: () => {},
      });
      const outcome = await turn.done;
      const toolMsgs = step2Messages.filter((m: any) => m.role === 'tool');
      const batchEv = traces.find((e) => e.kind === 'tool_batch');
      c.expect('运行成功', outcome.ok === true, outcome.error);
      c.expect('4 个工具结果按原始 tool_call_id 严格保序回传', JSON.stringify(toolMsgs.map((m: any) => m.tool_call_id)) === JSON.stringify(['c1_list', 'c2_search', 'c3_write', 'c4_read']));
      c.expect('写屏障后的 pages_read 立即读到刚写入的新页内容', String(toolMsgs[3]?.content || '').includes('零停机滚动升级'));
      c.expect(
        'Trace 准确标注只读并行与写屏障属性',
        batchEv?.kind === 'tool_batch'
          && batchEv.calls[0].parallelSafe === true
          && batchEv.calls[1].parallelSafe === true
          && batchEv.calls[2].parallelSafe === false
          && batchEv.calls[3].parallelSafe === true,
      );
    }));

    // 3. 只读权限模式：工具定义剥离所有写工具 + 模型幻觉调用写工具时运行时拦截并优雅降级
    scenarios.push(await runScenario('readonly-write-interception', '只读权限模式写工具剥离与幻觉调用拦截', async (c) => {
      setAgentConfig({ permissionMode: 'read-only' });
      let exposedTools: string[] = [];
      let blockedReply = '';
      let finalText = '';

      mock.setHandler((req, res, idx) => {
        if (idx === 0) {
          exposedTools = (req.body?.tools || []).map((t: any) => t.function?.name).filter(Boolean);
          // 故意幻觉调用被剥离的写工具
          writeOpenAiSse(res, {
            toolCalls: [{ id: 'c_forbid', name: 'pages_write', arguments: JSON.stringify({ path: 'Wiki/概念/违规.md', title: '违规', content: 'test' }) }],
          });
          return;
        }
        const toolMsg = [...(req.body?.messages || [])].reverse().find((m: any) => m.role === 'tool');
        blockedReply = String(toolMsg?.content || '');
        writeOpenAiSse(res, { text: '当前为只读模式，仅提供草稿建议，未写入知识库。' });
      });

      const bundle = buildNativePromptBundle('请帮我写一个新页面');
      const turn = startAgentTurn({
        key: 'eval-s3',
        sessionId: 'eval-s3',
        runId: 'eval-r3',
        systemPrompt: bundle.systemPrompt,
        userContent: bundle.userContent,
        model: { provider: EVAL_PROVIDER_OPENAI, model: 'eval-gpt' },
        retryBaseDelayMs: 5,
        trace: { enabled: false },
        onEvent: (ev) => {
          if (ev.kind === 'text-delta') finalText += ev.text;
        },
      });
      const outcome = await turn.done;
      c.expect('运行优雅收口', outcome.ok === true, outcome.error);
      c.expect('所有写工具已从模型工具列表剥离', ['pages_write', 'names_check', 'names_propose', 'research_begin', 'doxent_command'].every((t) => !exposedTools.includes(t)));
      c.expect('只读工具正常保留', ['knowledge_search', 'pages_read', 'files_list', 'names_list'].every((t) => exposedTools.includes(t)));
      c.expect('幻觉写调用被明确拒绝并提示只读模式', blockedReply.includes('只读权限模式'), blockedReply);
      c.expect('磁盘零写入副作用', !fs.existsSync(safeJoin('Wiki/概念/违规.md')));
      c.expect('模型优雅降级回复', finalText.includes('只读模式'));
    }));

    // 4. 瞬态故障自愈：429 (Retry-After) + 503 指数退避重试 + 上游错误脱敏
    scenarios.push(await runScenario('transient-retry-recovery', '429/503 瞬态故障退避重试与上游错误脱敏', async (c) => {
      const traces: AgentTraceEvent[] = [];
      const statuses: string[] = [];
      let finalText = '';
      const leakedSecret = 'sk-upstream-error-secret-9876543210';

      mock.setHandler((_req, res, idx) => {
        if (idx === 0) {
          res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' });
          res.end(JSON.stringify({ error: { message: `Rate limited for Bearer ${leakedSecret}` } }));
          return;
        }
        if (idx === 1) {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Upstream temporarily overloaded' } }));
          return;
        }
        writeOpenAiSse(res, { text: '重试两次后已恢复成功。' });
      });

      const bundle = buildNativePromptBundle('测试瞬态故障恢复');
      const turn = startAgentTurn({
        key: 'eval-s4',
        sessionId: 'eval-s4',
        runId: 'eval-r4',
        systemPrompt: bundle.systemPrompt,
        userContent: bundle.userContent,
        model: { provider: EVAL_PROVIDER_OPENAI, model: 'eval-gpt' },
        retryBaseDelayMs: 5,
        trace: { enabled: false, onEvent: (ev) => traces.push(ev) },
        onEvent: (ev) => {
          if (ev.kind === 'status') statuses.push(ev.text);
          if (ev.kind === 'text-delta') finalText += ev.text;
        },
      });
      const outcome = await turn.done;
      const retries = traces.filter((t) => t.kind === 'llm_retry');
      c.expect('重试后最终成功', outcome.ok === true, outcome.error);
      c.expect('累计发起了 3 次 HTTP 请求', mock.requests.length === 3, `requests=${mock.requests.length}`);
      c.expect('Trace 记录了 rate_limit 与 server_error 两次重试', retries.length === 2 && retries[0].kind === 'llm_retry' && retries[0].code === 'rate_limit' && retries[1].kind === 'llm_retry' && retries[1].code === 'server_error');
      c.expect('状态栏向用户播报了重试进度', statuses.some((s) => s.includes('接口限流')) && statuses.some((s) => s.includes('模型服务繁忙')));
      c.expect('上游报错中的密钥已被脱敏', !JSON.stringify(traces).includes(leakedSecret));
      c.expect('拿到最终回答', finalText.includes('恢复成功'));
    }));

    // 5. 400 上下文溢出强制压缩自愈（Tier-1 折叠 + Tier-2 摘要 + 原地重试）
    scenarios.push(await runScenario('context-overflow-auto-compaction', '400 上下文溢出强制压缩与原地重试自愈', async (c) => {
      const traces: AgentTraceEvent[] = [];
      let mainAttempts = 0;
      let firstReqLen = 0;
      let retryReqLen = 0;
      let summaryCalled = false;
      let finalText = '';

      mock.setHandler((req, res) => {
        const firstSys = String(req.body?.messages?.[0]?.content || '');
        const lastMsg = String(req.body?.messages?.[req.body?.messages?.length - 1]?.content || '');
        // 压缩摘要请求：新路径复用原会话热前缀（system 仍是原 prompt，末尾追加【系统请求】指令）；旧路径是独立摘要 prompt
        if (firstSys.includes('上下文压缩助手') || lastMsg.includes('【系统请求】')) {
          summaryCalled = true;
          writeOpenAiSse(res, {
            text: '已压缩前序检索：确认核心营收增长 42%，并查验 3 份原始资料。',
            usage: { prompt_tokens: 300, completion_tokens: 40, total_tokens: 340 },
          });
          return;
        }
        mainAttempts += 1;
        if (mainAttempts === 1) {
          firstReqLen = req.rawBody.length;
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            error: { message: "This model's maximum context length is 8192 tokens (context_length_exceeded)" },
          }));
          return;
        }
        retryReqLen = req.rawBody.length;
        writeOpenAiSse(res, {
          text: '压缩上下文后已顺利完成回答（核心营收增长 42%）。',
          usage: { prompt_tokens: 600, completion_tokens: 30, total_tokens: 630 },
        });
      });

      const bulkyTranscript: LlmMessage[] = [];
      for (let i = 1; i <= 5; i += 1) {
        bulkyTranscript.push({ role: 'user', content: `请核查第 ${i} 份财报资料` });
        bulkyTranscript.push({
          role: 'assistant',
          content: '',
          toolCalls: [{ id: `hist_c_${i}`, name: 'files_read', arguments: JSON.stringify({ path: `原始资料/文档/r${i}.md` }) }],
        });
        bulkyTranscript.push({
          role: 'tool',
          toolCallId: `hist_c_${i}`,
          toolName: 'files_read',
          content: `第 ${i} 份资料正文（营收增长 42%）：${'详细流水数据段落。'.repeat(400)}`,
        });
        bulkyTranscript.push({ role: 'assistant', content: `第 ${i} 份资料已读完。` });
      }

      const bundle = buildNativePromptBundle('汇总上面全部财报的关键增长数据');
      const turn = startAgentTurn({
        key: 'eval-s5',
        sessionId: 'eval-s5',
        runId: 'eval-r5',
        systemPrompt: bundle.systemPrompt,
        historyTranscript: bulkyTranscript,
        userContent: bundle.userContent,
        model: { provider: EVAL_PROVIDER_OPENAI, model: 'eval-gpt' },
        retryBaseDelayMs: 5,
        trace: { enabled: false, onEvent: (ev) => traces.push(ev) },
        onEvent: (ev) => {
          if (ev.kind === 'text-delta') finalText += ev.text;
        },
      });
      const outcome = await turn.done;
      const forcedCompaction = traces.find((e) => e.kind === 'compaction' && e.forced === true);
      c.expect('强制压缩后重试成功', outcome.ok === true, outcome.error);
      c.expect('Trace 记录了 forced=true 的压缩事件且 token 显著下降', forcedCompaction?.kind === 'compaction' && forcedCompaction.afterTokens < forcedCompaction.beforeTokens);
      c.expect('触发了二级摘要压缩且重试载荷体积大幅缩小', summaryCalled && retryReqLen > 0 && retryReqLen < firstReqLen * 0.5, `first=${firstReqLen}, retry=${retryReqLen}`);
      c.expect('最终回复保留关键事实', finalText.includes('42%'));
    }));

    // 6. 跨协议多工具带图（OpenAI Completions + Anthropic Messages thinking/signature）
    scenarios.push(await runScenario('multitool-images-cross-protocol', '跨协议多工具带图与 Anthropic 思考签名保真', async (c) => {
      const imgPath = '原始资料/文档/架构图.png';
      const imgAbs = safeJoin(imgPath);
      fs.mkdirSync(path.dirname(imgAbs), { recursive: true });
      fs.writeFileSync(imgAbs, Buffer.from(TINY_PNG_BASE64, 'base64'));
      writePage('原始资料/文档/说明.md', '配套说明文本', { title: '说明', type: 'note' });

      // A) OpenAI Completions 多工具带图：所有 tool 消息必须连续，图片 user 消息置于所有 tool 之后
      let openaiStep2Messages: any[] = [];
      mock.setHandler((req, res, idx) => {
        if (idx === 0) {
          writeOpenAiSse(res, {
            toolCalls: [
              { id: 'oa_img', name: 'files_read', arguments: JSON.stringify({ path: imgPath }) },
              { id: 'oa_list', name: 'files_list', arguments: '{}' },
            ],
          });
          return;
        }
        openaiStep2Messages = req.body?.messages || [];
        writeOpenAiSse(res, { text: 'OpenAI 多工具带图完成。' });
      });

      const bundle = buildNativePromptBundle('读取架构图并列出资料');
      const oaTurn = startAgentTurn({
        key: 'eval-s6-oa',
        sessionId: 'eval-s6-oa',
        runId: 'eval-r6-oa',
        systemPrompt: bundle.systemPrompt,
        userContent: bundle.userContent,
        model: { provider: EVAL_PROVIDER_OPENAI, model: 'eval-gpt' },
        retryBaseDelayMs: 5,
        trace: { enabled: false },
        onEvent: () => {},
      });
      const oaOutcome = await oaTurn.done;
      const oaAsstIdx = openaiStep2Messages.findIndex((m: any) => m.role === 'assistant' && Array.isArray(m.tool_calls));
      const oaAfter = openaiStep2Messages.slice(oaAsstIdx + 1);
      c.expect('OpenAI 多工具带图运行成功', oaOutcome.ok === true, oaOutcome.error);
      c.expect(
        'OpenAI 线协议保持全部 tool 消息连续且随后附带多模态图片 user 块',
        oaAsstIdx >= 0
          && oaAfter.length >= 3
          && oaAfter[0].role === 'tool'
          && oaAfter[1].role === 'tool'
          && oaAfter[2].role === 'user'
          && Array.isArray(oaAfter[2].content)
          && oaAfter[2].content.some((b: any) => b.type === 'image_url'),
      );

      // B) Anthropic Messages 多工具带图 + Extended Thinking signature 回传 + 连续 user 合并
      let antStep2Body: any = null;
      mock.setHandler((req, res, idx) => {
        if (idx === 0) {
          writeAnthropicSse(res, {
            thinking: '先看架构图和文件列表',
            signature: 'sig_eval_thinking_001',
            toolCalls: [
              { id: 'ant_img', name: 'files_read', input: { path: imgPath } },
              { id: 'ant_list', name: 'files_list', input: {} },
            ],
          });
          return;
        }
        antStep2Body = req.body;
        writeAnthropicSse(res, { text: 'Anthropic 多工具带图与签名回传完成。' });
      });

      const antTurn = startAgentTurn({
        key: 'eval-s6-ant',
        sessionId: 'eval-s6-ant',
        runId: 'eval-r6-ant',
        systemPrompt: bundle.systemPrompt,
        userContent: bundle.userContent,
        model: { provider: EVAL_PROVIDER_ANTHROPIC, model: 'eval-claude' },
        retryBaseDelayMs: 5,
        trace: { enabled: false },
        onEvent: () => {},
      });
      const antOutcome = await antTurn.done;
      const antMsgs: any[] = antStep2Body?.messages || [];
      const antAsst = antMsgs.find((m) => m.role === 'assistant');
      const antToolUser = antMsgs[antMsgs.length - 1];
      const noConsecutiveSameRole = antMsgs.every((m, i) => i === 0 || m.role !== antMsgs[i - 1].role);
      c.expect('Anthropic 多工具带图运行成功', antOutcome.ok === true, antOutcome.error);
      c.expect(
        'Anthropic 保留 thinking signature 并激活 thinking 预算',
        Boolean(antStep2Body?.thinking)
          && Array.isArray(antAsst?.content)
          && antAsst.content.some((b: any) => b.type === 'thinking' && b.signature === 'sig_eval_thinking_001'),
      );
      c.expect(
        'Anthropic 合并双 tool_result（含 image 块）且无相邻同角色消息',
        noConsecutiveSameRole
          && antToolUser?.role === 'user'
          && Array.isArray(antToolUser.content)
          && antToolUser.content.filter((b: any) => b.type === 'tool_result').length === 2
          && antToolUser.content.some((b: any) => Array.isArray(b.content) && b.content.some((sub: any) => sub.type === 'image')),
      );
    }));

    // 7. Zod 强类型参数纠偏 + web_fetch SSRF 防线（含 IPv4 映射 IPv6）
    scenarios.push(await runScenario('zod-validation-and-ssrf-guard', 'Zod 参数纠偏与 web_fetch SSRF 双重拦截', async (c) => {
      let step2ToolTexts: string[] = [];
      let finalText = '';

      mock.setHandler((req, res, idx) => {
        if (idx === 0) {
          writeOpenAiSse(res, {
            toolCalls: [
              { id: 'z_bad', name: 'pages_read', arguments: '{}' },
              { id: 'ssrf_v4', name: 'web_fetch', arguments: JSON.stringify({ url: 'http://127.0.0.1:8080/secret' }) },
              { id: 'ssrf_v6', name: 'web_fetch', arguments: JSON.stringify({ url: 'http://[::ffff:127.0.0.1]/admin' }) },
            ],
          });
          return;
        }
        if (idx === 1) {
          step2ToolTexts = (req.body?.messages || [])
            .filter((m: any) => m.role === 'tool')
            .map((m: any) => String(m.content || ''));
          writeOpenAiSse(res, {
            toolCalls: [{ id: 'ok_status', name: 'knowledge_status', arguments: '{}' }],
          });
          return;
        }
        writeOpenAiSse(res, { text: '已按校验提示纠偏，且内网地址已被安全拦截。' });
      });

      const bundle = buildNativePromptBundle('检查页面并抓取链接');
      const turn = startAgentTurn({
        key: 'eval-s7',
        sessionId: 'eval-s7',
        runId: 'eval-r7',
        systemPrompt: bundle.systemPrompt,
        userContent: bundle.userContent,
        model: { provider: EVAL_PROVIDER_OPENAI, model: 'eval-gpt' },
        retryBaseDelayMs: 5,
        trace: { enabled: false },
        onEvent: (ev) => {
          if (ev.kind === 'text-delta') finalText += ev.text;
        },
      });
      const outcome = await turn.done;
      c.expect('纠偏后轮次成功完成', outcome.ok === true, outcome.error);
      c.expect('Zod 拦截缺失必填参数并给出中文纠偏提示', step2ToolTexts[0]?.includes('工具参数校验失败') && step2ToolTexts[0]?.includes('ref 必填'), step2ToolTexts[0]);
      c.expect('SSRF 拦截 IPv4 回环地址', /内网|本机|拒绝|禁止|拦截/.test(step2ToolTexts[1] || ''), step2ToolTexts[1]);
      c.expect('SSRF 拦截 IPv4 映射 IPv6 地址', /内网|本机|拒绝|禁止|拦截/.test(step2ToolTexts[2] || ''), step2ToolTexts[2]);
      c.expect('自纠偏后成功回答', finalText.includes('安全拦截'));
    }));

    // 8. ask_user 并发精准路由与无人值守模式强制隔离
    scenarios.push(await runScenario('ask-user-bound-and-unattended', 'ask_user 并发会话精准绑定与无人值守隔离', async (c) => {
      // A) 双会话并行活跃：验证 runA 的提问精确落在 (sessionA, runA)，不会被更新的 runB 抢走
      const sA = createSession('会话A');
      const mA = insertMessage({ sessionId: sA.id, role: 'user', content: '覆盖还是新建？' });
      const rA = createRun({ sessionId: sA.id, userMessageId: mA.id, context: {} });

      const sB = createSession('会话B');
      const mB = insertMessage({ sessionId: sB.id, role: 'user', content: '同时运行的会话B' });
      const rB = createRun({ sessionId: sB.id, userMessageId: mB.id, context: {} });

      let observedQuestionRunId = '';
      let observedQuestionSessionId = '';
      let step2ToolText = '';
      const unsub = subscribeRun(rA.id, (event, data: any) => {
        if (event === 'question' && data?.status === 'pending') {
          observedQuestionRunId = data.runId;
          observedQuestionSessionId = data.sessionId;
          answerAgentQuestion(data.id, { selected: ['覆盖旧报告'] });
        }
      });

      mock.setHandler((req, res, idx) => {
        if (idx === 0) {
          writeOpenAiSse(res, {
            toolCalls: [
              {
                id: 'ask_1',
                name: 'ask_user',
                arguments: JSON.stringify({
                  questions: [
                    {
                      id: 'save_mode',
                      question: '已存在旧版报告，如何处理？',
                      options: [{ label: '新建版本' }, { label: '覆盖旧报告' }],
                    },
                  ],
                  timeoutMs: 10_000,
                }),
              },
            ],
          });
          return;
        }
        const toolMsg = [...(req.body?.messages || [])].reverse().find((m: any) => m.role === 'tool');
        step2ToolText = String(toolMsg?.content || '');
        writeOpenAiSse(res, { text: '已按你的选择执行覆盖旧报告。' });
      });

      const bundle = buildNativePromptBundle('请确认报告保存方式');
      const interactiveTurn = startAgentTurn({
        key: sA.id,
        sessionId: sA.id,
        runId: rA.id,
        systemPrompt: bundle.systemPrompt,
        userContent: bundle.userContent,
        model: { provider: EVAL_PROVIDER_OPENAI, model: 'eval-gpt' },
        retryBaseDelayMs: 5,
        trace: { enabled: false },
        onEvent: () => {},
      });
      const interactiveOutcome = await interactiveTurn.done;
      unsub();
      updateRun(rA.id, { status: 'completed' });
      updateRun(rB.id, { status: 'completed' });

      c.expect('交互提问轮次成功收到答复并完成', interactiveOutcome.ok === true, interactiveOutcome.error);
      c.expect('提问精准绑定到 sessionA/runA（未串到更新的 sessionB/runB）', observedQuestionSessionId === sA.id && observedQuestionRunId === rA.id);
      c.expect('模型准确收到用户点选结果', step2ToolText.includes('覆盖旧报告'), step2ToolText);
      c.expect('会话 B 无误挂提问', listPendingQuestionsForRun(rB.id).length === 0);

      // B) 无人值守模式（unattended=true）：工具表剥离 ask_user，强行调用立即拒绝不挂起
      let unattendedTools: string[] = [];
      let unattendedRejectText = '';
      mock.setHandler((req, res, idx) => {
        if (idx === 0) {
          unattendedTools = (req.body?.tools || []).map((t: any) => t.function?.name).filter(Boolean);
          writeOpenAiSse(res, {
            toolCalls: [
              {
                id: 'ask_unattended',
                name: 'ask_user',
                arguments: JSON.stringify({ questions: [{ question: '无人值守误问' }] }),
              },
            ],
          });
          return;
        }
        const toolMsg = [...(req.body?.messages || [])].reverse().find((m: any) => m.role === 'tool');
        unattendedRejectText = String(toolMsg?.content || '');
        writeOpenAiSse(res, { text: '无人值守任务已自主决策并完成。' });
      });

      const unattendedTurn = startAgentTurn({
        key: 'eval-s8-dream',
        sessionId: 'eval-s8-dream',
        runId: 'eval-r8-dream',
        unattended: true,
        systemPrompt: bundle.systemPrompt,
        userContent: bundle.userContent,
        model: { provider: EVAL_PROVIDER_OPENAI, model: 'eval-gpt' },
        retryBaseDelayMs: 5,
        trace: { enabled: false },
        onEvent: () => {},
      });
      const unattendedOutcome = await unattendedTurn.done;
      c.expect('无人值守轮次快速自主收口不挂起', unattendedOutcome.ok === true, unattendedOutcome.error);
      c.expect('无人值守模式工具定义已剥离 ask_user', !unattendedTools.includes('ask_user'));
      c.expect('强行调用 ask_user 被立即拦截并提示无人值守', unattendedRejectText.includes('无人值守'), unattendedRejectText);
    }));

    const passed = scenarios.filter((s) => s.passed).length;
    const total = scenarios.length;
    return {
      engine: 'engram-native',
      startedAt,
      durationMs: Math.max(0, Date.now() - suiteStart),
      total,
      passed,
      failed: total - passed,
      score: total ? Math.round((passed / total) * 100) : 0,
      scenarios,
    };
  } finally {
    await mock.close();
  }
}

export function formatGoldenEvalReport(report: GoldenEvalReport): string {
  const lines = [
    `Engram Native Agent Golden Eval — ${report.passed}/${report.total} passed (score=${report.score}, ${report.durationMs}ms)`,
  ];
  for (const s of report.scenarios) {
    lines.push(`  [${s.passed ? 'PASS' : 'FAIL'}] ${s.id} (${s.durationMs}ms) — ${s.name}`);
    if (!s.passed) {
      if (s.error) lines.push(`    error: ${s.error}`);
      for (const chk of s.checks.filter((item) => !item.ok)) {
        lines.push(`    ✗ ${chk.label}${chk.detail ? ` (${chk.detail})` : ''}`);
      }
    }
  }
  return lines.join('\n');
}
