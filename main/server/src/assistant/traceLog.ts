import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets, redactUnknown } from '../lib/redact.js';
import { agentTraceDir } from './config.js';
import { getNativeRuntimeSettings } from './nativeConfig.js';
import type { UsageStep } from './usage.js';

/**
 * 原生内置 Agent 的本地结构化 JSONL 轨迹日志（`DATA_DIR/agent/traces/YYYY-MM-DD.jsonl`）。
 *
 * 设计约束：
 *  1. 默认关闭（由 SQLite `native_agent_runtime.sessionLogEnabled` 或环境变量 `ENGRAM_AGENT_TRACE=1` 控制），
 *     关闭时零磁盘 I/O（连目录都不创建）；开启后严格只落本机，永不上传；
 *  2. 每条记录必经统一脱敏（`lib/redact.ts`）与预览截断，确保 API Key / Bearer / Cookie / 令牌 / 大图 base64 绝不落盘；
 *  3. 支持按日命名 + 单文件大小滚动（默认 20 MB）+ 过期/超量自动清理（默认保留 14 天、最多 60 份）；
 *  4. 写盘错误一律安全兜底，绝不中断主推理链路。
 */

export const DEFAULT_TRACE_MAX_FILE_BYTES = 20 * 1024 * 1024;
export const DEFAULT_TRACE_RETENTION_DAYS = 14;
export const DEFAULT_TRACE_MAX_FILES = 60;
const TRACE_PREVIEW_LIMIT = 1200;
const TRACE_FILE_RE = /^(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.jsonl$/;

export interface TraceUsageSummary {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
}

interface TraceEventBase {
  ts: string;
  traceId: string;
  sessionId?: string;
  runId?: string;
}

export type AgentTraceEvent =
  | (TraceEventBase & {
      kind: 'run_start';
      provider: string;
      model: string;
      api: string;
      permissionMode: string;
      unattended: boolean;
      contextWindow: number;
      maxOutputTokens: number;
      maxSteps: number;
      toolCount: number;
      historyMessages: number;
    })
  | (TraceEventBase & {
      kind: 'compaction';
      step: number;
      forced: boolean;
      beforeMessages: number;
      afterMessages: number;
      beforeTokens: number;
      afterTokens: number;
    })
  | (TraceEventBase & {
      kind: 'llm_retry';
      step: number;
      attempt: number;
      maxRetries: number;
      delayMs: number;
      code: string;
      reason: string;
    })
  | (TraceEventBase & {
      kind: 'llm_step';
      step: number;
      durationMs: number;
      finishReason: string;
      estimatedPromptTokens: number;
      calibrationFactor: number;
      textChars: number;
      reasoningChars: number;
      toolCallCount: number;
      usage?: UsageStep;
    })
  | (TraceEventBase & {
      kind: 'output_continuation';
      step: number;
      attempt: number;
      reason: string;
    })
  | (TraceEventBase & {
      kind: 'tool_batch';
      step: number;
      calls: Array<{ callId: string; name: string; parallelSafe: boolean }>;
    })
  | (TraceEventBase & {
      kind: 'tool_call';
      step: number;
      callId: string;
      name: string;
      parallelSafe: boolean;
      durationMs: number;
      ok: boolean;
      argsPreview: string;
      resultPreview: string;
      imageCount: number;
    })
  | (TraceEventBase & {
      kind: 'run_end';
      ok: boolean;
      stopReason: string;
      steps: number;
      durationMs: number;
      totalUsage: TraceUsageSummary;
      error?: string;
    });

type DistributiveOmit<T, K extends keyof any> = T extends any ? Omit<T, K> : never;
export type AgentTraceEventPayload = DistributiveOmit<AgentTraceEvent, 'ts' | 'traceId' | 'sessionId' | 'runId'>;

export interface TraceRecorderOptions {
  sessionId?: string;
  runId?: string;
  traceId?: string;
  /** 显式覆盖磁盘写入开关；缺省读 native_agent_runtime.sessionLogEnabled 与 ENGRAM_AGENT_TRACE */
  diskEnabled?: boolean;
  /** 覆盖日志落盘目录（默认 DATA_DIR/agent/traces） */
  traceDir?: string;
  maxFileBytes?: number;
  retentionDays?: number;
  maxFiles?: number;
  now?: () => Date;
  /** 可选内存观察者（测试与评测框架可直接订阅，不依赖磁盘开关） */
  onEvent?: (event: AgentTraceEvent) => void;
}

export interface AgentTraceRecorder {
  readonly traceId: string;
  readonly diskEnabled: boolean;
  readonly traceDir: string;
  /** 最近写入的轨迹文件路径（未开启写盘或尚未落盘时为空串） */
  lastFilePath: string;
  record: (payload: AgentTraceEventPayload) => void;
}

function localDateStamp(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function tracePreview(text: string, limit = TRACE_PREVIEW_LIMIT): string {
  const safe = redactSecrets(String(text || ''));
  if (safe.length <= limit) return safe;
  return `${safe.slice(0, limit)}…[truncated:${safe.length}]`;
}

export function resolveTraceDiskEnabled(): boolean {
  const envFlag = (process.env.ENGRAM_AGENT_TRACE || '').trim().toLowerCase();
  if (envFlag === '1' || envFlag === 'true') return true;
  try {
    return getNativeRuntimeSettings().sessionLogEnabled === true;
  } catch {
    return false;
  }
}

function configuredRetentionDays(): number {
  const raw = Number(process.env.AGENT_TRACE_RETENTION_DAYS);
  if (!Number.isFinite(raw) || raw < 1) return DEFAULT_TRACE_RETENTION_DAYS;
  return Math.min(90, Math.floor(raw));
}

function pickActiveTraceFile(dir: string, day: string, maxFileBytes: number): string {
  const base = path.join(dir, `${day}.jsonl`);
  if (!fs.existsSync(base)) return base;
  try {
    if (fs.statSync(base).size < maxFileBytes) return base;
  } catch {
    return base;
  }
  for (let idx = 1; idx < 1000; idx += 1) {
    const candidate = path.join(dir, `${day}.${idx}.jsonl`);
    if (!fs.existsSync(candidate)) return candidate;
    try {
      if (fs.statSync(candidate).size < maxFileBytes) return candidate;
    } catch {
      return candidate;
    }
  }
  return path.join(dir, `${day}.${Date.now()}.jsonl`);
}

/** 清理过期或超量的本地 JSONL 轨迹文件（仅操作符合 YYYY-MM-DD(.N)?.jsonl 命名规则的文件） */
export function pruneTraceFiles(
  dir: string,
  options: { retentionDays?: number; maxFiles?: number; now?: Date } = {},
): number {
  if (!dir || !fs.existsSync(dir)) return 0;
  const retentionDays = Math.max(1, options.retentionDays ?? configuredRetentionDays());
  const maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_TRACE_MAX_FILES);
  const nowDate = options.now ?? new Date();
  const cutoffMs = nowDate.getTime() - retentionDays * 86_400_000;

  let entries: Array<{ name: string; fullPath: string; day: string; seq: number; mtimeMs: number }>;
  try {
    entries = fs.readdirSync(dir)
      .map((name) => {
        const match = TRACE_FILE_RE.exec(name);
        if (!match) return null;
        const fullPath = path.join(dir, name);
        try {
          const stat = fs.statSync(fullPath);
          if (!stat.isFile()) return null;
          return {
            name,
            fullPath,
            day: match[1],
            seq: match[2] ? Number(match[2]) : 0,
            mtimeMs: stat.mtimeMs,
          };
        } catch {
          return null;
        }
      })
      .filter((item): item is NonNullable<typeof item> => item !== null)
      .sort((a, b) => (a.day === b.day ? a.seq - b.seq : a.day.localeCompare(b.day)));
  } catch {
    return 0;
  }

  let removed = 0;
  const kept: typeof entries = [];
  for (const entry of entries) {
    // 优先按文件名自然日判断过期（比 mtime 更稳定，不受文件复制影响）
    const dayEndMs = Date.parse(`${entry.day}T23:59:59.999Z`);
    const refMs = Number.isFinite(dayEndMs) ? dayEndMs : entry.mtimeMs;
    if (refMs < cutoffMs) {
      try {
        fs.unlinkSync(entry.fullPath);
        removed += 1;
      } catch {
        kept.push(entry);
      }
    } else {
      kept.push(entry);
    }
  }

  while (kept.length > maxFiles) {
    const oldest = kept.shift();
    if (!oldest) break;
    try {
      fs.unlinkSync(oldest.fullPath);
      removed += 1;
    } catch {
      /* ignore */
    }
  }

  return removed;
}

/** 列出指定目录（默认 DATA_DIR/agent/traces）中的轨迹文件（按新到旧） */
export function listTraceFiles(dir: string = agentTraceDir()): Array<{ name: string; path: string; size: number }> {
  if (!dir || !fs.existsSync(dir)) return [];
  try {
    return fs.readdirSync(dir)
      .filter((name) => TRACE_FILE_RE.test(name))
      .map((name) => {
        const fullPath = path.join(dir, name);
        try {
          const stat = fs.statSync(fullPath);
          return stat.isFile() ? { name, path: fullPath, size: stat.size } : null;
        } catch {
          return null;
        }
      })
      .filter((item): item is NonNullable<typeof item> => item !== null)
      .sort((a, b) => b.name.localeCompare(a.name));
  } catch {
    return [];
  }
}

/** 读取单份 JSONL 轨迹文件，自动忽略损坏行 */
export function readTraceFile(filePath: string): AgentTraceEvent[] {
  if (!filePath || !fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8');
  const events: AgentTraceEvent[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as AgentTraceEvent;
      if (parsed && typeof parsed === 'object' && typeof parsed.kind === 'string') {
        events.push(parsed);
      }
    } catch {
      /* 忽略单条损坏行 */
    }
  }
  return events;
}

export function createTraceRecorder(options: TraceRecorderOptions = {}): AgentTraceRecorder {
  const traceId = options.traceId || crypto.randomUUID();
  const diskEnabled = options.diskEnabled ?? resolveTraceDiskEnabled();
  const traceDir = options.traceDir || agentTraceDir();
  const maxFileBytes = Math.max(1024, options.maxFileBytes ?? DEFAULT_TRACE_MAX_FILE_BYTES);
  const retentionDays = options.retentionDays ?? configuredRetentionDays();
  const maxFiles = options.maxFiles ?? DEFAULT_TRACE_MAX_FILES;
  const nowFn = options.now ?? (() => new Date());
  let pruned = false;

  const recorder: AgentTraceRecorder = {
    traceId,
    diskEnabled,
    traceDir,
    lastFilePath: '',
    record(payload: AgentTraceEventPayload): void {
      if (!diskEnabled && !options.onEvent) return;
      const nowDate = nowFn();
      const rawEvent = {
        ...payload,
        ts: nowDate.toISOString(),
        traceId,
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        ...(options.runId ? { runId: options.runId } : {}),
      } as AgentTraceEvent;

      const sanitized = redactUnknown(rawEvent, { maxDepth: 6 }) as AgentTraceEvent;

      if (options.onEvent) {
        try {
          options.onEvent(sanitized);
        } catch {
          /* 观察者回调出错不影响主运行 */
        }
      }

      if (!diskEnabled) return;
      try {
        fs.mkdirSync(traceDir, { recursive: true });
        if (!pruned) {
          pruned = true;
          pruneTraceFiles(traceDir, { retentionDays, maxFiles, now: nowDate });
        }
        const day = localDateStamp(nowDate);
        const filePath = pickActiveTraceFile(traceDir, day, maxFileBytes);
        fs.appendFileSync(filePath, `${JSON.stringify(sanitized)}\n`, 'utf8');
        recorder.lastFilePath = filePath;
      } catch {
        /* 写盘失败绝不中断 Agent 运行 */
      }
    },
  };

  return recorder;
}
