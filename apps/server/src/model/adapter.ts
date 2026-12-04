import type { ImageAttachmentRef } from "@mharness/session/contracts";

/** 可记录的模型路由。endpointId 是后端配置标识。 */
export type ModelRoute = Readonly<{ provider: string; model: string; endpointId?: string }>;

/** 统一生成参数。省略的字段由 Adapter 或 Provider 决定。 */
export type GenerationParams = Readonly<{
  /** 采样温度，取值 0 至 2。 */
  temperature?: number;
  /** 核采样概率，取值 0 至 1。 */
  topP?: number;
  /** 允许生成的最大 token 数，须为正整数；会话请求头将其记录为 maxTokens。 */
  maxOutputTokens?: number;
  /** 模型推理强度；支持值由模型信息约束。 */
  reasoningEffort?: string;
  /** 模型生成遇到任一序列时结束；只采用本次请求显式传入的值。 */
  stop?: readonly string[];
}>;

/** 独立于 Turn 总预算的请求级等待上限，单位为毫秒。 */
export type RequestTimeouts = Readonly<{
  /** 仅累计请求至首个有效流事件期间的网络等待时间。 */
  requestTimeoutMs: number;
  /** 首事件后等待下一个有效事件的网络时间，不包含下游暂停。 */
  idleTimeoutMs: number;
}>;

/** 模型发出的完整调用，arguments 保留原始字符串，供工具层解析。 */
export type ModelToolCall = Readonly<{ callId: string; name: string; arguments: string }>;

/** 用户消息中的多模态内容段；`FileBlock` 须在请求组装层无条件投影为文本段，绝不进入 Adapter。 */
export type ModelUserPart =
  | Readonly<{ type: "text"; text: string }>
  | Readonly<{ type: "image"; attachment: ImageAttachmentRef; data?: Uint8Array }>;

/** 按模型可见顺序交付的消息。工具结果以 callId 关联对应的 Assistant 调用；reasoning 来自已结算的推理块，由 Adapter 决定是否发送。 */
export type ModelMessage =
  | Readonly<{ role: "user"; text: string; parts?: readonly ModelUserPart[] }>
  | Readonly<{ role: "assistant"; text: string; reasoning?: string; toolCalls?: readonly ModelToolCall[] }>
  | Readonly<{ role: "tool"; callId: string; text: string }>;

/** 模型可见的工具定义，inputSchema 为 JSON Schema 对象。 */
export type ModelTool = Readonly<{
  name: string;
  description?: string;
  inputSchema: Readonly<Record<string, unknown>>;
}>;

/** 调用方为本次生成准备的上下文，消费完成前应保持不变。 */
export type ModelInput = Readonly<{
  systemPrompt: string;
  messages: readonly ModelMessage[];
  tools: readonly ModelTool[];
}>;

/** Adapter 生成期间使用的有效路由、参数和上下文。 */
export type ModelRequest = ModelInput & Readonly<{
  route: ModelRoute;
  effectiveParams: GenerationParams;
  timeouts: RequestTimeouts;
}>;

const failureMessages = {
  CONTEXT_WINDOW_EXCEEDED: "Provider input context window exceeded",
  AUTH: "Provider authentication failed",
  RATE_LIMIT: "Provider rate limit exceeded",
  TRANSPORT: "Provider transport failed",
  PROTOCOL: "Provider stream violated the expected protocol",
  EMPTY_RESPONSE: "Provider returned an empty response",
  STREAM_CLOSED: "Provider stream ended without a finish event",
  TIMEOUT: "Provider request timed out",
  UNKNOWN: "Unexpected model adapter failure",
} as const;

/** 取消走独立终态，其余代码用于归类失败。 */
export type LlmErrorCode = keyof typeof failureMessages | "ABORTED";

/** 可随失败结算保存的诊断。重试间隔仅供诊断，单位为毫秒。 */
export type LlmDiagnostics = Readonly<{
  httpStatus?: number;
  retryAfterMs?: number;
  timeoutPhase?: "request" | "idle";
}>;

