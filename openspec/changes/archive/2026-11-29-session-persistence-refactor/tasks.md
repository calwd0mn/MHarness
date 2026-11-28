# Tasks

## 1. 核心契约提纯、内聚写缓冲与确定性恢复（`@mharness/session`）

- [x] 1.1 在 `@mharness/session` 更新 `SessionPersistence`、`SessionPersistenceSnapshot`（新增确定性 `revision`、移除内嵌 `listMetadata`）与 `SessionProjectionStore` 接口，移除 `SessionCreationCleanupError` 与 `creationVerifier`，并通过 `pnpm --filter @mharness/session run typecheck` 验证核心包保持零数据库驱动依赖
- [x] 1.2 在 `@mharness/session` 将 200ms 固定窗口写缓冲与目录检查点非阻塞节流协调器内聚进 `SessionHandle.bind` 托管层（支持首次创建、累计 200 条、5 秒、`turn/end` 与 `close()` 触发），扩展 `Session.appendBatch` 支持成对的 `compaction/prune` + 替换 `tool/result` 并移除 `Session.commitStaged` / `reconcileStaged` / `stagedOccupied`，运行 `@mharness/session` 缓冲与节流单元测试确认窗口合并、失败留队自愈及投影异常隔离通过
- [x] 1.3 将 `packages/session/src/recovery.ts` 离线中断恢复改为 100% 确定性纯函数（`time` 复用持久前缀末尾事件的 `time`，合成工具错误 `message.id` 采用 `interrupted-tool-result-${callId}-${seq}`），并运行恢复单元测试验证只读投影与写恢复生成的收尾事件逐字节完全一致
- [x] 1.4 在 `@mharness/session` 实现后端无关的 `runSessionPersistenceConformanceSuite`、`runSessionProjectionStoreConformanceSuite` 以及无损 `exportSessionJsonl` / `importSessionJsonl`（首行 `session/header` + 逐行原始 `SessionEvent`），对内存存储实现运行完整契约测试套件与 JSONL 往返/损坏拒绝测试并确认全部通过

## 2. 独立 SQLite WAL 存储子包与遗留清理（`@mharness/session-sqlite`）

- [x] 2.1 新建 `packages/session-sqlite`（`@mharness/session-sqlite`），配置 `WAL` + `synchronous = NORMAL`、同库异表（`mh_sessions`、`mh_events` 与 `mh_session_projections`）、基于 `isTransaction` 的回滚确认与写连接退役机制、按批 `setImmediate` 冷读让出、数据库级单实例锁与进程内 `writers` 互斥，并对旧版不兼容数据库结构执行 fail-fast 拒绝；运行注入 `@mharness/session` 的持久化与投影契约测试套件，以及覆盖「`COMMIT` 异常后事务仍活动（显式 `ROLLBACK` 后可重试）」「SQLite 已自动回滚（不重复 `ROLLBACK` 可重试）」「显式回滚无法确认时写连接退出写路径且禁止重放未确认批次」三类事务状态测试、实例锁测试与旧库拒绝测试确认全部通过
- [x] 2.2 删除 `@mharness/session` 中遗留的 `packages/session/src/storage/sqlite.ts`、旧 `sqlite-persistence.ts`、`.locks/session-*.sqlite` 每会话锁文件实现及相关废弃测试，运行 `pnpm --filter @mharness/session test`（或对应 vitest/node 测试命令）与 `typecheck` 确认无残留引用

## 3. 服务端单轨写入统一、确定性创建发布与惰性冷读衔接（`apps/server` & `apps/web`）

- [x] 3.1 重构 `apps/server` 的工具结果修剪与压缩结算链路，将 `commitToolResultPruning` 切换为单轨 `Session.appendBatch + session.flush()`，下线 `ReActAgent.#storageBlocked`、`recoverStorage()`、`#repairStorage()`、`storageOpen` / `blockStorage` 与 `unsettled` 待核对分支；运行服务端压缩、修剪与检查点故障测试确认回滚时 fail-closed 中止当前操作且恢复后队首按序自愈落盘
- [x] 3.2 重构会话创建、目录与前后端契约：`POST /api/sessions` 以空会话头同步 WAL 提交为成功边界（头提交失败回 500；头提交成功后最佳努力写入初始目录投影并关闭写句柄，投影或关闭报错仅告警），随后经 `SessionStore` 触发 `session/created`（派发后立即 `release`）与 Fork 统一驱动 `SessionDirectory` 广播 `api-session/added`；全栈移除 `#temporary` / `#unknown`、创建核实轮询、`503 session_creation_unknown` 与 SSE `api-session/removed (creation-failed)`，同步更新根目录 `GLOSSARY.md` 与 `docs/adr/0001-instance-local-session-directory-recovery.md`，并运行服务端与 Web 目录/创建测试（含头提交失败 500 及头提交后投影/关闭失败仍回 201 并广播场景）确认通过
- [x] 3.3 移除 `apps/server/src/app.ts` 旧 `createApp` 及 `onReady` 启动全库写打开扫描，接入 `@mharness/session-sqlite` 与按 `(sessionId, revision)` 键控的有界冷观察缓存（冷 `follow` 零写库、不后台预热创建 `ReActAgent`），并在 `follow.ts` 的 `agents.onLoaded` 交接处补放 `events.slice(cursor + 1)` 构造期后缀；运行启动、冷订阅未闭合会话及冷转热激活集成测试确认无假死审批且无缺号断流
- [x] 3.4 在 `apps/server` 新增只读流式诊断导出路由 `GET /api/sessions/:sessionId/export`（按批 `setImmediate` 输出 `application/x-ndjson; charset=utf-8` 附件，覆盖 `200` 无损导入往返、`400` 非法参数与 `404` 不存在），运行路由集成测试确认响应头、流式内容及重放校验通过

## 4. 全仓联调验收

- [x] 4.1 运行全仓类型检查（`pnpm -r run typecheck`）与 `@mharness/session`、`@mharness/session-sqlite`、`@mharness/server`、`@mharness/web` 全量测试套件，确认所有包构建、契约隔离与端到端回归测试全部通过

## Workflow follow-up

- 开发验证完成后执行两次独立只读代码审查并等待用户修复决策。
- 归档前执行设计溯源检查（评估是否将单轨 WAL 持久化与投影分治沉淀为新 ADR），并在获得明确指令后归档 `session-persistence-refactor`。
