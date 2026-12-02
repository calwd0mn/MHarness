import {
  SqliteSessionDatabase,
  SqliteSessionPersistence,
  SqliteSessionProjectionStore,
} from "@mharness/session-sqlite";
import Fastify, { type FastifyHttpOptions } from "fastify";
import type { Server } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { healthPath, healthResponseSchema } from "../../../config/health.ts";
import { localConfig } from "../../../config/local.ts";
import { AgentManager } from "./agent/manager.ts";
import { createModelTurnDriver, type StepHookContext } from "./agent/model-turn.ts";
import { createDelegateTaskTool, DELEGATE_TASK_TOOL_NAME } from "./agent/subagent.ts";
import { runPreStepPressure } from "./agent/pre-step-pressure.ts";
import { recoverContextOverflow } from "./agent/context-overflow-recovery.ts";
import { ToolRegistry } from "./tools/registry.ts";
import type { RunTurn } from "./agent/react-agent.ts";
import { SessionCommandController } from "./commands.ts";
import { createMockAdapter } from "./model/providers/mock.ts";
import { createDeepSeekAdapter, DEEPSEEK_INPUT_MODALITIES } from "./model/providers/deepseek.ts";
import {
  MODELS_CONFIG_ENV,
  createPiAiAdapters,
  loadModelsConfig,
  type ResolvedModelsConfig,
} from "./model/providers/pi-ai/index.ts";
import type { ModelConfig } from "./model/runtime.ts";
import { LlmRuntime } from "./model/runtime.ts";
import { ColdFollowCache } from "./session/cold-follow-cache.ts";
import { registerSessionRoutes } from "./session/routes.ts";
import { SessionDirectory } from "./session/directory.ts";
import { registerDirectoryEvents } from "./session/directory-events.ts";
import { SubagentRuntimeTracker } from "./session/subagent-tracker.ts";
import { ApprovalService } from "./approval/service.ts";
import { registerApprovalRoutes } from "./approval/routes.ts";
import { createReadAttachmentTool } from "./attachments/read-tool.ts";
import { AttachmentReceiptStore } from "./attachments/receipts.ts";
import { registerAttachmentRoutes } from "./attachments/routes.ts";
import { LocalAttachmentStore, type AttachmentStore } from "./attachments/store.ts";

const sessionsPath = `${localConfig.apiPrefix}/sessions`;
// 先转换当前模块路径再用 node:path 拼接，避免 Vitest/Vite 将 JSON 路径改写成非 file: 的浏览器资源 URL。
const defaultModelsConfigPath = resolve(dirname(fileURLToPath(import.meta.url)), "../../../config/models.json");

function configuredDeepSeekModel(modelsConfig: ResolvedModelsConfig): string {
  return process.env.MHARNESS_MODEL_NAME?.trim()
    || (modelsConfig.default?.provider === "deepseek" ? modelsConfig.default.model : undefined)
    || "deepseek-v4-pro";
}

function requestPath(target: string): string {
  if (target.startsWith("/")) return target.split("?", 1)[0];
  const scheme = /^https?:\/\//i.exec(target);
  if (!scheme || target.includes("#")) return "";
  try {
    const parsed = new URL(target);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.host) return "";
    const start = target.indexOf("/", scheme[0].length);
    const query = target.indexOf("?", scheme[0].length);
    if (start < 0 || (query >= 0 && query < start)) return "/";
    if (start === scheme[0].length || /[\\\s]/.test(target.slice(scheme[0].length, start))) return "";
    // URL 校验 authority，但使用原始路径以保留转义和路由器的路径语义。
    return target.slice(start).split("?", 1)[0];
  } catch { return ""; }
}

function isCompactPath(pathname: string): boolean {
  const segments = pathname.split("/");
  const prefix = sessionsPath.split("/");
  if (segments.length !== prefix.length + 2 || !segments[prefix.length]) return false;
  try {
    return prefix.every((part, index) => decodeURIComponent(segments[index]) === part)
      && decodeURIComponent(segments[prefix.length + 1]) === "compact";
  } catch { return false; }
}

