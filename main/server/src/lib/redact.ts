/**
 * 统一的敏感信息脱敏原语：
 *  - 用于结构化运行轨迹日志（JSONL trace）、服务端错误日志、工具异常与前端报错展示；
 *  - 在不破坏正常中文、Markdown 与非敏感 JSON 内容的前提下，剥离 API Key、Bearer/Basic 凭据、
 *    Engram 令牌（`lwiki_` / `lsync_`）、Cookie、JWT、URL 凭据/查询串密钥与内联大图 base64。
 */

const REDACTED = '[REDACTED]';

const SENSITIVE_KEY_RE =
  /^(?:authorization|proxy-authorization|x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|client[-_]?secret|app[-_]?secret|secret|password|passwd|cookie|set-cookie|private[-_]?key|credential|credentials|session[-_]?token|bearer[-_]?token)$/i;

const BASE64_FIELD_RE = /^(?:dataBase64|data_base64|imageBase64|base64)$/i;

const STRING_REDACTORS: Array<[RegExp, string | ((...args: string[]) => string)]> = [
  // Authorization: Bearer / Basic ...
  [/(authorization\s*[:=]\s*["']?\s*(?:Bearer|Basic)\s+)[^\s"',;}\]]+/gi, `$1${REDACTED}`],
  // 独立的 Bearer <token>（>=6 个 token 字符，避免误伤普通英文单词）
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, `$1${REDACTED}`],
  // HTTP Header / KV 行（x-api-key: xxx, cookie: xxx, set-cookie: xxx）
  [
    /((?:^|[\r\n,;]\s*)(?:x-api-key|api[-_]?key|cookie|set-cookie|authorization)\s*:\s*)[^\r\n]+/gi,
    `$1${REDACTED}`,
  ],
  // JSON 字符串键值："apiKey": "xxx" / "api_key": "xxx" / "token": "xxx" / "cookie": "xxx"
  [
    /("(?:api[-_]?key|apiKey|x-api-key|access[-_]?token|accessToken|refresh[-_]?token|refreshToken|client[-_]?secret|clientSecret|app[-_]?secret|appSecret|password|passwd|secret|cookie|set-cookie|authorization|private[-_]?key|privateKey)"\s*:\s*")([^"\\]*(?:\\.[^"\\]*)*)(")/gi,
    (_m, prefix, _val, suffix) => `${prefix}${REDACTED}${suffix}`,
  ],
  // URL 用户凭据：https://user:pass@host
  [/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, `$1${REDACTED}@`],
  // URL 查询参数中的敏感键
  [
    /([?&](?:api_key|apikey|key|token|access_token|refresh_token|secret|password|passwd|auth)=)([^&#\s]+)/gi,
    `$1${REDACTED}`,
  ],
  // 知名模型 / 服务商 / Engram 令牌前缀
  [/\bsk-(?:ant-|proj-|or-)?[A-Za-z0-9_-]{12,}\b/g, REDACTED],
  [/\b(?:lwiki|lsync)_[A-Za-z0-9_-]{8,}\b/g, REDACTED],
  [/\btvly-[A-Za-z0-9_-]{10,}\b/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, REDACTED],
  [/\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, REDACTED],
  // JWT（三段 base64url）
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, REDACTED],
  // 超长内联 data URI base64（防止图片原文把日志撑爆）
  [/(data:image\/[a-z0-9.+-]+;base64,)[A-Za-z0-9+/=]{64,}/gi, '$1[OMITTED]'],
];

/** 对任意文本做敏感凭据脱敏 */
export function redactSecrets(text: string): string {
  if (!text) return text;
  let out = String(text);
  for (const [pattern, replacement] of STRING_REDACTORS) {
    out = typeof replacement === 'function'
      ? out.replace(pattern, replacement)
      : out.replace(pattern, replacement);
  }
  return out;
}

export interface RedactObjectOptions {
  maxDepth?: number;
  maxStringLength?: number;
}

/** 递归脱敏任意对象/数组/Error（用于结构化 JSONL 轨迹与诊断日志） */
export function redactUnknown(value: unknown, options: RedactObjectOptions = {}): unknown {
  const maxDepth = Math.max(1, options.maxDepth ?? 6);
  const maxStringLength = options.maxStringLength;
  const seen = new WeakSet<object>();

  const walk = (input: unknown, depth: number): unknown => {
    if (input === null || input === undefined) return input;
    if (typeof input === 'string') {
      const cleaned = redactSecrets(input);
      if (maxStringLength && cleaned.length > maxStringLength) {
        return `${cleaned.slice(0, maxStringLength)}…[truncated:${cleaned.length}]`;
      }
      return cleaned;
    }
    if (typeof input === 'number' || typeof input === 'boolean') return input;
    if (typeof input === 'bigint') return input.toString();
    if (input instanceof Date) return input.toISOString();
    if (input instanceof Error) {
      const extraCode = (input as { code?: unknown }).code;
      const extraStatus = (input as { status?: unknown }).status;
      return {
        name: input.name || 'Error',
        message: redactSecrets(input.message || ''),
        ...(typeof extraCode === 'string' ? { code: extraCode } : {}),
        ...(typeof extraStatus === 'number' ? { status: extraStatus } : {}),
      };
    }
    if (typeof input !== 'object') return String(input);
    if (seen.has(input)) return '[Circular]';
    if (depth >= maxDepth) return '[MaxDepth]';
    seen.add(input);

    if (Array.isArray(input)) {
      return input.map((item) => walk(item, depth + 1));
    }

    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(input as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(key)) {
        out[key] = REDACTED;
      } else if (BASE64_FIELD_RE.test(key) && typeof val === 'string' && val.length > 64) {
        out[key] = `[base64:${val.length}B]`;
      } else {
        out[key] = walk(val, depth + 1);
      }
    }
    return out;
  };

  return walk(value, 0);
}

/** 提取并脱敏任意异常对象的人类可读错误文本 */
export function formatRedactedError(error: unknown, fallback = '未知错误'): string {
  if (error instanceof Error) {
    return redactSecrets(error.message || error.name || fallback);
  }
  if (typeof error === 'string') {
    return redactSecrets(error || fallback);
  }
  if (error && typeof error === 'object' && 'message' in error && typeof (error as any).message === 'string') {
    return redactSecrets((error as any).message || fallback);
  }
  return redactSecrets(String(error ?? fallback));
}
