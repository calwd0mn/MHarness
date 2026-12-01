import { isValidSessionId } from "./session-id.ts";

/** 内置子 Agent 角色标识。 */
export type SubagentProfile = "explore" | "general";

/** 持久化一次性子会话的元数据头。 */
export type SubagentSessionHeader = Readonly<{
  sessionId: string;
  createdAt: number;
  kind: "subagent";
  parentSessionId: string;
  parentCallId: string;
  agentProfile: SubagentProfile;
  title: string;
  delegationDepth: number;
  isSeeded?: false;
  parentSession?: never;
}>;

/**
 * 判断原始值是否为受支持的子 Agent 角色标识。
 * @param value - 待校验的原始角色值。
 * @returns 为 `"explore"` 或 `"general"` 时返回 `true`。
 */
export function isSubagentProfile(value: unknown): value is SubagentProfile {
  return value === "explore" || value === "general";
}

/**
 * 判断会话头是否为子会话元数据头。
 * @param header - 会话头对象。
 * @returns 当 `kind === "subagent"` 时返回 `true` 并收窄为 `SubagentSessionHeader`。
 */
export function isSubagentSessionHeader(
  header: { readonly kind?: unknown },
): header is SubagentSessionHeader {
  return header.kind === "subagent";
}

/**
 * 校验子会话元数据头的全部结构与域约束。
 * @param header - 待校验的子会话元数据头。
 * @throws 当任一字段违反非空、合法会话标识、角色枚举、正安全整数深度或分支互斥约束时抛出 `TypeError` 或 `RangeError`。
 */
export function assertValidSubagentHeader(header: SubagentSessionHeader): void {
  if (header.kind !== "subagent") {
    throw new TypeError("子会话头的 kind 必须为 subagent");
  }
  if (!isValidSessionId(header.parentSessionId)) {
    throw new RangeError(`子会话的 parentSessionId 无效: ${JSON.stringify(header.parentSessionId)}`);
  }
  if (typeof header.parentCallId !== "string" || header.parentCallId.trim().length === 0) {
    throw new TypeError("子会话的 parentCallId 必须为非空字符串");
  }
  if (!isSubagentProfile(header.agentProfile)) {
    throw new TypeError(`子会话的 agentProfile 无效: ${JSON.stringify(header.agentProfile)}`);
  }
  if (typeof header.title !== "string" || header.title.trim().length === 0) {
    throw new TypeError("子会话的 title 必须为非空字符串");
  }
  if (!Number.isSafeInteger(header.delegationDepth) || header.delegationDepth < 1) {
    throw new RangeError(`子会话的 delegationDepth 必须为正安全整数: ${String(header.delegationDepth)}`);
  }
  const raw = header as Readonly<Record<string, unknown>>;
  if (raw.isSeeded === true || raw.parentSession !== undefined) {
    throw new TypeError("子会话头不得同时声明分支继承字段");
  }
}

/**
 * 校验并构造不可变的规范化子会话头快照。
 * @param header - 原始子会话元数据头。
 * @returns 经过 `Object.freeze` 的规范化子会话头。
 */
export function freezeSubagentHeader(header: SubagentSessionHeader): SubagentSessionHeader {
  assertValidSubagentHeader(header);
  return Object.freeze({
    sessionId: header.sessionId,
    createdAt: header.createdAt,
    kind: "subagent" as const,
    parentSessionId: header.parentSessionId,
    parentCallId: header.parentCallId,
    agentProfile: header.agentProfile,
    title: header.title,
    delegationDepth: header.delegationDepth,
    ...(header.isSeeded === false ? { isSeeded: false as const } : {}),
  });
}
