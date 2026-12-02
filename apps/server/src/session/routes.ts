import {
  compactRequestSchema,
  compactResponseSchema,
  compactErrorSchema,
  compactRejectionSchema,
  type CompactRequest,
  type CompactResponse,
  createSessionRequestSchema,
  createSessionResponseSchema,
  promptRequestSchema,
  promptResponseSchema,
  inboxActionRequestSchema,
  rawSessionHistorySchema,
  sessionParamsSchema,
  sessionDirectorySnapshotSchema,
} from "@mharness/session/contracts";
import {
  createPersistedSession,
  exportSessionJsonlLines,
  isSubagentSessionHeader,
  readPersistedSessionHistory,
  type SessionHeader,
  type SessionPersistence,
  type SessionProjectionStore,
} from "@mharness/session/server";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { z } from "zod";
import type { AgentManager } from "../agent/manager.ts";
import { AgentError } from "../agent/react-agent.ts";
import type { SessionCommandController } from "../commands.ts";
import { ColdFollowCache } from "./cold-follow-cache.ts";
import { followSession } from "./follow.ts";
import { SessionDirectory } from "./directory.ts";
import type { SubagentRuntimeTracker } from "./subagent-tracker.ts";

const jsonMediaType = /^[\t ]*application\/json[\t ]*(?:;[\t ]*(?:[!#$%&'*+.^_`|~\w-]+=(?:[!#$%&'*+.^_`|~\w-]+|"(?:[\t !#-\[\]-~\x80-\xff]|\\[\t -~\x80-\xff])*")[\t ]*)?)*$/i;
const emptyProjectionStore: Pick<SessionProjectionStore, "list"> = { list: async () => new Map() };
const forkRequestSchema = z.strictObject({
  atSeq: z.number().int().min(0).refine(Number.isSafeInteger, "分支锚点必须是非负安全整数").optional(),
});

/** 压缩命令由调用方持有；冲突表示该标识已被使用且本次未受理。 */
export interface CompactCommands {
  /** 等待已知终态；成功须确认批次并等待 flush，HTTP 连接关闭不会取消操作。 */
  compact?(request: CompactRequest & { sessionId: string }): Promise<CompactResponse | { code: "compaction_id_conflict" } | { commandId: string; result: { kind: "error"; text: string } }>;
}

/** 会话路由可选装配项：提供独立目录投影存储、冷观察缓存、子会话聚合器及空会话发布回调。 */
export interface RegisterSessionRoutesOptions {
  readonly projectionStore?: SessionProjectionStore;
  readonly coldFollowCache?: ColdFollowCache;
  readonly subagentTracker?: Pick<SubagentRuntimeTracker, "snapshotForParent" | "subscribe">;
  readonly publishCreatedEmptySession?: (header: SessionHeader) => void;
}

/**
 * 注册 Session 的 HTTP 和 SSE 边界；压缩入口在调用命令前校验媒体类型、参数和正文，处理器异常返回脱敏错误。应用开始关闭时释放所有订阅。
 * @param app - 拥有 HTTP 连接的应用。
 * @param path - 会话集合路由。
 * @param persistence - 在线存储，创建提交及历史读取在此完成。
 * @param commands - 接收已校验的提交、队列操作和取消命令；可选命令未装配时返回不可用。
 * @param agents - 供 follow 观察已加载 Agent 及广播空会话创建，订阅不触发加载。
 * @param directoryProvider - 提供当前实例的目录投影，必须在装配时提供。
 * @param options - 可选目录投影存储、冷观察缓存、子会话聚合器与空会话创建发布回调。
 */
export function registerSessionRoutes(
  app: FastifyInstance,
  path: string,
  persistence: SessionPersistence,
  commands: Pick<SessionCommandController, "prompt" | "cancel"> & Partial<Pick<SessionCommandController, "inboxAction" | "fork">> & CompactCommands,
  agents: Pick<AgentManager, "get" | "onLoaded"> & Partial<Pick<AgentManager, "publishCreatedEmptySession">>,
  directoryProvider: () => SessionDirectory,
  options?: RegisterSessionRoutesOptions,
): void {
  if (!directoryProvider) throw new Error("缺少目录查询依赖");
  const getDirectory = directoryProvider;
  const projectionStore = options?.projectionStore;
  const coldFollowCache = options?.coldFollowCache ?? new ColdFollowCache();
  const publishCreatedEmptySession = options?.publishCreatedEmptySession
    ?? (agents.publishCreatedEmptySession ? (header: SessionHeader) => agents.publishCreatedEmptySession!(header) : undefined);
  const isSubagentTarget = async (sessionId: string): Promise<boolean> => {
    const loaded = agents.get(sessionId);
    if (loaded) return isSubagentSessionHeader(loaded.session.header);
    const stat = await persistence.stat(sessionId);
    return stat !== undefined && isSubagentSessionHeader(stat.header);
  };
  const single = `${path}/:sessionId`;
  const connections = new Set<() => void>();
  app.addHook("preClose", async () => {
    for (const close of connections) close();
  });

  app.post(path, async (request, reply) => {
    if (!createSessionRequestSchema.safeParse(request.body === undefined ? {} : request.body).success) {
      return reply.code(400).send({ code: "invalid_request" });
    }
    const sessionId = randomUUID();
    const header: SessionHeader = { sessionId, createdAt: Date.now() };
    const result = await createPersistedSession(persistence, header, {
      ...(projectionStore ? { projectionStore } : {}),
      onProjectionError: (error) => {
        request.log.warn({ err: error, sessionId }, "写入初始会话目录投影失败");
      },
      reportCloseError: (error) => {
        request.log.warn({ err: error, sessionId }, "关闭新会话句柄失败");
      },
    });
    if (result.status === "failed") {
      request.log.error({ err: result.error, sessionId }, "创建会话失败");
      return reply.code(500).send({ code: "session_creation_failed" });
    }
    publishCreatedEmptySession?.(header);
    return reply.code(201).send(createSessionResponseSchema.parse({ sessionId }));
  });

  app.get(path, async () => sessionDirectorySnapshotSchema.parse(
    await getDirectory().query(persistence, projectionStore ?? emptyProjectionStore, (id) => agents.get(id)),
  ));

  app.post(`${single}/messages`, async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const body = promptRequestSchema.safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ code: "invalid_request" });
    try {
      if (await isSubagentTarget(params.data.sessionId)) return reply.code(409).send({ code: "subagent_read_only" });
      const result = await commands.prompt({ ...params.data, ...body.data });
      return reply.code(202).send(promptResponseSchema.parse(result));
    } catch (error: unknown) {
      if (!(error instanceof AgentError)) {
        request.log.error({ err: error }, "普通消息受理失败");
        return reply.code(500).send({ code: "prompt_internal_error" });
      }
      if (error.code === "session/not-found") return reply.code(404).send({ code: error.code });
      if (error.code === "agent_busy" || error.code === "subagent_read_only") return reply.code(409).send({ code: error.code });
      if (
        error.code === "attachment/receipt-invalid" ||
        error.code === "attachment/limit-exceeded" ||
        error.code === "attachment/image-unsupported"
      ) {
        return reply.code(400).send({ code: error.code });
      }
      return reply.code(503).send({ code: error.code });
    }
  });

  app.post(`${single}/inbox/:itemId/actions`, async (request, reply) => {
    const params = sessionParamsSchema.extend({ itemId: sessionParamsSchema.shape.sessionId }).safeParse(request.params);
    const body = inboxActionRequestSchema.safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ code: "invalid_request" });
    try {
      if (await isSubagentTarget(params.data.sessionId)) return reply.code(409).send({ code: "subagent_read_only" });
      if (!commands.inboxAction) return reply.code(503).send({ code: "inbox_unavailable" });
      return reply.code(202).send(promptResponseSchema.parse(await commands.inboxAction(params.data.sessionId, params.data.itemId, body.data)));
    } catch (error: unknown) {
      if (!(error instanceof AgentError)) return reply.code(500).send({ code: "inbox_internal_error" });
      if (error.code === "session/not-found") return reply.code(404).send({ code: error.code });
      if (
        error.code === "subagent_read_only" ||
        error.code === "inbox/item-unavailable" ||
        error.code === "inbox/steer-unavailable" ||
        error.code === "inbox/edit-unsupported"
      ) {
        return reply.code(409).send({ code: error.code });
      }
      return reply.code(503).send({ code: error.code });
    }
  });

  app.post(`${single}/compact`, {
    onRequest(request, reply, done) {
      if (!jsonMediaType.test(request.headers["content-type"] ?? "")) {
        void reply.code(415).send({ commandId: null, result: { kind: "error", text: "不支持的媒体类型" } });
        return;
      }
      done();
    },
    errorHandler(error, _request, reply) {
      if (error.code === "FST_ERR_CTP_INVALID_JSON_BODY" || error.code === "FST_ERR_CTP_EMPTY_JSON_BODY") {
        return reply.code(400).send({ commandId: null, result: { kind: "error", text: "压缩请求无效" } });
      }
      if (error.code === "FST_ERR_CTP_BODY_TOO_LARGE") return reply.code(413).send({ commandId: null, result: { kind: "error", text: "压缩请求正文过大" } });
      if (error.code === "FST_ERR_CTP_INVALID_MEDIA_TYPE") return reply.code(415).send({ commandId: null, result: { kind: "error", text: "不支持的媒体类型" } });
      return reply.code(500).send({ code: "compaction_internal_error" });
    },
  }, async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const body = compactRequestSchema.safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ commandId: null, result: { kind: "error", text: "压缩请求无效" } });
    try {
      if (await isSubagentTarget(params.data.sessionId)) return reply.code(409).send({ code: "subagent_read_only" });
      if (!commands.compact) return reply.code(503).send({ code: "compaction_unavailable" });
      const result = await commands.compact({ ...params.data, ...body.data });
      const rejection = compactErrorSchema.safeParse(result);
      if (rejection.success && rejection.data.code === "compaction_id_conflict") return reply.code(409).send(rejection.data);
      const busy = compactRejectionSchema.safeParse(result);
      if (busy.success && busy.data.commandId !== null) return reply.code(409).send(busy.data);
      const parsed = compactResponseSchema.parse(result);
      if (parsed.compactionId !== body.data.compactionId) throw new Error("压缩标识不匹配");
      return reply.code(200).send(parsed);
    } catch (error: unknown) {
      if (!(error instanceof AgentError)) return reply.code(500).send({ code: "compaction_internal_error" });
      if (error.code === "session/not-found") return reply.code(404).send({ code: error.code });
      if (error.code === "agent_busy" || error.code === "subagent_read_only") return reply.code(409).send({ code: error.code });
      if (error.code === "agent_closed") return reply.code(503).send({ code: error.code });
      return reply.code(500).send({ code: "compaction_internal_error" });
    }
  });

  app.post(`${single}/fork`, async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    const body = forkRequestSchema.safeParse(request.body === undefined ? {} : request.body);
    if (!params.success || !body.success) return reply.code(400).send({ code: "invalid_request" });
    try {
      if (await isSubagentTarget(params.data.sessionId)) return reply.code(409).send({ code: "subagent_read_only" });
      if (!commands.fork) return reply.code(503).send({ code: "fork_unavailable" });
      const result = await commands.fork({
        sessionId: params.data.sessionId,
        ...(body.data.atSeq !== undefined ? { atSeq: body.data.atSeq } : {}),
      });
      return reply.code(201).send(createSessionResponseSchema.parse(result));
    } catch (error: unknown) {
      if (!(error instanceof AgentError)) {
        request.log.error({ err: error }, "分支创建失败");
        return reply.code(500).send({ code: "fork_internal_error" });
      }
      if (error.code === "session/not-found") return reply.code(404).send({ code: error.code });
      if (error.code === "subagent_read_only" || error.code === "session/fork-unavailable") {
        return reply.code(409).send({ code: error.code });
      }
      return reply.code(503).send({ code: error.code });
    }
  });

  app.post(`${single}/cancel`, async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ code: "invalid_request" });
    try {
      if (await isSubagentTarget(params.data.sessionId)) return reply.code(409).send({ code: "subagent_read_only" });
      return reply.code(202).send(await commands.cancel(params.data.sessionId));
    } catch (error: unknown) {
      if (error instanceof AgentError) {
        if (error.code === "session/not-found") return reply.code(404).send({ code: error.code });
        if (error.code === "subagent_read_only") return reply.code(409).send({ code: error.code });
      }
      throw error;
    }
  });

  app.get(single, async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ code: "invalid_request" });
    const history = await readPersistedSessionHistory(persistence, params.data.sessionId);
    if (!history) {
      return reply.code(404).send({ code: "session_not_found" });
    }
    return rawSessionHistorySchema.parse(history);
  });

  app.get(`${single}/export`, async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ code: "invalid_request" });
    const { sessionId } = params.data;
    const stat = await persistence.stat(sessionId);
    if (!stat) return reply.code(404).send({ code: "session_not_found" });
    const handle = await persistence.open(sessionId, "read");
    if (!handle) return reply.code(404).send({ code: "session_not_found" });

    const activeHandle = handle;
    const totalEvents = stat.eventCount;
    let closePromise: Promise<void> | undefined;
    const closeHandle = () => {
      closePromise ??= activeHandle.close().catch((error) => {
        request.log.warn({ err: error, sessionId }, "关闭导出读句柄失败");
      });
      return closePromise;
    };

    let closeConnection: (() => void) | undefined;
    const release = () => {
      if (closeConnection) connections.delete(closeConnection);
      void closeHandle();
    };

    try {
      async function* streamLines(): AsyncGenerator<string> {
        try {
          yield* exportSessionJsonlLines(activeHandle, {
            totalEvents,
            batchSize: 500,
            yieldBetweenBatches: true,
          });
        } finally {
          await closeHandle();
        }
      }
      const stream = Readable.from(streamLines());
      closeConnection = () => {
        stream.destroy();
        reply.raw.destroy();
      };
      connections.add(closeConnection);
      reply.raw.once("close", release);
      stream.once("close", release);

      const safeSessionId = sessionId.replace(/[^A-Za-z0-9._-]/g, "_");
      return reply
        .code(200)
        .header("Content-Disposition", `attachment; filename="session-${safeSessionId}.jsonl"`)
        .header("Cache-Control", "no-store")
        .type("application/x-ndjson; charset=utf-8")
        .send(stream);
    } catch (error) {
      if (closeConnection) connections.delete(closeConnection);
      await closeHandle();
      throw error;
    }
  });

  app.get(`${single}/follow`, async (request, reply) => {
    const params = sessionParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ code: "invalid_request" });
    const { sessionId } = params.data;
    // 子会话自身不具备下级聚合视图，仅对非子会话传入 subagentTracker。
    const trackerForFollow = options?.subagentTracker && !(await isSubagentTarget(sessionId))
      ? options.subagentTracker
      : undefined;
    const connection = new AbortController();
    const release = () => {
      connections.delete(close);
      connection.abort();
    };
    reply.raw.once("close", release);
    const stream = Readable.from(followSession(
      agents,
      () => coldFollowCache.read(persistence, sessionId),
      sessionId,
      connection.signal,
      (error) => app.log.error({ err: error }, "会话订阅失败"),
      trackerForFollow,
    ));
    const close = () => {
      connection.abort();
      stream.destroy();
      reply.raw.destroy();
    };
    connections.add(close);
    stream.once("close", release);
    return reply
      .header("Cache-Control", "no-cache")
      .type("text/event-stream; charset=utf-8")
      .send(stream);
  });
}
