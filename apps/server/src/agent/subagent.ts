import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  isSubagentSessionHeader,
  type SessionHeader,
  type SubagentProfile,
  type SubagentSessionHeader,
} from "@mharness/session/server";
import { localConfig } from "../../../../config/local.ts";
import type { ApprovalService } from "../approval/service.ts";
import type { LlmRuntime, ModelConfig } from "../model/runtime.ts";
import { defineLocalTool, type RegisteredTool, type ToolRegistry } from "../tools/registry.ts";
import { defineLocalToolOutput, HarnessError, type ToolJson } from "../tools/result.ts";
import type { AgentManager } from "./manager.ts";
import { createModelTurnDriver } from "./model-turn.ts";
import { AgentError } from "./react-agent.ts";

/** 内置同步子 Agent 委托工具名称。 */
export const DELEGATE_TASK_TOOL_NAME = "delegate_task";

const EMPTY_SUMMARY_FALLBACK = "子 Agent 已完成执行，但未输出文本内容。";

/** 角色可选的模型路由、超时与生成参数覆盖配置。 */
export type SubagentModelOverride = Readonly<{
  readonly provider?: string;
  readonly model?: string;
  readonly endpointId?: string;
  readonly params?: ModelConfig["params"];
  readonly timeouts?: ModelConfig["timeouts"];
}>;

/** 内置子 Agent 角色 Profile 定义。 */
export interface SubagentProfileDefinition {
  readonly name: SubagentProfile;
  readonly systemPrompt: string;
  readonly modelOverride?: SubagentModelOverride;
  readonly maxSteps?: number;
  readonly filterTool: (tool: RegisteredTool) => boolean;
}

/** `delegate_task` 工具成功返回的结构化摘要结果。 */
export interface DelegateTaskResult {
  readonly subagentSessionId: string;
  readonly profile: SubagentProfile;
  readonly title: string;
  readonly status: "completed";
  readonly summary: string;
  readonly stepsUsed: number;
}

/** 装配 `delegate_task` 工具所需的运行时依赖与策略配置。 */
export interface CreateDelegateTaskToolOptions {
  readonly agents: Pick<AgentManager, "createSubagent" | "releaseSubagent">;
  readonly runtime: LlmRuntime;
  readonly toolRegistry: ToolRegistry;
  readonly approvalService: ApprovalService;
  /** 当上下文未透传 `parentModelConfig` 时的兜底模型配置供应者。 */
  readonly fallbackConfig: () => ModelConfig;
  /** 可选覆盖内置角色的系统提示词、模型路由或步数上限。 */
  readonly profiles?: Partial<Record<SubagentProfile, Partial<SubagentProfileDefinition>>>;
  /** 子 Agent 单 Turn 默认最大步数上限，默认读取 `localConfig.subagents.maxSteps`。 */
  readonly maxSteps?: number;
  /** 最大嵌套委托深度，默认读取 `localConfig.subagents.maxDepth`。 */
  readonly maxDepth?: number;
}

/** 预置的 `explore` 与 `general` 子 Agent 角色 Profile。 */
export const SUBAGENT_PROFILES: Readonly<Record<SubagentProfile, SubagentProfileDefinition>> = Object.freeze({
  explore: Object.freeze({
    name: "explore",
    systemPrompt:
      "你是一个只读探索型子 Agent。请仅使用可用只读工具收集信息、定位问题并向父 Agent 返回简洁、准确、结构化的结论，不要尝试修改任何外部状态。",
    filterTool: (tool: RegisteredTool) =>
      tool.name !== DELEGATE_TASK_TOOL_NAME
      && tool.governance.sideEffect === "read-only"
      && tool.governance.approvalPolicy === "allow",
  }),
  general: Object.freeze({
    name: "general",
    systemPrompt:
      "你是一个通用执行型子 Agent。请在独立上下文中完成父 Agent 委派的具体任务，必要时调用可用工具（写操作将照常触发用户审批），并在完成后向父 Agent 返回清晰结果摘要。",
    filterTool: (tool: RegisteredTool) => tool.name !== DELEGATE_TASK_TOOL_NAME,
  }),
});

