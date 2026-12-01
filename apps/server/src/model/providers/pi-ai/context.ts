import type {
  AssistantMessage,
  Context as PiContext,
  ImageContent,
  Message as PiMessage,
  TextContent,
  ThinkingContent,
  Tool as PiTool,
  ToolCall,
  Usage as PiUsage,
} from "@earendil-works/pi-ai";
import { LlmError, type ModelInput } from "../../adapter.ts";

interface MappedToolCall {
  readonly mappedId: string;
  readonly toolName: string;
}

const ZERO_USAGE: PiUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function parseToolArguments(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // 历史日志中畸形 JSON 参数回退为空对象，避免在请求投影阶段中断整个会话。
  }
  return {};
}

function allocateCallId(rawId: string, usedIds: Set<string>): string {
  if (!usedIds.has(rawId)) {
    usedIds.add(rawId);
    return rawId;
  }
  let suffix = 2;
  let candidate = `${rawId}__dup_${suffix}`;
  while (usedIds.has(candidate)) {
    suffix += 1;
    candidate = `${rawId}__dup_${suffix}`;
  }
  usedIds.add(candidate);
  return candidate;
}

/**
 * 将 MHarness 统一模型输入同步投影为 pi-ai 的 `Context`。
 *
 * 历史 `assistant` 消息以 `api: "mharness-foreign"` 标记为跨厂商中性回放；
 * 同一请求内若出现同 Step 或跨 Step 重复的 `callId`，按 FIFO 队列确定性同步重映射工具调用与对应工具结果的标识，且不修改输入对象。
 * @param input - 调用方为本次生成准备的不可变模型输入。
 * @returns 可直接传递给 pi-ai `streamSimple` 的请求上下文；工具列表为空时省略 `tools`。
 */
export function toPiContext(input: ModelInput): PiContext {
  const usedIds = new Set<string>();
  const pendingCallQueues = new Map<string, MappedToolCall[]>();
  const lastCallMap = new Map<string, MappedToolCall>();
  const messages: PiMessage[] = [];

  for (const message of input.messages) {
    if (message.role === "user") {
      if (message.parts?.some((part) => part.type === "image")) {
        const content: (TextContent | ImageContent)[] = message.parts.map((part) => {
          if (part.type === "text") return { type: "text", text: part.text };
          if (!part.data) {
            throw new LlmError("PROTOCOL", {}, { cause: new Error(`图片块缺少已加载字节数据: ${part.attachment.attachmentId}`) });
          }
          return {
            type: "image",
            mimeType: part.attachment.mediaType,
            data: Buffer.from(part.data).toString("base64"),
          };
        });
        messages.push({ role: "user", content, timestamp: 0 });
      } else {
        messages.push({ role: "user", content: message.text, timestamp: 0 });
      }
      continue;
    }

    if (message.role === "assistant") {
      // 新 Step 的助手消息开始前清空上一 Step 残留的未消费调用，避免异常历史污染后续重复 callId 的配对。
      pendingCallQueues.clear();
      const content: (TextContent | ThinkingContent | ToolCall)[] = [];
      if (message.reasoning !== undefined && message.reasoning.length > 0) {
        content.push({ type: "thinking", thinking: message.reasoning });
      }
      const toolCalls = message.toolCalls ?? [];
      if (message.text.length > 0 || (content.length === 0 && toolCalls.length === 0)) {
        content.push({ type: "text", text: message.text });
      }
      for (const call of toolCalls) {
        const mappedId = allocateCallId(call.callId, usedIds);
        const mapped: MappedToolCall = { mappedId, toolName: call.name };
        const queue = pendingCallQueues.get(call.callId);
        if (queue) {
          queue.push(mapped);
        } else {
          pendingCallQueues.set(call.callId, [mapped]);
        }
        lastCallMap.set(call.callId, mapped);
        content.push({
          type: "toolCall",
          id: mappedId,
          name: call.name,
          arguments: parseToolArguments(call.arguments),
        });
      }

      const assistantMessage: AssistantMessage = {
        role: "assistant",
        content,
        api: "mharness-foreign",
        provider: "mharness",
        model: "foreign",
        usage: { ...ZERO_USAGE, cost: { ...ZERO_USAGE.cost } },
        stopReason: toolCalls.length > 0 ? "toolUse" : "stop",
        timestamp: 0,
      };
      messages.push(assistantMessage);
      continue;
    }

    const queue = pendingCallQueues.get(message.callId);
    const matched = queue?.shift() ?? lastCallMap.get(message.callId);
    messages.push({
      role: "toolResult",
      toolCallId: matched?.mappedId ?? message.callId,
      toolName: matched?.toolName ?? "unknown",
      content: [{ type: "text", text: message.text || "(no output)" }],
      isError: false,
      timestamp: 0,
    });
  }

  const tools: PiTool[] | undefined = input.tools.length > 0
    ? input.tools.map((tool) => ({
        name: tool.name,
        description: tool.description ?? "",
        // ModelTool.inputSchema 为 JSON Schema 对象，与 pi-ai 的 TypeBox TSchema 在结构上兼容。
        parameters: tool.inputSchema as PiTool["parameters"],
      }))
    : undefined;

  return {
    systemPrompt: input.systemPrompt,
    messages,
    ...(tools === undefined ? {} : { tools }),
  };
}
