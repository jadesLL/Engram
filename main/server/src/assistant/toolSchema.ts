import { z, type ZodFirstPartySchemaTypes, type ZodTypeAny } from 'zod';
import type { LlmToolDefinition } from './llmStream.js';
import type { NativeToolContext, NativeToolResult } from './nativeTools.js';

/**
 * 原生内置 Agent 的 Zod 声明式工具原语：
 *  1. 单一 Zod Schema 同时驱动「LLM JSON Schema 定义」与「运行时强类型参数校验」；
 *  2. 零额外第三方依赖（纯内置 zod-to-json-schema 转换器），确保离线 Docker 构建零风险；
 *  3. 参数校验失败时输出清晰、可纠偏的中文错误列表；
 *  4. 统一管理每工具默认超时（AbortSignal 联动）与只读并发安全标记。
 */

export const DEFAULT_TOOL_TIMEOUT_MS = 30_000;

export interface NativeToolSpec {
  definition: LlmToolDefinition;
  /** 是否修改知识库/收集箱/核验记录/外部设备状态；read-only 模式下直接剥离 */
  write?: boolean;
  /** false 表示在无人值守后台任务（如梦境思考）中不暴露该工具 */
  allowUnattended?: boolean;
  /** 同一步多个工具调用时是否允许与相邻只读工具并行执行（写工具与交互工具恒为 false） */
  readOnlyParallel?: boolean;
  /** 单次调用超时毫秒；0 表示不额外施加工具级硬超时（如 ask_user 自带交互等待上限） */
  timeoutMs?: number;
  /** 内部校验与执行入口 */
  validate: (rawArgs: Record<string, unknown>) =>
    | { ok: true; data: Record<string, unknown> }
    | { ok: false; error: string };
  execute: (args: Record<string, unknown>, ctx: NativeToolContext) => Promise<NativeToolResult>;
}

/** 递归将 Zod 3 Schema 转为 OpenAI / Anthropic / Responses 兼容的标准 JSON Schema */
export function zodToJsonSchema(schema: ZodTypeAny): Record<string, unknown> {
  const firstParty = schema as ZodFirstPartySchemaTypes;
  const def: any = firstParty._def;
  const description = typeof schema.description === 'string' && schema.description.trim()
    ? schema.description.trim()
    : undefined;

  const attachDescription = (node: Record<string, unknown>): Record<string, unknown> => (
    description && !node.description ? { ...node, description } : node
  );

  switch (def?.typeName) {
    case z.ZodFirstPartyTypeKind.ZodOptional:
    case z.ZodFirstPartyTypeKind.ZodDefault: {
      const inner = zodToJsonSchema(def.innerType);
      return attachDescription(inner);
    }
    case z.ZodFirstPartyTypeKind.ZodNullable: {
      const inner = zodToJsonSchema(def.innerType);
      return attachDescription(inner);
    }
    case z.ZodFirstPartyTypeKind.ZodEffects: {
      const inner = zodToJsonSchema(def.schema);
      return attachDescription(inner);
    }
    case z.ZodFirstPartyTypeKind.ZodString:
      return attachDescription({ type: 'string' });
    case z.ZodFirstPartyTypeKind.ZodNumber: {
      const isInt = Array.isArray(def.checks) && def.checks.some((c: any) => c?.kind === 'int');
      return attachDescription({ type: isInt ? 'integer' : 'number' });
    }
    case z.ZodFirstPartyTypeKind.ZodBoolean:
      return attachDescription({ type: 'boolean' });
    case z.ZodFirstPartyTypeKind.ZodEnum:
      return attachDescription({ type: 'string', enum: [...def.values] });
    case z.ZodFirstPartyTypeKind.ZodLiteral: {
      const val = def.value;
      const type = typeof val === 'number' ? 'number' : typeof val === 'boolean' ? 'boolean' : 'string';
      return attachDescription({ type, enum: [val] });
    }
    case z.ZodFirstPartyTypeKind.ZodArray:
      return attachDescription({
        type: 'array',
        items: zodToJsonSchema(def.type),
      });
    case z.ZodFirstPartyTypeKind.ZodRecord:
      return attachDescription({
        type: 'object',
        additionalProperties: def.valueType ? zodToJsonSchema(def.valueType) : true,
      });
    case z.ZodFirstPartyTypeKind.ZodUnion: {
      const options = Array.isArray(def.options) ? def.options.map((opt: ZodTypeAny) => zodToJsonSchema(opt)) : [];
      return attachDescription({ anyOf: options });
    }
    case z.ZodFirstPartyTypeKind.ZodObject: {
      const shape: Record<string, ZodTypeAny> = typeof def.shape === 'function' ? def.shape() : def.shape || {};
      const properties: Record<string, unknown> = {};
      const required: string[] = [];
      for (const [key, fieldSchema] of Object.entries(shape)) {
        properties[key] = zodToJsonSchema(fieldSchema);
        if (!isOptionalField(fieldSchema)) {
          required.push(key);
        }
      }
      const out: Record<string, unknown> = {
        type: 'object',
        properties,
      };
      if (required.length > 0) {
        out.required = required;
      } else if (Object.keys(properties).length === 0) {
        out.additionalProperties = false;
      }
      return attachDescription(out);
    }
    case z.ZodFirstPartyTypeKind.ZodAny:
    case z.ZodFirstPartyTypeKind.ZodUnknown:
    default:
      return attachDescription({});
  }
}