/**
 * 解析子会话生效的模型配置：默认继承父会话当前生效配置；
 * 当角色覆盖改变了 `provider` 或 `model` 且未显式声明 `reasoningEffort` 时，自动清除继承自父会话的 `reasoningEffort`；
 * 当角色覆盖改变了 `provider` 且未显式声明 `endpointId` 时，清除旧 `endpointId`；并保留 `timeouts`。
 * @param parentConfig - 父会话当前步生效的模型配置。
 * @param override - 子角色可选的模型覆盖配置。
 * @returns 独立可安全传入 `LlmRuntime` 的子会话模型配置。
 */
export function resolveChildModelConfig(
  parentConfig: ModelConfig,
  override?: SubagentModelOverride,
): ModelConfig {
  if (!override) {
    return {
      ...parentConfig,
      ...(parentConfig.params ? { params: { ...parentConfig.params } } : {}),
      ...(parentConfig.timeouts ? { timeouts: { ...parentConfig.timeouts } } : {}),
    };
  }

  const provider = override.provider ?? parentConfig.provider;
  const model = override.model ?? parentConfig.model;
  const providerChanged = provider !== parentConfig.provider;
  const routeChanged = providerChanged || model !== parentConfig.model;
  const endpointId = override.endpointId !== undefined
    ? override.endpointId
    : providerChanged
      ? undefined
      : parentConfig.endpointId;
  const timeouts = override.timeouts ?? parentConfig.timeouts;

  const mergedParams: Record<string, unknown> = {
    ...(parentConfig.params ?? {}),
    ...(override.params ?? {}),
  };
  // 不同模型/提供商支持的 reasoningEffort 枚举可能不兼容，路由变化且角色未显式指定时清除旧档位。
  if (routeChanged && override.params?.reasoningEffort === undefined) {
    delete mergedParams.reasoningEffort;
  }

  const hasParams = Object.keys(mergedParams).length > 0;
  return {
    ...(endpointId !== undefined ? { endpointId } : {}),
    provider,
    model,
    ...(hasParams ? { params: mergedParams as ModelConfig["params"] } : {}),
    ...(timeouts !== undefined ? { timeouts: { ...timeouts } } : {}),
  };
}

/**
 * 计算并校验子会话的单调递增委托深度。
 * @param parentHeader - 父会话元数据头。
 * @param maxDepth - 允许的最大嵌套深度，默认为 `localConfig.subagents.maxDepth`（1）。
 * @returns 合法的子会话 `delegationDepth`（等于父深度加 1）。
 * @throws 当子深度超过 `maxDepth` 时抛出 `HarnessError("DEPTH_EXCEEDED")`。
 */
export function resolveChildDepth(
  parentHeader: SessionHeader,
  maxDepth: number = localConfig.subagents.maxDepth,
): number {
  const parentDepth = isSubagentSessionHeader(parentHeader) ? parentHeader.delegationDepth : 0;
  const nextDepth = parentDepth + 1;
  if (nextDepth > maxDepth) {
    throw new HarnessError("子 Agent 嵌套深度超过上限。", "SubagentDepthError", "DEPTH_EXCEEDED");
  }
  return nextDepth;
}

function buildFailureMeta(
  subagentSessionId: string,
  profile: SubagentProfile,
  title: string,
  status: string,
  reason: string,
): ToolJson {
  return { subagentSessionId, profile, title, status, reason };
}

const delegateTaskInputSchema = z.strictObject({
  profile: z.enum(["explore", "general"]),
  title: z.string().min(1),
  prompt: z.string().min(1),
});

const delegateTaskOutputSchema = z.strictObject({
  subagentSessionId: z.string().min(1),
  profile: z.enum(["explore", "general"]),
  title: z.string().min(1),
  status: z.literal("completed"),
  summary: z.string().min(1),
  stepsUsed: z.number().int().min(0),
});

