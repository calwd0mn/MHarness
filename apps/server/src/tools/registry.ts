import type { Session } from "@mharness/session/server";
import { localConfig } from "../../../../config/local.ts";
import type { ModelConfig } from "../model/runtime.ts";
import { STOP_OBSERVING_TOOL_RESULT } from "./dispatch.ts";
import { z } from "zod";
import { toToolJsonSchema } from "./schema.ts";
import { normalizeLocalToolResult, type LocalToolOutput, type ToolResult } from "./result.ts";

/** 工具的可信治理信息，超时单位为毫秒；仅本地协作退出工具可显式省略超时。 */
export interface ToolGovernance {
  readonly executionBoundary: "local" | "remote";
  readonly cancellationGuarantee: "cooperative-exit" | "none";
  readonly sideEffect: "read-only" | "side-effect" | "unknown";
  readonly supportsIdempotency: boolean;
  readonly supportsResultQuery: boolean;
  readonly approvalPolicy: "allow" | "deny" | "ask";
  /** 等待时间以毫秒计，必须大于 0 且不超过 2_147_483_647；显式省略时为 undefined。 */
  readonly timeoutMs?: number;
}
/** 本地工具执行时的只读会话上下文（供内置工具校验会话作用域、调用关联及继承模型配置）。 */
export type ToolExecutionContext = Readonly<{
  readonly session?: Session;
  readonly callId?: string;
  readonly parentModelConfig?: ModelConfig;
}>;

type GovernanceOptions = Partial<Omit<ToolGovernance, "executionBoundary">>;
type LocalOptions<S extends z.ZodType, V> = GovernanceOptions & {
  name: string; version: string; description: string; input: S; handler: (args: z.output<S>, signal: AbortSignal, context?: ToolExecutionContext) => V | Promise<V>;
  output?: LocalToolOutput<z.output<S>, Awaited<V>>; concludeTurn?: boolean;
  /** 纯同步并发安全判断；返回严格布尔值 true 且审批策略为 allow 时允许并发派发。 */
  isConcurrencySafe?: (args: z.output<S>) => boolean;
};
/** 模型可见的工具定义，不包含治理策略或正文。 */
export interface ToolDefinition { readonly name: string; readonly description: string; readonly inputSchema: Record<string, unknown> }
/** 绑定的已验证调用；调用方须在执行前完成审批、持久化检查点和取消检查。 */
export interface PreparedToolCall {
  readonly name: string; readonly version: string; readonly governance: ToolGovernance; readonly args: unknown;
  /**
   * 执行已绑定正文；兑现或拒绝表示正文返回或抛错。
   * @param signal - 传给正文的取消请求；省略时使用未取消的信号，不保证正文停止。
   * @param operationId - 已持久化的操作标识；需要注入标识的远程工具必须提供。
   * @param context - 可选的只读执行上下文（含当前会话引用）。
   * @returns 正文的原始返回值。
   */
  execute(signal?: AbortSignal, operationId?: string, context?: ToolExecutionContext): Promise<unknown>;
  /**
   * 执行正文并规范化结局；本地工具未配置输出契约时返回契约失败，远端工具可返回 content-only 成功。
   * 本地正文抛错时拒绝，远端协议与传输故障会归一为失败结果。停止观察后不校验迟到值并拒绝，不代表副作用已撤销。
   * @param signal - 传给正文的取消请求，不保证正文已经停止。
   * @param operationId - 已持久化的操作标识；需要注入标识的远程工具必须提供。
   * @param context - 可选的只读执行上下文（含当前会话引用）。
   * @returns 已校验的成功结果或规范化失败结果。
   */
  executeNormalized(signal: AbortSignal, operationId?: string, context?: ToolExecutionContext): Promise<ToolResult<unknown>>;
}
/** 准备失败不发起审批或执行。 */
export type PrepareResult = { readonly ok: true; readonly call: PreparedToolCall } | { readonly ok: false; readonly code: "UNKNOWN_TOOL" | "INVALID_JSON" | "INVALID_INPUT" };
/** 可注册工具负责校验输入并绑定不可变参数。 */
export interface RegisteredTool {
  readonly name: string; readonly definition: ToolDefinition; readonly governance: ToolGovernance;
  prepare(input: unknown): PrepareResult;
  /** 可选的纯同步并发安全判断；接收已通过输入 Schema 校验的参数对象。 */
  isConcurrencySafe?(args: unknown): boolean;
}
/**
 * 根据可信配置生成不可变治理策略，未传 timeoutMs 键时采用集中默认值；
 * 仅本地协作退出工具允许显式传入 timeoutMs: undefined 以省略硬截止超时。
 * @param options - 治理配置；超时以毫秒计且必须在计时器支持的范围内。
 * @param executionBoundary - 可信执行边界，不由模型指定。
 * @returns 已补全默认值的治理策略。
 * @throws 超时无效，或非本地协作退出工具显式省略超时时抛错。
 */
