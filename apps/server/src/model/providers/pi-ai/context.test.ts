import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import type { ModelInput } from "../../adapter.ts";
import { toPiContext } from "./context.ts";

describe("pi-ai/context toPiContext", () => {
  it("映射 systemPrompt、user 消息与空/非空 tools 定义", () => {
    const emptyToolsInput: ModelInput = {
      systemPrompt: "你是严谨的代码助手",
      messages: [{ role: "user", text: "你好" }],
      tools: [],
    };
    const emptyResult = toPiContext(emptyToolsInput);
    assert.equal(emptyResult.systemPrompt, "你是严谨的代码助手");
    assert.equal(emptyResult.tools, undefined);
    assert.deepEqual(emptyResult.messages, [
      { role: "user", content: "你好", timestamp: 0 },
    ]);

    const withToolsInput: ModelInput = {
      systemPrompt: "system",
      messages: [{ role: "user", text: "读取文件" }],
      tools: [
        {
          name: "read_file",
          description: "读取指定路径文件",
          inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
        },
        {
          name: "ping",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    };
    const withTools = toPiContext(withToolsInput);
    assert.equal(withTools.tools?.length, 2);
    assert.deepEqual(withTools.tools?.[0], {
      name: "read_file",
      description: "读取指定路径文件",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    });
    assert.equal(withTools.tools?.[1]?.description, "");
  });

  it("转换 assistant 的 reasoning、text 与 toolCalls，省略空 reasoning 和有其他块时的空 text，并将非对象/畸形 JSON 参数兜底为空对象", () => {
    const input: ModelInput = {
      systemPrompt: "",
      tools: [],
      messages: [
        {
          role: "assistant",
          reasoning: "先分析需求",
          text: "",
          toolCalls: [
            { callId: "c1", name: "search", arguments: '{"query":"pi-ai"}' },
            { callId: "c2", name: "bad_json", arguments: "{not-json" },
            { callId: "c3", name: "array_args", arguments: "[1,2,3]" },
            { callId: "c4", name: "null_args", arguments: "null" },
            { callId: "c5", name: "primitive_args", arguments: '"hello"' },
          ],
        },
        {
          role: "assistant",
          reasoning: "",
          text: "最终答复",
        },
        {
          role: "assistant",
          text: "",
        },
      ],
    };

    const result = toPiContext(input);
    assert.equal(result.messages.length, 3);

    const first = result.messages[0] as AssistantMessage;
    assert.equal(first.role, "assistant");
    assert.equal(first.api, "mharness-foreign");
    assert.equal(first.provider, "mharness");
    assert.equal(first.model, "foreign");
    assert.equal(first.stopReason, "toolUse");
    assert.deepEqual(first.usage, {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    });
    assert.deepEqual(first.content, [
      { type: "thinking", thinking: "先分析需求" },
      { type: "toolCall", id: "c1", name: "search", arguments: { query: "pi-ai" } },
      { type: "toolCall", id: "c2", name: "bad_json", arguments: {} },
      { type: "toolCall", id: "c3", name: "array_args", arguments: {} },
      { type: "toolCall", id: "c4", name: "null_args", arguments: {} },
      { type: "toolCall", id: "c5", name: "primitive_args", arguments: {} },
    ]);

    const second = result.messages[1] as AssistantMessage;
    assert.equal(second.stopReason, "stop");
    assert.deepEqual(second.content, [{ type: "text", text: "最终答复" }]);

    const third = result.messages[2] as AssistantMessage;
    assert.deepEqual(third.content, [{ type: "text", text: "" }]);
  });

  it("tool 消息从前置 assistant.toolCalls 回查 toolName，缺省兜底 unknown，空文本兜底 (no output)", () => {
    const input: ModelInput = {
      systemPrompt: "",
      tools: [],
      messages: [
        {
          role: "assistant",
          text: "",
          toolCalls: [{ callId: "call-read", name: "read_file", arguments: '{"path":"a.ts"}' }],
        },
        { role: "tool", callId: "call-read", text: "" },
        { role: "tool", callId: "call-orphan", text: "孤立结果" },
      ],
    };

    const result = toPiContext(input);
    const matched = result.messages[1] as ToolResultMessage;
    assert.equal(matched.role, "toolResult");
    assert.equal(matched.toolCallId, "call-read");
    assert.equal(matched.toolName, "read_file");
    assert.deepEqual(matched.content, [{ type: "text", text: "(no output)" }]);
    assert.equal(matched.isError, false);

    const orphan = result.messages[2] as ToolResultMessage;
    assert.equal(orphan.role, "toolResult");
    assert.equal(orphan.toolCallId, "call-orphan");
    assert.equal(orphan.toolName, "unknown");
    assert.deepEqual(orphan.content, [{ type: "text", text: "孤立结果" }]);
  });

  it("按 FIFO 顺序确定性重映射同 Step 与跨 Step 重复 callId，遇到已占用后缀时顺延递增且不修改原输入", () => {
    const input: ModelInput = {
      systemPrompt: "sys",
      tools: [],
      messages: [
        // 先故意占用 call-1__dup_2，验证冲突顺延
        {
          role: "assistant",
          text: "",
          toolCalls: [
            { callId: "call-1__dup_2", name: "pre_occupied", arguments: "{}" },
            { callId: "call-1", name: "first_tool", arguments: '{"n":1}' },
            { callId: "call-1", name: "second_tool", arguments: '{"n":2}' },
          ],
        },
        { role: "tool", callId: "call-1__dup_2", text: "res-occupied" },
        { role: "tool", callId: "call-1", text: "res-1" },
        { role: "tool", callId: "call-1", text: "res-2" },
        {
          role: "assistant",
          text: "",
          toolCalls: [{ callId: "call-1", name: "third_tool", arguments: '{"n":3}' }],
        },
        { role: "tool", callId: "call-1", text: "res-3" },
      ],
    };
    const snapshotBefore = structuredClone(input);

    const result = toPiContext(input);

    const step1 = result.messages[0] as AssistantMessage;
    assert.deepEqual(
      step1.content.map((block) => (block.type === "toolCall" ? [block.id, block.name] : [])),
      [
        ["call-1__dup_2", "pre_occupied"],
        ["call-1", "first_tool"],
        ["call-1__dup_3", "second_tool"],
      ],
    );

    const resOccupied = result.messages[1] as ToolResultMessage;
    const res1 = result.messages[2] as ToolResultMessage;
    const res2 = result.messages[3] as ToolResultMessage;
    assert.equal(resOccupied.toolCallId, "call-1__dup_2");
    assert.equal(resOccupied.toolName, "pre_occupied");
    assert.equal(res1.toolCallId, "call-1");
    assert.equal(res1.toolName, "first_tool");
    assert.equal(res2.toolCallId, "call-1__dup_3");
    assert.equal(res2.toolName, "second_tool");

    const step2 = result.messages[4] as AssistantMessage;
    assert.deepEqual(
      step2.content.map((block) => (block.type === "toolCall" ? [block.id, block.name] : [])),
      [["call-1__dup_4", "third_tool"]],
    );

    const res3 = result.messages[5] as ToolResultMessage;
    assert.equal(res3.toolCallId, "call-1__dup_4");
    assert.equal(res3.toolName, "third_tool");

    assert.deepEqual(input, snapshotBefore);
  });

  it("回归：上一 Step 残留未消费调用不污染下一 Step 重复 callId；队列耗尽后回退 lastCallMap", () => {
    const input: ModelInput = {
      systemPrompt: "sys",
      tools: [],
      messages: [
        // Step 1 有未消费的 call-1（异常历史，无 tool 结果）
        {
          role: "assistant",
          text: "",
          toolCalls: [{ callId: "call-1", name: "stale_tool", arguments: "{}" }],
        },
        // Step 2 再次使用 call-1 并收到两条相同 callId 的 tool 结果
        {
          role: "assistant",
          text: "",
          toolCalls: [{ callId: "call-1", name: "fresh_tool", arguments: "{}" }],
        },
        { role: "tool", callId: "call-1", text: "fresh-res-1" },
        { role: "tool", callId: "call-1", text: "fresh-res-2" },
      ],
    };

    const result = toPiContext(input);
    const step2 = result.messages[1] as AssistantMessage;
    assert.deepEqual(
      step2.content.map((b) => (b.type === "toolCall" ? [b.id, b.name] : [])),
      [["call-1__dup_2", "fresh_tool"]],
    );

    const res1 = result.messages[2] as ToolResultMessage;
    const res2 = result.messages[3] as ToolResultMessage;
    // 不应误匹配到 Step 1 的 call-1 / stale_tool
    assert.equal(res1.toolCallId, "call-1__dup_2");
    assert.equal(res1.toolName, "fresh_tool");
    // 队列耗尽后回退 lastCallMap，仍指向 Step 2 的 call-1__dup_2 / fresh_tool
    assert.equal(res2.toolCallId, "call-1__dup_2");
    assert.equal(res2.toolName, "fresh_tool");
  });
});
