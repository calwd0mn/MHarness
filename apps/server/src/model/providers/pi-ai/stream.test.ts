import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AssistantMessage, AssistantMessageEvent, Usage as PiUsage } from "@earendil-works/pi-ai";
import { BlockAssembler, StreamProtocolValidator } from "../../../agent/assistant-stream.ts";
import { LlmError, type ModelAdapter, type StreamChunk } from "../../adapter.ts";
import { LlmRuntime } from "../../runtime.ts";
import { classifyPiAiError, isRemoteStreamEvent, mapStopReason, toStreamChunks } from "./stream.ts";

function makeUsage(input = 10, output = 5): PiUsage {
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + output,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function makeMessage(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    api: "openai-completions",
    provider: "custom",
    model: "m1",
    usage: makeUsage(),
    stopReason: "stop",
    timestamp: 0,
    ...overrides,
  };
}

async function* asStream(events: readonly AssistantMessageEvent[]): AsyncGenerator<AssistantMessageEvent> {
  for (const event of events) {
    yield event;
  }
}

async function collectChunks(iterable: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const result: StreamChunk[] = [];
  for await (const chunk of iterable) {
    result.push(chunk);
  }
  return result;
}

describe("pi-ai/stream", () => {
  it("isRemoteStreamEvent 排除本地 start 事件并识别远端事件", () => {
    const partial = makeMessage({ content: [] });
    assert.equal(isRemoteStreamEvent({ type: "start", partial }), false);
    assert.equal(isRemoteStreamEvent({ type: "text_start", contentIndex: 0, partial }), true);
    assert.equal(isRemoteStreamEvent({ type: "done", reason: "stop", message: makeMessage() }), true);
  });

  it("翻译文本、推理与工具调用交错流，先交付 usage 再交付 finish，并满足流协议", async () => {
    const partialThinking = makeMessage({ content: [{ type: "thinking", thinking: "" }] });
    const partialText = makeMessage({ content: [{ type: "thinking", thinking: "思考" }, { type: "text", text: "" }] });
    const partialTool = makeMessage({
      content: [
        { type: "thinking", thinking: "思考" },
        { type: "text", text: "调用工具" },
        { type: "toolCall", id: "call-1", name: "read_file", arguments: {} },
      ],
    });
    const finalMessage = makeMessage({
      content: [
        { type: "thinking", thinking: "思考" },
        { type: "text", text: "调用工具" },
        { type: "toolCall", id: "call-1", name: "read_file", arguments: { path: "a.ts" } },
      ],
      stopReason: "toolUse",
      usage: makeUsage(120, 45),
    });

    const events: AssistantMessageEvent[] = [
      { type: "start", partial: makeMessage({ content: [] }) },
      { type: "thinking_start", contentIndex: 0, partial: partialThinking },
      { type: "thinking_delta", contentIndex: 0, delta: "思考", partial: partialThinking },
      { type: "thinking_end", contentIndex: 0, content: "思考", partial: partialThinking },
      { type: "text_start", contentIndex: 1, partial: partialText },
      { type: "text_delta", contentIndex: 1, delta: "调用工具", partial: partialText },
      { type: "text_end", contentIndex: 1, content: "调用工具", partial: partialText },
      { type: "toolcall_start", contentIndex: 2, partial: partialTool },
      { type: "toolcall_delta", contentIndex: 2, delta: '{"path":', partial: partialTool },
      { type: "toolcall_delta", contentIndex: 2, delta: '"a.ts"}', partial: partialTool },
      {
        type: "toolcall_end",
        contentIndex: 2,
        toolCall: { type: "toolCall", id: "call-1", name: "read_file", arguments: { path: "a.ts" } },
        partial: finalMessage,
      },
      { type: "done", reason: "toolUse", message: finalMessage },
    ];

    const chunks = await collectChunks(toStreamChunks(asStream(events), 8192));
    assert.equal(chunks.at(-2)?.type, "usage");
    assert.deepEqual(chunks.at(-2), { type: "usage", usage: { inputTokens: 120, outputTokens: 45 } });
    assert.deepEqual(chunks.at(-1), { type: "finish", reason: { kind: "tool-calls" } });

    const assembler = new BlockAssembler();
    const validator = new StreamProtocolValidator();
    for (const chunk of chunks) {
      if (validator.validate(chunk) === "accept") assembler.push(chunk);
    }
    assert.equal(assembler.completeTools, true);
    assert.deepEqual(assembler.usage, { inputTokens: 120, outputTokens: 45 });
    assert.deepEqual(assembler.finish, { kind: "tool-calls" });
    assert.deepEqual(assembler.content, [
      { type: "reasoning", text: "思考" },
      { type: "text", text: "调用工具" },
      { type: "tool-call", id: "call-1", name: "read_file", arguments: '{"path":"a.ts"}' },
    ]);
  });

  it("在 id 或 name 晚到时先缓冲 toolcall_delta，就绪或 toolcall_end 时补发；空参数工具调用正常闭合通过协议校验", async () => {
    const emptyToolPartial = makeMessage({
      content: [{ type: "toolCall", id: "", name: "", arguments: {} }],
    });
    const readyToolPartial = makeMessage({
      content: [{ type: "toolCall", id: "call-late", name: "late_tool", arguments: {} }],
    });
    const emptyArgsPartial = makeMessage({
      content: [
        { type: "toolCall", id: "call-late", name: "late_tool", arguments: { x: 1 } },
        { type: "toolCall", id: "call-empty", name: "ping", arguments: {} },
      ],
    });
    const finalMessage = makeMessage({
      content: [
        { type: "toolCall", id: "call-late", name: "late_tool", arguments: { x: 1 } },
        { type: "toolCall", id: "call-empty", name: "ping", arguments: {} },
      ],
      stopReason: "toolUse",
    });

    const events: AssistantMessageEvent[] = [
      { type: "toolcall_start", contentIndex: 0, partial: emptyToolPartial },
      { type: "toolcall_delta", contentIndex: 0, delta: '{"x":', partial: emptyToolPartial },
      { type: "toolcall_delta", contentIndex: 0, delta: "1}", partial: readyToolPartial },
      {
        type: "toolcall_end",
        contentIndex: 0,
        toolCall: { type: "toolCall", id: "call-late", name: "late_tool", arguments: { x: 1 } },
        partial: finalMessage,
      },
      { type: "toolcall_start", contentIndex: 1, partial: emptyArgsPartial },
      {
        type: "toolcall_end",
        contentIndex: 1,
        toolCall: {
          type: "toolCall",
          id: "call-empty",
          name: "ping",
          arguments: undefined as unknown as Record<string, unknown>,
        },
        partial: finalMessage,
      },
      { type: "done", reason: "toolUse", message: finalMessage },
    ];

    const chunks = await collectChunks(toStreamChunks(asStream(events)));
    const assembler = new BlockAssembler();
    const validator = new StreamProtocolValidator();
    for (const chunk of chunks) {
      if (validator.validate(chunk) === "accept") assembler.push(chunk);
    }
    assert.equal(assembler.completeTools, true);
    assert.deepEqual(assembler.content, [
      { type: "tool-call", id: "call-late", name: "late_tool", arguments: '{"x":1}' },
      { type: "tool-call", id: "call-empty", name: "ping", arguments: "{}" },
    ]);
  });

  it("仅在 usage.input 与 usage.output 均为非负安全整数时产出 usage 分片", async () => {
    const invalidUsageMsg = makeMessage({
      usage: makeUsage(Number.NaN, -1),
      stopReason: "length",
    });
    const chunks = await collectChunks(
      toStreamChunks(asStream([{ type: "done", reason: "length", message: invalidUsageMsg }])),
    );
    assert.equal(chunks.some((chunk) => chunk.type === "usage"), false);
    assert.deepEqual(chunks.at(-1), { type: "finish", reason: { kind: "max-tokens" } });

    const assembler = new BlockAssembler();
    const validator = new StreamProtocolValidator();
    for (const chunk of chunks) {
      if (validator.validate(chunk) === "accept") assembler.push(chunk);
    }
    assert.equal(assembler.usage, undefined);
    assert.deepEqual(assembler.finish, { kind: "max-tokens" });
  });

  it("空内容 stop 抛出 EMPTY_RESPONSE，上下文超限（静默超限或错误文本）抛出 CONTEXT_WINDOW_EXCEEDED", async () => {
    const emptyStop = makeMessage({ content: [], stopReason: "stop" });
    await assert.rejects(
      () => collectChunks(toStreamChunks(asStream([{ type: "done", reason: "stop", message: emptyStop }]))),
      (error: unknown) => error instanceof LlmError && error.code === "EMPTY_RESPONSE",
    );

    // 静默超限：input 超过 contextWindow
    const silentOverflow = makeMessage({
      usage: makeUsage(10_000, 10),
      stopReason: "stop",
    });
    await assert.rejects(
      () => collectChunks(toStreamChunks(asStream([{ type: "done", reason: "stop", message: silentOverflow }]), 8192)),
      (error: unknown) => error instanceof LlmError && error.code === "CONTEXT_WINDOW_EXCEEDED",
    );

    // 错误文本超限
    const errorOverflow = makeMessage({
      content: [],
      stopReason: "error",
      errorMessage: "400 This model's maximum context length is 8192 tokens. However, you requested 9000 tokens.",
    });
    await assert.rejects(
      () => collectChunks(toStreamChunks(asStream([{ type: "error", reason: "error", error: errorOverflow }]), 8192)),
      (error: unknown) => error instanceof LlmError && error.code === "CONTEXT_WINDOW_EXCEEDED" && error.cause !== undefined,
    );
  });

  it("classifyPiAiError 与 mapStopReason 正确归类各类错误并在经 LlmRuntime 时触发 onAdapterError 且不泄露原始文本", async () => {
    assert.equal(classifyPiAiError("HTTP 401 Unauthorized: bad secret sk-123"), "AUTH");
    assert.equal(classifyPiAiError("HTTP 403 Forbidden"), "AUTH");
    assert.equal(classifyPiAiError("429 Too Many Requests: rate limit exceeded"), "RATE_LIMIT");
    assert.equal(classifyPiAiError("Request timed out after 30s"), "TIMEOUT");
    assert.equal(classifyPiAiError("terminated"), "TRANSPORT");
    assert.equal(classifyPiAiError("read ECONNRESET"), "TRANSPORT");
    assert.equal(classifyPiAiError("Stream ended before message_stop"), "TRANSPORT");
    assert.equal(classifyPiAiError("Premature close"), "TRANSPORT");
    assert.equal(classifyPiAiError("some obscure provider failure"), "UNKNOWN");

    assert.equal(mapStopReason(makeMessage({ stopReason: "pending" })).kind, "error");
    assert.equal(mapStopReason(makeMessage({ stopReason: "deferred" })).kind, "error");

    const secretText = "401 Unauthorized for secret-token-xyz";
    const errorEvent: AssistantMessageEvent = {
      type: "error",
      reason: "error",
      error: makeMessage({ content: [], stopReason: "error", errorMessage: secretText }),
    };

    let observedAdapterError: unknown;
    const adapter: ModelAdapter = {
      generate() {
        return toStreamChunks(asStream([errorEvent]));
      },
    };
    const runtime = new LlmRuntime({ test: adapter });
    const prepared = runtime.prepare({ provider: "test", model: "m1" });
    const chunks = await collectChunks(
      prepared.generate(
        { systemPrompt: "", messages: [], tools: [] },
        new AbortController().signal,
        {
          onAdapterError: (error) => {
            observedAdapterError = error;
          },
        },
      ),
    );

    assert.ok(observedAdapterError instanceof LlmError);
    assert.equal(observedAdapterError.code, "AUTH");
    assert.match(String(observedAdapterError.cause), /secret-token-xyz/);

    const finish = chunks.at(-1);
    assert.equal(finish?.type, "finish");
    assert.equal(finish.reason.kind, "error");
    assert.equal(finish.reason.failure.code, "AUTH");
    assert.equal(finish.reason.failure.message.includes("secret-token-xyz"), false);
  });

  it("aborted 事件或 callerSignal 已中止时抛出 ABORTED；流无终态事件提前结束抛出 STREAM_CLOSED", async () => {
    const abortedMsg = makeMessage({ content: [], stopReason: "aborted", errorMessage: "cancelled" });
    await assert.rejects(
      () => collectChunks(toStreamChunks(asStream([{ type: "error", reason: "aborted", error: abortedMsg }]))),
      (error: unknown) => error instanceof LlmError && error.code === "ABORTED",
    );

    const caller = new AbortController();
    caller.abort();
    const errorMsg = makeMessage({ content: [], stopReason: "error", errorMessage: "terminated" });
    await assert.rejects(
      () => collectChunks(toStreamChunks(asStream([{ type: "error", reason: "error", error: errorMsg }]), undefined, caller.signal)),
      (error: unknown) => error instanceof LlmError && error.code === "ABORTED",
    );

    await assert.rejects(
      () => collectChunks(toStreamChunks(asStream([{ type: "start", partial: makeMessage({ content: [] }) }]))),
      (error: unknown) => error instanceof LlmError && error.code === "STREAM_CLOSED",
    );
  });

  it("回归：toolcall_end 补发缓冲 delta；length 且 output === 0 判定超限", async () => {
    const emptyMetaPartial = makeMessage({
      content: [{ type: "toolCall", id: "", name: "", arguments: {} }],
    });
    const finalToolMsg = makeMessage({
      content: [{ type: "toolCall", id: "call-end", name: "end_tool", arguments: { a: 1 } }],
      stopReason: "toolUse",
    });
    const chunks = await collectChunks(
      toStreamChunks(
        asStream([
          { type: "toolcall_start", contentIndex: 0, partial: emptyMetaPartial },
          { type: "toolcall_delta", contentIndex: 0, delta: '{"a":', partial: emptyMetaPartial },
          { type: "toolcall_delta", contentIndex: 0, delta: "1}", partial: emptyMetaPartial },
          {
            type: "toolcall_end",
            contentIndex: 0,
            toolCall: { type: "toolCall", id: "call-end", name: "end_tool", arguments: { a: 1 } },
            partial: finalToolMsg,
          },
          { type: "done", reason: "toolUse", message: finalToolMsg },
        ]),
      ),
    );
    const toolDelta = chunks.find((chunk) => chunk.type === "tool-call-delta");
    assert.deepEqual(toolDelta, {
      type: "tool-call-delta",
      index: 0,
      id: "call-end",
      name: "end_tool",
      argumentsDelta: '{"a":1}',
    });
    const assembler = new BlockAssembler();
    const validator = new StreamProtocolValidator();
    for (const chunk of chunks) if (validator.validate(chunk) === "accept") assembler.push(chunk);
    assert.equal(assembler.completeTools, true);

    // length + output === 0 且 input > contextWindow 判定上下文超限
    const zeroOutLength = makeMessage({
      content: [],
      usage: makeUsage(9_000, 0),
      stopReason: "length",
    });
    await assert.rejects(
      () => collectChunks(toStreamChunks(asStream([{ type: "done", reason: "length", message: zeroOutLength }]), 8_192)),
      (error: unknown) => error instanceof LlmError && error.code === "CONTEXT_WINDOW_EXCEEDED",
    );
  });

  it("回归：预取消 callerSignal 与 error/失败终态不交付假零用量，异常 error stopReason 强制抛 UNKNOWN", async () => {
    // 1. 预取消 callerSignal 在 done 时直接抛 ABORTED，不先产出 usage
    const caller = new AbortController();
    caller.abort();
    const yieldedOnAborted: StreamChunk[] = [];
    await assert.rejects(
      async () => {
        for await (const chunk of toStreamChunks(
          asStream([{ type: "done", reason: "stop", message: makeMessage({ usage: makeUsage(50, 20) }) }]),
          undefined,
          caller.signal,
        )) {
          yieldedOnAborted.push(chunk);
        }
      },
      (error: unknown) => error instanceof LlmError && error.code === "ABORTED",
    );
    assert.equal(yieldedOnAborted.some((c) => c.type === "usage"), false);

    // 2. error 事件带默认 0/0 用量时不发假零用量
    const yieldedOnError: StreamChunk[] = [];
    await assert.rejects(
      async () => {
        for await (const chunk of toStreamChunks(
          asStream([
            {
              type: "error",
              reason: "error",
              error: makeMessage({ content: [], usage: makeUsage(0, 0), stopReason: "error", errorMessage: "boom" }),
            },
          ]),
        )) {
          yieldedOnError.push(chunk);
        }
      },
      (error: unknown) => error instanceof LlmError && error.code === "UNKNOWN",
    );
    assert.equal(yieldedOnError.some((c) => c.type === "usage"), false);

    // 3. done 空响应且 0/0 用量时不发假零用量；静默超限有真实非零用量时保留真实用量
    const yieldedOnEmpty: StreamChunk[] = [];
    await assert.rejects(
      async () => {
        for await (const chunk of toStreamChunks(
          asStream([{ type: "done", reason: "stop", message: makeMessage({ content: [], usage: makeUsage(0, 0), stopReason: "stop" }) }]),
        )) {
          yieldedOnEmpty.push(chunk);
        }
      },
      (error: unknown) => error instanceof LlmError && error.code === "EMPTY_RESPONSE",
    );
    assert.equal(yieldedOnEmpty.some((c) => c.type === "usage"), false);

    const yieldedOnSilentOverflow: StreamChunk[] = [];
    await assert.rejects(
      async () => {
        for await (const chunk of toStreamChunks(
          asStream([{ type: "done", reason: "stop", message: makeMessage({ usage: makeUsage(10_000, 10), stopReason: "stop" }) }]),
          8_192,
        )) {
          yieldedOnSilentOverflow.push(chunk);
        }
      },
      (error: unknown) => error instanceof LlmError && error.code === "CONTEXT_WINDOW_EXCEEDED",
    );
    assert.deepEqual(yieldedOnSilentOverflow, [{ type: "usage", usage: { inputTokens: 10_000, outputTokens: 10 } }]);

    // 4. error 事件带异常 stopReason: "stop" 时强制抛 UNKNOWN 而非当成功 finish
    await assert.rejects(
      () => collectChunks(
        toStreamChunks(
          asStream([
            {
              type: "error",
              reason: "error",
              error: makeMessage({ content: [{ type: "text", text: "partial" }], usage: makeUsage(0, 0), stopReason: "stop" }),
            },
          ]),
        ),
      ),
      (error: unknown) => error instanceof LlmError && error.code === "UNKNOWN",
    );
  });

  it("回归：classifyPiAiError 优先归类 RATE_LIMIT、收紧 AUTH 匹配并补全 ETIMEDOUT/ENOTFOUND/EPIPE/EAI_AGAIN", () => {
    assert.equal(classifyPiAiError("429 rate limit exceeded, retry after 401 seconds"), "RATE_LIMIT");
    assert.equal(classifyPiAiError("Too Many Requests"), "RATE_LIMIT");
    assert.equal(classifyPiAiError("retry after 401 seconds"), "UNKNOWN");
    assert.equal(classifyPiAiError("Invalid API key provided"), "AUTH");
    assert.equal(classifyPiAiError("Authentication failed"), "AUTH");
    assert.equal(classifyPiAiError("Access forbidden"), "AUTH");
    assert.equal(classifyPiAiError("HTTP 401 error"), "AUTH");
    assert.equal(classifyPiAiError("status 403 denied"), "AUTH");
    assert.equal(classifyPiAiError("connect ETIMEDOUT 1.2.3.4:443"), "TIMEOUT");
    assert.equal(classifyPiAiError("getaddrinfo ENOTFOUND api.example.com"), "TRANSPORT");
    assert.equal(classifyPiAiError("write EPIPE"), "TRANSPORT");
    assert.equal(classifyPiAiError("getaddrinfo EAI_AGAIN api.example.com"), "TRANSPORT");
  });
});