export function toolGovernance(options: GovernanceOptions, executionBoundary: "local" | "remote"): ToolGovernance {
  // 区分「未提供 timeoutMs 键」（沿用集中默认）与「显式传入 timeoutMs: undefined」（协作工具省略硬截止）。
  const omitTimeout = Object.hasOwn(options, "timeoutMs") && options.timeoutMs === undefined;
  const cancellationGuarantee = options.cancellationGuarantee ?? "none";
  let timeoutMs: number | undefined;
  if (omitTimeout) {
    if (executionBoundary !== "local" || cancellationGuarantee !== "cooperative-exit") {
      throw new Error("仅本地协作退出工具可省略 timeoutMs");
    }
    timeoutMs = undefined;
  } else {
    timeoutMs = options.timeoutMs ?? localConfig.tools.timeoutMs;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
      throw new Error("timeoutMs 必须大于 0 且不超过 2_147_483_647 毫秒");
    }
  }
  const sideEffect = options.sideEffect ?? "unknown";
  return Object.freeze({ executionBoundary, cancellationGuarantee, sideEffect,
    supportsIdempotency: options.supportsIdempotency ?? false, supportsResultQuery: options.supportsResultQuery ?? false,
    approvalPolicy: options.approvalPolicy ?? (sideEffect === "read-only" ? "allow" : "ask"), timeoutMs });
}
function isLosslessJson(value: unknown): boolean {
  if (typeof value === "number") return Number.isFinite(value) && !Object.is(value, -0);
  return typeof value !== "object" || value === null || Object.values(value).every(isLosslessJson);
}
function freezeJson(value: unknown): void {
  if (typeof value !== "object" || value === null) return;
  for (const child of Object.values(value)) freezeJson(child);
  Object.freeze(value);
}
/**
 * 以同一 Zod 定义创建本地工具并推导正文参数类型，不调用正文。
 * 仅支持严格对象与可等价导出的 JSON 子集；转换、自定义校验和默认值会被拒绝。
 * @param options - 可信身份、输入与输出定义、治理配置、并发安全判断、结束意向和正文；超时须大于 0 且不超过 2_147_483_647 毫秒，未传键时采用集中默认值，仅本地协作退出工具可显式传入 timeoutMs: undefined 省略硬截止超时；未提供输出定义时不能产生规范化成功结果。
 * @returns 可注册的本地工具。
 * @throws 输入定义不受支持、超时无效或非协作退出工具显式省略超时时抛出错误。
 */
