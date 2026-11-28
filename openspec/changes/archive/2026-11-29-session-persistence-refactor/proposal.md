# Proposal

## Why

当前 MHarness 会话持久化同时遗留新旧两套 SQLite 存储栈，并围绕单共享同步连接上的“事务结局未知（`pending-reconciliation`）”堆叠了在线逐条 JSON 对账（`#reconcile`）、工具结果修剪专用逆向暂存通道（`commitStaged`）、创建后台核实轮询（`creationVerifier` / `503 session_creation_unknown`）、每会话锁文件群（`.locks/session-*.sqlite`）以及服务启动全库写打开扫描（`onReady`），同时将会话目录元数据耦合进了核心事件存储契约。我们需要在保留关系型数据库作为物联平台服务端权威存储的前提下，对齐单向写路径与能力解耦范式完成彻底减负，并为后续平滑扩展 PostgreSQL 与多租户业务归属打下干净底座。

## What Changes

- **BREAKING**：将 SQLite 存储实现从 `@mharness/session` 拆出为独立子包 `@mharness/session-sqlite`，使 `@mharness/session` 保持零数据库驱动依赖并导出后端无关契约测试套件（`runSessionPersistenceConformanceSuite`、`runSessionProjectionStoreConformanceSuite`）；移除历史遗留的 `packages/session/src/storage/sqlite.ts`（`SessionStore`）与旧 `createApp`，新 `@mharness/session-sqlite` 采用干净的 WAL Schema（遇旧版库文件直接 fail-fast，不维护运行时多版本迁移脚本）。
- 采用“同库异表、接口分治”：核心 `SessionPersistence` 仅负责权威会话头与事件流（`mh_sessions` + `mh_events`），新增业务中立的 `SessionProjectionStore` 接口（`mh_session_projections`）承载通用会话目录元数据检查点；`SessionPersistenceSnapshot` 增加确定性 `revision` 字符串令牌，200ms 写批处理缓冲与目录检查点节流协调器统一内聚在 `@mharness/session` 核心层并通过 `SessionHandle.bind` 绑定，移除 `bindWriter` 具体类泄漏。
- 启用 SQLite `WAL` + `synchronous = NORMAL` + 冷读按批 `setImmediate` 让出事件循环，基于 `isTransaction` 事务状态确认完整回滚（区分事务仍活动显式回滚、SQLite 自动回滚，以及显式回滚无法确认时永久退役写连接退出写路径），移除 `#reconcile` 在线对账与 `.locks/session-*.sqlite` 每会话锁文件群（改为单实例锁 + 进程内 `writers` 注册表互斥）。
- **BREAKING**：统一单轨写入路径——工具结果修剪改为 `Session.appendBatch + flush()`，下线 `Session.commitStaged`、`reconcileStaged`、`ReActAgent.#storageBlocked`、`recoverStorage()` 及 `unsettled` 待核对状态机；写入失败时按检查点失败 fail-closed 中止当前操作，仅已确认完整回滚的批次允许保序留队重试，回滚未确认时退役写连接拒绝重放。
- **BREAKING**：`POST /api/sessions` 以空会话头 WAL 确定性提交为成功边界（初始目录投影写入与句柄关闭作为最佳努力收尾，报错仅告警），头提交确认后与 Fork 统一经 `SessionStore` 触发 `session/created` 唯一驱动 `SessionDirectory` 广播 `api-session/added`；全栈移除创建临时项、`503 session_creation_unknown`、`creationVerifier` 及 SSE `api-session/removed (reason: "creation-failed")`，同步修订 `GLOSSARY.md` 与 `ADR 0001`。
- 移除 `app.ts` `onReady` 启动全库写打开恢复扫描，改为 `AgentManager.load()` 按需惰性恢复；`recovery.ts` 离线修复改为 100% 纯函数确定性（复用末尾真实事件 `last.time` 与确定性 `interrupted-tool-result-${callId}-${seq}`），冷 `follow` 经 `(sessionId, revision)` 有界只读缓存返回闭合 `snapshot`（零写库、不后台预热创建 `ReActAgent`），并在 `agents.onLoaded` 交接时补放构造期后缀事件消除缺号。
- 在 `@mharness/session` 新增无损 `exportSessionJsonl` / `importSessionJsonl`（首行 `session/header` + 逐行原始 `SessionEvent`），并在服务端暴露只读流式诊断导出接口 `GET /api/sessions/:sessionId/export`。

## Capabilities

### New Capabilities

### Modified Capabilities

- `agent-execution`: 拆分 `@mharness/session` 零驱动核心与 `@mharness/session-sqlite` WAL 子包，内聚 200ms 写缓冲与 `revision` 令牌，移除未知事务对账、每会话锁文件、启动全扫与 `#storageBlocked` 在线恢复状态机，将离线中断恢复确定性化，并补充契约测试套件及 JSONL 无损导入导出与 `/export` 流式接口要求。
- `tool-governance`: 将工具结果修剪从 `commitStaged` 逆向暂存三态提交改为统一单轨 `Session.appendBatch + flush()` 保序提交与检查点 fail-closed 拦截。
- `execution-streaming`: 将会话目录元数据检查点解耦至 `SessionProjectionStore`，将新建会话收敛为落盘后经 `session/created` 统一广播 `api-session/added`（下线 `503 session_creation_unknown` 与 `api-session/removed` 创建撤回分支），并明确冷 `follow` 有界只读配平缓存与 `onLoaded` 后缀补放衔接规则。

## Impact

- 包结构与依赖：新增 `packages/session-sqlite`（`@mharness/session-sqlite`），更新 `pnpm-workspace.yaml`、`packages/session`、`apps/server` 与 `apps/web` 引用；清理 `packages/session/src/storage/sqlite.ts` 及关联遗留测试。
- HTTP 与 SSE 契约：新增 `GET /api/sessions/:sessionId/export`（`application/x-ndjson` 附件下载）；移除 `POST /api/sessions` 的 `503 session_creation_unknown` 响应契约与目录 SSE 的 `api-session/removed`（`creation-failed`）帧分支。
- 领域文档：同步更新根目录 `GLOSSARY.md` 与 `docs/adr/0001-instance-local-session-directory-recovery.md`。