function configuredBudget(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (!/^\d+$/.test(value)) throw new TypeError(`${name} 必须是十进制正整数`);
  return Number(value);
}

function configuredParams(): ModelConfig["params"] {
  const number = (name: string) => {
    const raw = process.env[name]?.trim();
    return raw ? Number(raw) : undefined;
  };
  const stopValue = process.env.MHARNESS_MODEL_STOP;
  const stop: unknown = stopValue === undefined ? undefined : JSON.parse(stopValue);
  if (stop !== undefined && (!Array.isArray(stop) || stop.some((value: unknown) => typeof value !== "string"))) throw new TypeError("MHARNESS_MODEL_STOP 需要 JSON 字符串数组");
  const maxOutputTokens = number("MHARNESS_MODEL_MAX_TOKENS");
  const temperature = number("MHARNESS_MODEL_TEMPERATURE");
  const reasoningEffort = process.env.MHARNESS_MODEL_REASONING_EFFORT?.trim() || undefined;
  const params = {
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(temperature === undefined ? {} : { temperature }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(stop === undefined ? {} : { stop: stop as string[] }),
  };
  return Object.keys(params).length ? params : undefined;
}

function configuredModel(modelsConfig: ResolvedModelsConfig): ModelConfig {
  const envProvider = process.env.MHARNESS_MODEL_PROVIDER?.trim();
  const envModel = process.env.MHARNESS_MODEL_NAME?.trim();
  if (envProvider) {
    if (envProvider === "mock") return { provider: "mock", model: "test-model" };
    if (envProvider === "deepseek") {
      const params = configuredParams();
      return { provider: "deepseek", model: configuredDeepSeekModel(modelsConfig), ...(params ? { params } : {}) };
    }
    if (modelsConfig.providers.has(envProvider)) {
      const model = envModel || (modelsConfig.default?.provider === envProvider ? modelsConfig.default.model : undefined);
      if (!model) throw new TypeError(`使用模型 Provider "${envProvider}" 时必须设置 MHARNESS_MODEL_NAME`);
      const params = configuredParams();
      return { provider: envProvider, model, ...(params ? { params } : {}) };
    }
    throw new TypeError("不支持的模型 Provider");
  }
  if (modelsConfig.default) {
    const model = envModel || modelsConfig.default.model;
    if (modelsConfig.default.provider === "mock") {
      return { provider: "mock", model };
    }
    const params = configuredParams();
    return {
      provider: modelsConfig.default.provider,
      model,
      ...(params ? { params } : {}),
    };
  }
  return { provider: "mock", model: "test-model" };
}

function createHttpApp(logger: boolean) {
  const options: FastifyHttpOptions<Server> = { logger, frameworkErrors(error, request, reply) {
    const pathname = requestPath(request.raw.url ?? "");
    // URL 解码和参数长度错误发生在路由匹配之前，路由级错误处理器无法接收。
    if ((error.code === "FST_ERR_BAD_URL" || error.code === "FST_ERR_MAX_PARAM_LENGTH") && request.method === "POST" && isCompactPath(pathname)) {
      const body = JSON.stringify({ commandId: null, result: { kind: "error", text: "压缩请求无效" } });
      reply.raw.writeHead(400, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
      reply.raw.end(body);
      return;
    }
    const statusCode = error.statusCode ?? 500;
    const body = JSON.stringify({ error: statusCode === 500 ? "Internal Server Error" : "Bad Request", ...(error.code === "FST_ERR_ASYNC_CONSTRAINT" ? {} : { code: error.code }), message: error.code === "FST_ERR_ASYNC_CONSTRAINT" ? "Unexpected error from async constraint" : error.message, statusCode });
    reply.raw.writeHead(statusCode, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
    reply.raw.end(body);
  } };
  const app = Fastify(options);
  app.get(`${localConfig.apiPrefix}${healthPath}`, async () =>
    healthResponseSchema.parse({ status: "ok" }),
  );
  return app;
}

/**
 * 加载静态多提供方模型配置、打开新版 SQLite 数据库并组装会话创建和持久历史接口。启动阶段仅 O(1) 恢复目录投影，遗留会话按需加载时惰性修复。
 * @param path - 新版库路径，父目录必须存在。
 * @param logger - 是否启用 HTTP 日志，默认关闭。
 * @param runTurn - 可替换的 Turn 驱动。缺省时按环境变量与静态模型配置选择模型，均未配置时使用进程内模拟模型。
 * @param options - 可注入工具注册表、共享审批服务、直连 DeepSeek 的模型 HTTP 传输及自定义模型配置默认路径；默认提供 HTTP 审批渠道。
 * @returns 尚未开始监听的应用；完成 ready 或 listen 后，可通过 getDecorator("sessionCommands") 获取进程内命令；调用方须关闭应用以释放存储及实例锁。
 * @throws 模型配置非法或与保留路由冲突（在打开数据库前拒绝），或实例锁冲突、存储格式不受支持时拒绝。
 */
export async function createEventSessionApp(
  path: string,
  logger = false,
  runTurn?: RunTurn,
  options: {
    approvalService?: ApprovalService;
    toolRegistry?: ToolRegistry;
    modelFetch?: typeof fetch;
    modelsConfigPath?: string;
    attachmentStore?: AttachmentStore;
    attachmentReceipts?: AttachmentReceiptStore;
  } = {},
) {
  // 在打开 SQLite 数据库与获取实例锁之前加载并校验模型配置，确保非法配置 fail-fast 且不留下库文件或锁。
  const modelsConfig = await loadModelsConfig({
    defaultPath: options.modelsConfigPath ?? defaultModelsConfigPath,
    envPath: process.env[MODELS_CONFIG_ENV],
  });
  const database = await SqliteSessionDatabase.open(path);
  let persistence: SqliteSessionPersistence | undefined;
  try {
    persistence = new SqliteSessionPersistence(database);
    const activePersistence = persistence;
    const projectionStore = new SqliteSessionProjectionStore(database);
    const app = createHttpApp(logger);
    const approvalService = options.approvalService ?? new ApprovalService();
    const attachmentStore = options.attachmentStore ?? new LocalAttachmentStore({ rootDir: resolve(dirname(path), "attachments") });
    const attachmentReceipts = options.attachmentReceipts ?? new AttachmentReceiptStore();
    const toolRegistry = options.toolRegistry ?? new ToolRegistry();
    if (!toolRegistry.governance("read_attachment")) {
      toolRegistry.register(createReadAttachmentTool(attachmentStore));
    }
    const piAiAdapters = createPiAiAdapters({ profiles: () => modelsConfig.providers, attachmentStore });
    const runtime = new LlmRuntime({ ...piAiAdapters, mock: { ...createMockAdapter((request) => {
        const text = request.messages.findLast((message) => message.role === "user")?.text ?? "";
        return [
          { delayMs: 100, chunk: { type: "text", delta: "模拟回答：" } },
          { delayMs: 150, chunk: { type: "text", delta: text } },
          { chunk: { type: "finish", reason: { kind: "stop" } } },
        ];
      }), modelBudgets: { "test-model": { contextWindow: 100_000, defaultOutputTokens: 2_000 } } }, deepseek: () => {
        const apiKey = process.env.DEEPSEEK_API_KEY;
        if (!apiKey?.trim()) throw new TypeError("DEEPSEEK_API_KEY 必须配置");
        const baseUrl = process.env.MHarness_BASE_URL;
        const contextWindow = configuredBudget("MHARNESS_MODEL_CONTEXT_WINDOW");
        const defaultOutputTokens = configuredBudget("MHARNESS_MODEL_DEFAULT_OUTPUT_TOKENS");
        return { ...createDeepSeekAdapter({ apiKey, ...(baseUrl === undefined ? {} : { baseUrl }),
          attachmentStore,
          ...(options.modelFetch ? { fetch: options.modelFetch } : {}) }),
          modelBudgets: { [configuredDeepSeekModel(modelsConfig)]: { ...(contextWindow === undefined ? {} : { contextWindow }),
            ...(defaultOutputTokens === undefined ? {} : { defaultOutputTokens }) } } };
      } });
    const warnCompaction = (context: StepHookContext, entry: "pressure" | "context-overflow", reason: string) => {
      const { provider, model } = context.header.config;
      app.log.warn({ entry, reason, provider, model, turn: context.turn, step: context.step }, "自动压缩诊断");
    };
    const driver = runTurn ?? createModelTurnDriver({
      toolRegistry, approvalService, runtime,
      config: () => configuredModel(modelsConfig),
      systemPrompt: () => "你是一个中文助手。",
      preStep: (context, operations) => runPreStepPressure(context, operations,
        reason => warnCompaction(context, "pressure", reason), localConfig.compaction.compactionRetries),
      recoverOverflow: (context, operations) => recoverContextOverflow(context, operations,
        reason => warnCompaction(context, "context-overflow", reason)),
    });
    const resolveInputModalities = () => {
      try {
        const cfg = configuredModel(modelsConfig);
        // deepseek 以工厂函数注册以便按次读取环境变量，静态查表直接复用其固定模态声明。
        if (cfg.provider === "deepseek") return DEEPSEEK_INPUT_MODALITIES;
        // 经 listModels 静态查表解析模态，避免无 API Key 时调用 prepare() 抛错。
        return runtime.listModels(cfg.provider).find((item) => item.id === cfg.model)?.inputModalities;
      } catch {
        return undefined;
      }
    };
    const agents = new AgentManager(activePersistence, driver, {
      projectionStore,
      onProjectionError: (error) => app.log.warn({ err: error }, "目录投影写入失败"),
      attachmentReceipts,
      resolveInputModalities,
    });
    if (!toolRegistry.governance(DELEGATE_TASK_TOOL_NAME)) {
      toolRegistry.register(createDelegateTaskTool({
        agents,
        runtime,
        toolRegistry,
        approvalService,
        fallbackConfig: () => configuredModel(modelsConfig),
      }));
    }
    const subagentTracker = new SubagentRuntimeTracker(agents, activePersistence);
    let directory = new SessionDirectory();
    agents.onLoaded((agent) => directory.observeAgent(agent));
    agents.onSessionCreated((session) => directory.register(session));
    const commands = new SessionCommandController(agents, () => {
      const businessModel = runtime.prepare(configuredModel(modelsConfig), { recordable: true });
      const businessTools = toolRegistry.definitions();
      return { runtime, businessModel, businessTools, retainTokens: 0,
        ...(businessModel.disableReasoningEffort ? { disableReasoningEffort: businessModel.disableReasoningEffort } : {}) };
    });
    let recovered = false;
    app.decorate("sessionCommands", { getter: () => {
      if (!recovered) throw new Error("会话恢复尚未完成");
      return commands;
    } });
    app.addHook("onReady", async () => {
      directory = await SessionDirectory.restore(activePersistence, projectionStore);
      recovered = true;
    });
    app.addHook("preClose", async () => {
      subagentTracker.close();
      // 活动 /compact 要先收到取消才能结束 HTTP 请求，关闭错误由 onClose 汇总。
      void agents.close().catch(() => {});
    });
    app.addHook("onClose", async () => {
      subagentTracker.close();
      try {
        try {
          await agents.close();
        } finally {
          await activePersistence.close();
        }
      } finally {
        await database.close();
      }
    });
    const coldFollowCache = new ColdFollowCache();
    registerSessionRoutes(app, sessionsPath, activePersistence, commands, agents, () => directory, {
      projectionStore,
      coldFollowCache,
      subagentTracker,
    });
    registerAttachmentRoutes(app, {
      store: attachmentStore,
      receipts: attachmentReceipts,
      persistence: activePersistence,
      getHotSession: (sessionId) => agents.get(sessionId)?.session,
      uploadPath: `${localConfig.apiPrefix}/attachments`,
      sessionsPath,
    });
    registerDirectoryEvents(app, `${localConfig.apiPrefix}/session-directory/events`, () => directory);
    registerApprovalRoutes(app, sessionsPath, activePersistence, agents, approvalService);
    return app;
  } catch (error) {
    try {
      await persistence?.close();
    } finally {
      await database.close();
    }
    throw error;
  }
}