export function defineLocalTool<S extends z.ZodType, V>(options: LocalOptions<S, V>): RegisteredTool {
  const inputSchema = toToolJsonSchema(options.input);
  const policy = toolGovernance(options, "local");
  const { name, version, handler, input, output, concludeTurn, isConcurrencySafe } = options;
  const definition = { name, description: options.description, inputSchema };
  freezeJson(definition);
  const concurrencyCheck = isConcurrencySafe
    ? (args: unknown) => isConcurrencySafe(args as z.output<S>)
    : undefined;
  return Object.freeze({ name, definition, governance: policy,
    ...(concurrencyCheck ? { isConcurrencySafe: concurrencyCheck } : {}),
    prepare(value: unknown): PrepareResult {
      const parsed = input.safeParse(value);
      if (!parsed.success) return { ok: false, code: "INVALID_INPUT" };
      freezeJson(parsed.data);
      return { ok: true, call: Object.freeze({ name, version, governance: policy, args: parsed.data,
        execute: async (signal = new AbortController().signal, _operationId?: string, context?: ToolExecutionContext) => handler(parsed.data, signal, context),
        executeNormalized: async (signal: AbortSignal, _operationId?: string, context?: ToolExecutionContext) => {
          const value = await handler(parsed.data, signal, context);
          if (signal.aborted && signal.reason === STOP_OBSERVING_TOOL_RESULT) throw new Error("工具结果已停止观察");
          if (!output) return { isError: true as const, error: { message: "工具未配置输出契约。", info: { name: "InvalidToolOutputError", code: "INVALID_TOOL_OUTPUT" } }, content: [{ type: "text", text: "工具未配置输出契约。" }] };
          return normalizeLocalToolResult(output, parsed.data, value, concludeTurn);
        } }) };
    },
  });
}
/** 保存可信工具注册信息并准备完整模型参数。 */
export class ToolRegistry {
  private readonly local = new Map<string, RegisteredTool>();
  private readonly policies = new Map<string, ToolGovernance>();
  /** 注册已绑定治理的工具；名称重复时抛错。 */
  register(tool: RegisteredTool): void {
    this.registerMany([tool]);
  }
  /**
   * 一次注册所有工具；存在名称冲突时不修改注册表。
   * @param tools - 可信工具集合。
   * @throws 与已有名称或集合内部名称重复时抛错。
   */
  registerMany(tools: readonly RegisteredTool[]): void {
    const names = new Set<string>();
    for (const tool of tools) {
      if (this.policies.has(tool.name) || names.has(tool.name)) throw new Error("工具名称已注册");
      names.add(tool.name);
    }
    for (const tool of tools) { this.local.set(tool.name, tool); this.policies.set(tool.name, tool.governance); }
  }
  /**
   * 保存远程治理信息，不提供远程输入校验或派发；地址不改变取消退出保证。
   * @param options - 可信远程工具注册信息；超时须大于 0 且不超过 2_147_483_647 毫秒，未传键时采用集中默认值，不允许显式省略超时。
   * @throws 名称重复、超时无效或显式省略超时时抛出错误。
   */
  registerRemote(options: GovernanceOptions & { name: string; version: string; executionBoundary: "remote"; endpoint: string }): void {
    if (this.policies.has(options.name)) throw new Error("工具名称已注册");
    this.policies.set(options.name, toolGovernance(options, "remote"));
  }
  /** 返回指定工具的可信治理信息；未注册时返回 undefined。 */
  governance(name: string): ToolGovernance | undefined { return this.policies.get(name); }
  /** 返回已注册工具的模型可见定义副本。 */
  definitions(): ToolDefinition[] { return [...this.local.values()].map((tool) => structuredClone(tool.definition)); }
  /**
   * 按谓词派生新的独立工具注册表，仅包含满足条件的已注册本地工具，不修改原注册表。
   * @param predicate - 判断工具是否保留的纯函数。
   * @returns 仅注册匹配工具的新 `ToolRegistry`。
   */
  filter(predicate: (tool: RegisteredTool) => boolean): ToolRegistry {
    const next = new ToolRegistry();
    for (const tool of this.local.values()) {
      if (predicate(tool)) next.register(tool);
    }
    return next;
  }
  /**
   * 解析完整 arguments 并校验，不请求审批或执行正文。
   * 非有限数字和负零无法无损持久化，按输入校验失败处理。
   * @param name - 模型选择的工具名称。
   * @param argumentsJson - 完整的 JSON 参数文本。
   * @returns 已绑定调用或可区分的未知工具、JSON 解析、输入校验错误。
   */
  prepare(name: string, argumentsJson: string): PrepareResult {
    const tool = this.local.get(name);
    if (!tool) return { ok: false, code: "UNKNOWN_TOOL" };
    let value: unknown;
    try { value = JSON.parse(argumentsJson); } catch { return { ok: false, code: "INVALID_JSON" }; }
    if (!isLosslessJson(value)) return { ok: false, code: "INVALID_INPUT" };
    return tool.prepare(value);
  }
  /**
   * 以 fail-closed 方式纯同步判断指定调用是否允许在并发池内重叠派发正文。
   * 工具未注册、审批策略不为 allow、未声明判断回调、入参解析或校验失败、回调抛错或返回非严格 true 时均返回 false。
   * @param name - 模型选择的工具名称。
   * @param argumentsJson - 完整的 JSON 参数文本。
   * @returns 仅当满足并发安全且免审批条件时返回 true。
   */
  isConcurrencySafe(name: string, argumentsJson: string): boolean {
    const tool = this.local.get(name);
    if (!tool || tool.governance.approvalPolicy !== "allow" || !tool.isConcurrencySafe) return false;
    const prepared = this.prepare(name, argumentsJson);
    if (!prepared.ok) return false;
    try {
      return tool.isConcurrencySafe(prepared.call.args) === true;
    } catch {
      return false;
    }
  }
}