function isOptionalField(schema: ZodTypeAny): boolean {
  const def: any = (schema as ZodFirstPartySchemaTypes)._def;
  if (!def) return false;
  if (def.typeName === z.ZodFirstPartyTypeKind.ZodOptional || def.typeName === z.ZodFirstPartyTypeKind.ZodDefault) {
    return true;
  }
  if (def.typeName === z.ZodFirstPartyTypeKind.ZodEffects && def.schema) {
    return isOptionalField(def.schema);
  }
  return false;
}

/** 将 ZodError 格式化为简洁、可纠偏的中文错误消息 */
export function formatZodIssues(error: z.ZodError): string {
  const parts = error.issues.slice(0, 6).map((issue) => {
    const field = issue.path.length ? issue.path.join('.') : '参数';
    if (issue.code === 'invalid_type' && issue.received === 'undefined') {
      return `${field} 必填`;
    }
    if (issue.code === 'invalid_enum_value') {
      return `${field} 必须是 ${issue.options.join(' / ')} 之一`;
    }
    if (issue.code === 'invalid_type') {
      return `${field} 类型应为 ${issue.expected}（当前为 ${issue.received}）`;
    }
    return `${field}：${issue.message}`;
  });
  return `工具参数校验失败：${parts.join('；')}`;
}

export interface DefineNativeToolInput<TSchema extends z.ZodObject<any>> {
  name: string;
  description: string;
  schema: TSchema;
  write?: boolean;
  allowUnattended?: boolean;
  /** 显式覆盖只读并发许可；默认非写且允许无人值守的工具可并发 */
  readOnlyParallel?: boolean;
  /** 单次执行超时毫秒（默认 30_000；0 表示不额外施加硬超时） */
  timeoutMs?: number;
  execute: (args: z.infer<TSchema>, ctx: NativeToolContext) => Promise<NativeToolResult>;
}

/** 声明式构造一个带 Zod 参数校验、JSON Schema 派生与执行策略元数据的原生工具 */
export function defineNativeTool<TSchema extends z.ZodObject<any>>(
  input: DefineNativeToolInput<TSchema>,
): NativeToolSpec {
  const write = Boolean(input.write);
  const allowUnattended = input.allowUnattended;
  const readOnlyParallel = input.readOnlyParallel ?? (!write && allowUnattended !== false);
  const timeoutMs = input.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;

  return {
    write,
    allowUnattended,
    readOnlyParallel,
    timeoutMs,
    definition: {
      name: input.name,
      description: input.description,
      parameters: zodToJsonSchema(input.schema),
    },
    validate: (rawArgs: Record<string, unknown>) => {
      // 兼容部分模型对未使用的可选参数显式传 null：归一化为 undefined，
      // 必填字段若为 null 仍会按缺失拦截并给出明确提示。
      const cleaned: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rawArgs)) {
        if (v !== null) cleaned[k] = v;
      }
      const parsed = input.schema.safeParse(cleaned);
      if (!parsed.success) {
        return { ok: false, error: formatZodIssues(parsed.error) };
      }
      return { ok: true, data: parsed.data as Record<string, unknown> };
    },
    execute: (args, ctx) => input.execute(args as z.infer<TSchema>, ctx),
  };
}
