import { test } from "node:test";
import assert from "node:assert/strict";
import * as contracts from "./contracts.ts";
import { sessionDirectoryFrameSchema, sessionDirectoryMutationSchema } from "./directory.ts";

test("目录帧契约不包含 api-session/removed 且契约入口不导出 sessionCreationPendingSchema", () => {
  const validFrames = [
    { type: "api-session/ready" },
    { type: "api-session/error", sessionId: "s1", message: "boom" },
    {
      type: "api-session/added",
      revision: 1,
      summary: { sessionId: "s1", createdAt: 1, updatedAt: 1, running: false, blank: true },
    },
    { type: "api-session/updated", revision: 2, sessionId: "s1", blank: false, seq: 0 },
    { type: "api-session/status", revision: 3, sessionId: "s1", running: true },
    { type: "api-session/activity", revision: 4, sessionId: "s1", updatedAt: 10 },
  ];
  for (const frame of validFrames) {
    assert.equal(sessionDirectoryFrameSchema.safeParse(frame).success, true);
  }
  const removedFrame = { type: "api-session/removed", revision: 5, sessionId: "s1", reason: "creation-failed" };
  assert.equal(sessionDirectoryMutationSchema.safeParse(removedFrame).success, false);
  assert.equal(sessionDirectoryFrameSchema.safeParse(removedFrame).success, false);
  assert.equal("sessionCreationPendingSchema" in contracts, false);
});