/**
 * 创建内置协作式同步委托工具 `delegate_task`。
 * 每次调用均在独立持久化一次性子会话中以干净上下文运行单个 Turn，支持并行重叠派发与父取消级联中止，并在退出前释放子写句柄。
 * @param options - 管理器、模型运行时、工具注册表、审批服务与可选策略配置。
 * @returns 可注册到 `ToolRegistry` 的 `delegate_task` 工具。
 */
export function createDelegateTaskTool(options: CreateDelegateTaskToolOptions): RegisteredTool {
  const defaultMaxSteps = options.maxSteps ?? localConfig.subagents.maxSteps;
  const maxDepth = options.maxDepth ?? localConfig.subagents.maxDepth;

  return defineLocalTool({
    name: DELEGATE_TASK_TOOL_NAME,
    version: "1.0.0",
    description:
      "在隔离的持久化子会话中委派一次性子 Agent 任务（支持 explore 只读探索与 general 通用执行），等待其完成并返回结构化摘要。",
    sideEffect: "unknown",
    approvalPolicy: "allow",
    cancellationGuarantee: "cooperative-exit",
    timeoutMs: undefined,
    isConcurrencySafe: () => true,
    input: delegateTaskInputSchema,
    output: defineLocalToolOutput({
      schema: delegateTaskOutputSchema,
      render: (_args, value) => [{ type: "text", text: value.summary }],
      presentationMeta: (_args, value) => ({
        subagentSessionId: value.subagentSessionId,
        profile: value.profile,
        title: value.title,
        status: value.status,
        stepsUsed: value.stepsUsed,
      }),
    }),
    handler: async (args, signal, context): Promise<DelegateTaskResult> => {
      const title = args.title.trim();
      const prompt = args.prompt.trim();
      if (!title || !prompt) {
        throw new HarnessError("委托标题与任务提示词不能为空。", "SubagentInputError", "INVALID_SUBAGENT_INPUT");
      }
      if (signal.aborted) {
        throw new HarnessError("父任务已取消，子 Agent 未启动。", "SubagentAbortedError", "ABORTED");
      }
      const parentSession = context?.session;
      if (!parentSession) {
        throw new HarnessError("缺少父会话上下文，无法创建子 Agent。", "SubagentContextError", "MISSING_PARENT_SESSION");
      }

      const delegationDepth = resolveChildDepth(parentSession.header, maxDepth);
      const baseProfile = SUBAGENT_PROFILES[args.profile];
      const overrideProfile = options.profiles?.[args.profile];
      const profileDef: SubagentProfileDefinition = {
        ...baseProfile,
        ...(overrideProfile ?? {}),
        name: args.profile,
      };

      const childRegistry = options.toolRegistry.filter(profileDef.filterTool);
      const parentConfig = context.parentModelConfig ?? options.fallbackConfig();
      const childModelConfig = resolveChildModelConfig(parentConfig, profileDef.modelOverride);

      const childRunTurn = createModelTurnDriver({
        runtime: options.runtime,
        toolRegistry: childRegistry,
        approvalService: options.approvalService,
        config: () => childModelConfig,
        systemPrompt: () => profileDef.systemPrompt,
        maxSteps: profileDef.maxSteps ?? defaultMaxSteps,
      });

      const subagentSessionId = randomUUID();
      const childHeader: SubagentSessionHeader = {
        sessionId: subagentSessionId,
        createdAt: Date.now(),
        kind: "subagent",
        parentSessionId: parentSession.header.sessionId,
        parentCallId: context.callId ?? randomUUID(),
        agentProfile: args.profile,
        title,
        delegationDepth,
      };

      const childAgent = await options.agents.createSubagent(childHeader, childRunTurn);
      try {
        // 创建与取消之间可能存在竞态：创建后立即复查父取消信号，避免启动孤儿子 Turn。
        if (signal.aborted) {
          childAgent.beginStop();
          throw new HarnessError("父任务已取消，子 Agent 已中止。", "SubagentAbortedError", "ABORTED", {
            meta: buildFailureMeta(subagentSessionId, args.profile, title, "aborted", "父任务已取消"),
          });
        }

        const onAbort = (): void => {
          childAgent.beginStop();
        };
        signal.addEventListener("abort", onAbort, { once: true });
        try {
          try {
            await childAgent.prompt({
              requestId: randomUUID(),
              content: [{ type: "text", text: prompt }],
            });
          } catch (error) {
            if (signal.aborted || (error instanceof AgentError && error.code === "agent_closed")) {
              throw new HarnessError("父任务已取消，子 Agent 已中止。", "SubagentAbortedError", "ABORTED", {
                meta: buildFailureMeta(subagentSessionId, args.profile, title, "aborted", "父任务已取消"),
              });
            }
            throw error;
          }
          await childAgent.waitForIdle();
        } finally {
          signal.removeEventListener("abort", onAbort);
        }

        const events = childAgent.session.snapshot().events;
        const stepsUsed = events.filter((event) => event.type === "step/start").length;
        const turnEnd = events.findLast((event) => event.type === "turn/end");

        if (signal.aborted || turnEnd?.data.reason.kind === "aborted") {
          throw new HarnessError("父任务已取消，子 Agent 已中止。", "SubagentAbortedError", "ABORTED", {
            meta: buildFailureMeta(subagentSessionId, args.profile, title, "aborted", "父任务已取消"),
          });
        }

        if (!turnEnd) {
          throw new HarnessError("子 Agent 未产生终态事件。", "SubagentFailedError", "SUBAGENT_UNSETTLED", {
            meta: buildFailureMeta(subagentSessionId, args.profile, title, "failed", "子 Agent 未正常结算"),
          });
        }

        const reason = turnEnd.data.reason;
        if (reason.kind === "completed") {
          let extractedText = "";
          for (let i = events.length - 1; i >= 0; i--) {
            const event = events[i]!;
            if (event.type !== "assistant/message") continue;
            const candidate = event.data.message.content
              .flatMap((part) => (part.type === "text" ? [part.text] : []))
              .join("")
              .trim();
            if (candidate.length > 0) {
              extractedText = candidate;
              break;
            }
          }
          const summary = extractedText.length > 0 ? extractedText : EMPTY_SUMMARY_FALLBACK;
          return {
            subagentSessionId,
            profile: args.profile,
            title,
            status: "completed",
            summary,
            stepsUsed,
          };
        }

        if (reason.kind === "blocked") {
          const detail = "子 Agent 因工具审批被拒绝或调用受阻而终止。";
          throw new HarnessError(detail, "SubagentBlockedError", "SUBAGENT_BLOCKED", {
            meta: buildFailureMeta(subagentSessionId, args.profile, title, "blocked", detail),
          });
        }

        if (reason.kind === "max-tokens") {
          const detail = "子 Agent 输出触发最大令牌数限制而截断。";
          throw new HarnessError(detail, "SubagentTruncatedError", "SUBAGENT_MAX_TOKENS", {
            meta: buildFailureMeta(subagentSessionId, args.profile, title, "truncated", detail),
          });
        }

        if (reason.kind === "error") {
          const detail = reason.error.message || "子 Agent 执行失败。";
          const code = reason.error.code === "MAX_STEPS" ? "SUBAGENT_MAX_STEPS" : "SUBAGENT_FAILED";
          throw new HarnessError(detail, "SubagentFailedError", code, {
            meta: buildFailureMeta(subagentSessionId, args.profile, title, "failed", detail),
          });
        }

        const fallbackReason = "子 Agent 意外中断。";
        throw new HarnessError(fallbackReason, "SubagentInterruptedError", "SUBAGENT_INTERRUPTED", {
          meta: buildFailureMeta(subagentSessionId, args.profile, title, "interrupted", fallbackReason),
        });
      } finally {
        await options.agents.releaseSubagent(subagentSessionId, childAgent);
      }
    },
  });
}
