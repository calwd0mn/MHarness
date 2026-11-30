import { test } from "node:test";
import assert from "node:assert/strict";
import * as contracts from "./contracts.ts";

test("队列操作严格校验编号、动作和编辑正文", () => {
  const schema = contracts.inboxActionRequestSchema;
  assert.equal(schema.safeParse({ operationId: "op", action: "edit", text: " hello " }).success, true);
  for (const input of [
    { operationId: "op", action: "edit", text: " " },
    { action: "remove" }, { operationId: "op", action: "unknown" },
    { operationId: "op", action: "remove", text: "extra" },
  ]) assert.equal(schema.safeParse(input).success, false);
});