/** 可交付给上层的失败信息，message 使用固定文案。 */
export type LlmFailure = Readonly<{
  code: Exclude<LlmErrorCode, "ABORTED">;
  message: string;
}> & LlmDiagnostics;

/** Adapter 用于报告已归类的失败或取消。 */
export class LlmError extends Error {
  /**
   * 创建带稳定代码的错误，使用固定文案以便安全归一化。
   * @param code - 接入层识别出的错误类别。
   * @param diagnostics - 可交付给上层的结构化诊断。
   * @param options - 可包含原始 cause，Runtime 不将它放入流。
   */
  constructor(
    readonly code: LlmErrorCode,
    readonly diagnostics: LlmDiagnostics = {},
    options?: ErrorOptions,
  ) {
    super(code === "ABORTED" ? "Model request aborted" : failureMessages[code], options);
    this.name = "LlmError";
  }

  /**
   * 生成只含固定文案和通过检查的诊断字段的终态。
   * @returns 取消终态或附带安全诊断的失败终态。
   */
  toFinishReason(): Extract<LlmFinishReason, { kind: "error" | "aborted" }> {
    if (this.code === "ABORTED") return { kind: "aborted" };

    const { httpStatus, retryAfterMs, timeoutPhase } = this.diagnostics;
    return {
      kind: "error",
      failure: {
        code: this.code,
        message: failureMessages[this.code],
        ...(httpStatus !== undefined && Number.isInteger(httpStatus) &&
          httpStatus >= 100 && httpStatus <= 599 ? { httpStatus } : {}),
        ...(retryAfterMs !== undefined && Number.isSafeInteger(retryAfterMs) &&
          retryAfterMs >= 0 ? { retryAfterMs } : {}),
        ...(this.code === "TIMEOUT" && (timeoutPhase === "request" || timeoutPhase === "idle")
          ? { timeoutPhase } : {}),
      },
    };
  }
}

/** 单次模型请求的结束原因。max-tokens 表示模型输出被截断。 */
export type LlmFinishReason =
  | Readonly<{ kind: "stop" | "tool-calls" | "max-tokens" }>
  | Readonly<{ kind: "aborted" }>
  | Readonly<{ kind: "error"; failure: LlmFailure }>;

/** 模型流格式由 Adapter、Runtime 与 Attempt 共用。 */
export type { StreamBlock, StreamChunk } from "./stream-types.ts";
import type { StreamChunk } from "./stream-types.ts";
/**
 * 判断模型结束原因是否符合统一流约定。
 * @param value - 待检查的 Adapter 终态载荷。
 * @returns 载荷具有已知终态和有效失败字段时返回 true。
 */
export function isLlmFinishReason(value: unknown): value is LlmFinishReason {
  if (!value || typeof value !== "object" || Array.isArray(value) || !("kind" in value)) return false;
  if (value.kind === "stop" || value.kind === "tool-calls" || value.kind === "max-tokens" || value.kind === "aborted") return true;
  if (value.kind !== "error" || !("failure" in value) || !value.failure || typeof value.failure !== "object" || Array.isArray(value.failure)) return false;
  const failure = value.failure as Record<string, unknown>;
  return typeof failure.code === "string" && Object.hasOwn(failureMessages, failure.code) && typeof failure.message === "string" &&
    (failure.httpStatus === undefined || (Number.isInteger(failure.httpStatus) && (failure.httpStatus as number) >= 100 && (failure.httpStatus as number) <= 599)) &&
    (failure.retryAfterMs === undefined || (Number.isSafeInteger(failure.retryAfterMs) && (failure.retryAfterMs as number) >= 0)) &&
    (failure.timeoutPhase === undefined || failure.timeoutPhase === "request" || failure.timeoutPhase === "idle");
}

/** Adapter 提供的模型默认值和推理能力。 */
export type ModelInfo = Readonly<{
  defaultMaxTokens?: number;
  supportedReasoningEfforts?: readonly string[];
  defaultReasoningEffort?: string;
}>;

/** 本地声明的模型容量；字段独立可缺省，单位均为 token。 */
export type ModelBudget = Readonly<{
  /** 上下文窗口，未声明时不能判断压力；必须为正安全整数。 */
  contextWindow?: number;
  /** 没有生效的生成上限时使用的输出预留；必须为正安全整数。 */
  defaultOutputTokens?: number;
}>;

/** 模型可接受的输入模态。 */
export type ModelModality = "text" | "image";

/** 目录查询与模型准备共用的单个模型静态描述。 */
export type ModelSummary = Readonly<{
  id: string;
  name: string;
  budget?: ModelBudget;
  info?: ModelInfo;
  inputModalities?: readonly ModelModality[];
}>;

/** 按模型标识动态解析得到的能力快照。 */
export type ResolvedModelDescriptor = ModelSummary & Readonly<{
  /** 判断助手历史推理块是否由该模型发送；缺省时回退到 Adapter 级钩子或默认发送。 */
  includesAssistantReasoning?(params: GenerationParams, tools: readonly ModelTool[]): boolean;
  /** 使用本次解析冻结的快照校验有效生成参数；提供时优先于 Adapter 级 `validateParams`。 */
  validateParams?(params: GenerationParams): void;
  /** 使用本次解析冻结的快照发起生成；提供时 Runtime 将在 `PreparedModel` 与 `prepareForSameRoute` 间锁定该入口。 */
  generate?(request: ModelRequest, signal: AbortSignal): AsyncIterable<StreamChunk>;
}>;

/** 模型接入边界。Adapter 持有厂商连接、鉴权和取消所需资源。 */
export interface ModelAdapter {
  /** 按模型 ID 精确登记的本地容量，不影响生成参数。 */
  readonly modelBudgets?: Readonly<Record<string, ModelBudget>>;
  /** 判断助手历史推理块是否被此 Adapter 发送，缺省时计量全部推理块。
   * @param params - 已固定的有效生成参数。
   * @param tools - 本次请求使用的工具定义。
   * @returns 是否发送助手历史中的推理块。
   */
  includesAssistantReasoning?(params: GenerationParams, tools: readonly ModelTool[]): boolean;
  /** 请求省略字段时使用的 Adapter 默认值；停止序列由每次请求显式决定。 */
  readonly defaultParams?: Omit<GenerationParams, "stop">;
  /** 当前 Adapter 模型的能力和可记录默认值。 */
  readonly modelInfo?: ModelInfo;
  /** 当前 Adapter 静态声明的可接受输入模态；实现 `resolveModel` 时不回退此字段。 */
  readonly inputModalities?: readonly ModelModality[];

  /**
   * 按模型标识动态解析单模型能力；实现此方法后 Runtime 以该方法返回值作为单模型能力的完整来源，不再跨字段回退静态 modelBudgets 或 modelInfo。
   * @param model - 请求的模型标识。
   * @returns 该模型的能力描述快照。
   * @throws 模型未登记或不可服务时抛出错误。
   */
  resolveModel?(model: string): ResolvedModelDescriptor;

  /**
   * 返回当前 Adapter 可服务的只读模型目录清单，不含凭据信息。
   * @returns 模型摘要列表。
   */
  listModels?(): readonly ModelSummary[];

  /**
   * 检查合并默认值后的生成参数；准备阶段执行，失败时不得发起请求。
   * @param params - Runtime 已通用校验的有效参数。
   * @param model - 本次准备的目标模型标识。
   * @throws 参数不受该模型支持时抛出错误。
   */
  validateParams?(params: GenerationParams, model?: string): void;

  /**
   * 发起一次模型请求并交付统一流。正常结束时交付 finish，失败或取消时抛出 LlmError。
   * 迭代关闭时请求取消底层操作并释放本地资源；不等待不合作的远端或取消回调完成。
   * @param request - 准备阶段确定的输入和配置快照。
   * @param signal - 取消当前请求和流读取的信号，Turn 的预算由调用方管理。
   * @returns 模型增量和正常结束事件组成的异步流。
   * @throws 请求失败或取消时在消费流期间抛出 LlmError。
   */
  generate(request: ModelRequest, signal: AbortSignal): AsyncIterable<StreamChunk>;
}
