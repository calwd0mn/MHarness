# Design

## Context

见 `proposal.md - Why`。当前仓库中同时存在历史遗留的 `packages/session/src/storage/sqlite.ts`（`user_version = 0`）与事件溯源主栈 `packages/session/src/storage/sqlite-persistence.ts`（`user_version = 2`）。现行主栈使用默认回滚日志和单写连接，围绕“事务提交结果未知”构建了 `#reconcile` 逐条 JSON 对账、工具修剪 `commitStaged` 三态逆向暂存、`creationVerifier` 后台轮询、`.locks/session-*.sqlite` 每会话锁文件群、`ReActAgent.#storageBlocked` 在线恢复，以及 `app.ts` `onReady` 启动全库写打开恢复循环，同时把 `mh_session_list_metadata` 耦合进了 `SqliteSessionPersistence`。

MHarness 定位为面向多运维人员、具备组织/场馆权限与工具副作用治理审计的物联平台服务端底座，需保留关系型数据库作为权威存储，同时为后续接入 PostgreSQL 和外层业务归属表留出零侵入边界。

## Goals / Non-Goals

**Goals:**

- 将 `@mharness/session` 提纯为零数据库驱动依赖的核心包，把 SQLite WAL 实现隔离到独立子包 `@mharness/session-sqlite`，并提供后端无关的持久化与投影契约测试套件。
- 统一所有会话事件（含工具结果修剪与摘要压缩）进入单轨“内存同步接受 -> 核心层内聚 200ms 保序写缓冲 -> 显式 `flush()` 屏障”路径，下线未知事务对账与 `#storageBlocked` 在线恢复状态机。
- 将权威事件存储（`SessionPersistence`）与通用目录投影存储（`SessionProjectionStore`）接口分治、同库异表，收敛创建发布链路到落盘确认后的 `session/created`，并实现 `O(1)` 启动、纯只读冷查看缓存、确定性离线修复与无损 JSONL 诊断导入导出。

**Non-Goals:**

- 本次变更不实现 `@mharness/session-pg`（PostgreSQL 驱动包）本身，仅通过纯异步契约与 Conformance Suite 锁定其接入边界。
- 不实现多租户 `userId` / `orgId` 鉴权、会话删除/归档或聊天历史分页；不在 `@mharness/session-sqlite` 中维护旧版 `user_version` 自动迁移脚本。
- 不在建立冷 `follow` 订阅时后台预热创建常驻 `ReActAgent`。

## Decisions

### 1. 包边界拆分与同库异表、接口分治

将存储契约与具体数据库驱动彻底解耦：

```text
packages/session (@mharness/session)
├── contracts          (纯浏览器安全 Zod Schema 与传输类型，零 Node/DB 依赖)
├── server             (Session, SessionStore, 确定性 recovery, 内聚写缓冲基类,
│                       SessionPersistence / SessionProjectionStore 抽象接口,
│                       JSONL 无损导入导出, Memory 实现)
└── testing            (runSessionPersistenceConformanceSuite,
                        runSessionProjectionStoreConformanceSuite)

packages/session-sqlite (@mharness/session-sqlite)
└── SqliteSessionDatabase / SqliteSessionPersistence / SqliteSessionProjectionStore
    (node:sqlite DatabaseSync + WAL + synchronous=NORMAL + 实例锁)
```

1. **同库异表、接口分治**：同一 SQLite 数据库文件内，`SessionPersistence` 仅拥有权威会话头表 `mh_sessions` 与追加事件表 `mh_events`（完全不感知 `blank`、`lastPromptAt` 等业务摘要）；独立的 `SessionProjectionStore` 拥有 `mh_session_projections` 表（记录 `session_id`、`blank`、`last_prompt_at`、`event_count`、`inherited_count`）。`SessionHeader` 保持业务中立（仅 `sessionId`、`createdAt` 及分支谱系），未来物联平台的 `userId`、`orgId` 与工单关联放在 `apps/server` 外层投影或业务绑定表。
2. **干净 WAL Schema 与旧库 fail-fast**：`@mharness/session-sqlite` 使用全新的单一 Schema 版本并开启 `PRAGMA journal_mode = WAL`、`PRAGMA synchronous = NORMAL`、`PRAGMA foreign_keys = ON`。打开已有非空数据库若 `user_version` 不匹配或表结构不兼容，直接 fail-fast 抛错拒绝启动，不维护多版本运行时迁移代码；旧版遗留 `packages/session/src/storage/sqlite.ts` 与旧 `createApp` 一并移除。
3. **主线程同步驱动与大日志分批让出**：`@mharness/session-sqlite` 在主线程使用 `DatabaseSync`（不引入 `worker_threads` 跨线程序列化开销）。写路径单批事务仅追加当前 200ms 窗口事件；冷读完整长历史（`handle.read()` 与 `/export`）按固定批大小（如 500 条）分页查询，并在批次间通过 `setImmediate` 让出事件循环，避免单次大会话读取阻塞其他并发连接的 SSE 心跳与请求。

### 2. 核心层内聚 200ms 写缓冲、`revision` 令牌与目录投影节流协调

为避免每个存储后端重复实现复杂的定时器与排空状态机，缓冲与节流统一放在 `@mharness/session` 核心层：

```ts
interface SessionPersistenceSnapshot {
  readonly header: SessionHeader;
  readonly inheritedEventCount: number;
  readonly eventCount: number;
  readonly revision: string;
}

interface SessionProjectionRecord {
  readonly sessionId: string;
  readonly eventCount: number;
  readonly inheritedEventCount: number;
  readonly metadata: SessionListMetadata;
}

abstract class SessionProjectionStore {
  abstract get(sessionId: string): Promise<SessionProjectionRecord | undefined>;
  abstract list(): Promise<ReadonlyMap<string, SessionProjectionRecord>>;
  abstract put(record: SessionProjectionRecord): Promise<void>;
}
```

1. **句柄内聚绑定**：`SessionHandle` 提供标准写侧绑定入口 `bind(session: Session, options?: { onError?: (error: unknown) => void }): void`，内部封装 200ms 固定窗口批处理缓冲与串行排空链，替代外置 `SessionWriter` 与 `SqliteSessionPersistence.bindWriter` 具体类检查。`session.flush()` 排空当前会话待写批次并调用底层存储屏障且校验持久长度覆盖 `session.seq`；`handle.close()` 先排空缓冲再释放单会话写入所有权。
2. **存储子包保持无定时器确定性原语**：底层后端句柄只需实现确定性的延迟物化创建、原子批次追加、范围读取、空头 `flush()` 与幂等 `close()`。`SessionPersistenceSnapshot.revision` 由已提交会话身份与当前已提交 `eventCount`（及实例内单调提交代数或头摘要）确定性编码，任意新批次落盘后 `revision` 必定变化。
3. **非阻塞目录检查点协调器**：`@mharness/session` 提供目录检查点协调器，根据已提交前缀推进 `SessionProjectionStore.put()`，触发时机保持为：空会话/分支首次创建提交、累计新增 200 条已提交事件、距首条未保存已提交事件满 5 秒、已提交批次包含 `turn/end`、以及写句柄关闭。投影写入失败仅调用诊断告警回调，绝不使权威会话头创建、事件提交或 `session.flush()` 失败；冷目录查询若发现投影缺失、无效或 `eventCount` 落后于 `SessionPersistenceSnapshot.eventCount`，沿用 `blank: false`、`updatedAt: createdAt` 安全回退。

### 3. 单轨写入统一、SQLite 事务状态回滚确认与 `#storageBlocked` 下线

依据 SQLite 官方事务错误处理规则（`sqlite3_get_autocommit()`，对应 `node:sqlite` 的 `db.isTransaction`），按原序号重试失败批次前必须先确认原写事务已完整回滚：

1. **写事务异常的三分支状态协议与写连接退役**：
   - **事务仍活动（`db.isTransaction === true`）**：如 `COMMIT` 或语句执行遇 `SQLITE_BUSY` 抛错但事务未关闭，存储层立即执行 `db.exec("ROLLBACK")` 并验证 `!db.isTransaction`，确认完整回滚后写连接保持可用，失败批次允许后续按原序号重试；
   - **SQLite 已自动回滚（`db.isTransaction === false`）**：如 `SQLITE_FULL`、`SQLITE_IOERR`、`SQLITE_NOMEM` 等触发引擎自动回滚，存储层识别已不在事务中，不再重复执行 `ROLLBACK`（避免无活动事务报错掩盖状态），直接确认为已回滚，失败批次允许后续按原序号重试；
   - **显式回滚无法确认（`ROLLBACK` 抛错或执行后 `db.isTransaction` 仍为 `true`）**：存储层立即调用 `db.close()` 并将写连接标记为永久退役（`writeRetired = true`）退出写路径，后续该存储实例上的任何写操作（`create`、写 `open`、`append`、`flush`）均直接以写连接已退役错误 fail-closed 拒绝，绝不将回滚未确认的批次当作普通失败重放（独立只读 `reader` 连接仍可继续读取已提交 WAL 快照）。
2. **工具结果修剪并入单轨 `appendBatch + flush`**：`Session.appendBatch` 允许成对的 `compaction/prune` 与紧随其后的单节点替换 `tool/result`（由 `#assertPruneComplete()` 保证不能出现孤立 `prune`）。`commitToolResultPruning` 简化为返回 `{ status: "unchanged" } | { status: "pruned"; events: readonly SessionEvent[] }`，内部直接调用 `session.appendBatch(...)` + `await session.flush()`。彻底删除 `Session.commitStaged`、`reconcileStaged`、`StagedCommitResult` 与 `stagedOccupied`。
3. **保序留队自愈与检查点 fail-closed**：事件批次一旦同步通过 `Session` 校验，立即进入内存日志、更新 `surface` 并保序入队。若后续后台排空或显式 `session.flush()` 失败：
   - 失败批次保留在写缓冲队首，并暂停自动定时排空；
   - `flush()` 异常直接向调用方传播：在 `preStep`、`recoverContextOverflow`、`modelTurn` 或 `/compact` 中触发检查点失败，立即阻止后续模型调用与工具执行（调用次数为 0），发出 `agent/error` 并将错误收尾事件（如失败的 `compaction/end`、`turn/end`）按序排入同一写队列尾部；
   - 仅当写连接已确认原事务完整回滚（上述前两分支）时，后续新请求、`session.flush()` 或 `handle.close()` 才会按序重试队首积压批次（底层瞬时故障恢复即原 `seq` 落盘自愈）；若属第三分支写连接已退役，则持续在检查点直接报错拒绝。
4. **清理未知结局防御状态机与每会话锁文件**：移除 `#reconcile` 在线逐条 JSON 对账、`ReActAgent.#storageBlocked`、`recoverStorage()`、`#repairStorage()`、`#intents`、`storageOpen` / `blockStorage` 以及 `CompactionSettlementResult` 的 `unsettled` 分支。同时移除 `.locks/session-*.sqlite` 每会话锁文件目录与后台清理定时器，由数据库级单实例文件锁（防多在线进程写同一库）配合进程内 `writers: Set<string>` 注册表保证单会话唯一写入权（只读句柄不占 `writers`）。

### 4. 空会话确定性落盘与统一 `session/created` 目录广播

保持「新建空会话立即落盘、重启不丢」的产品承诺，同时消除抢跑广播带来的撤回补偿链路：

1. `POST /api/sessions` 以空会话头提交作为唯一成功边界：获取写句柄并同步完成空会话头 WAL 提交；若头提交失败回滚，直接返回 `500 { code: "session_creation_failed" }`，不产生任何目录副作用。头一旦确认提交，最佳努力写入初始 `{ blank: true, lastPromptAt: null, eventCount: 0 }` 目录投影并关闭写句柄——投影写入或 `handle.close()` 报错仅记录服务端告警，不阻断后续发布与 `201` 响应。
2. 头提交确认后，通过共享 `SessionStore` 执行 `prepare(header)` -> `publish(session)` -> `release(session)`（空会话仅借同步发布通道触发 `session/created`，派发完毕立即释放内存索引引用，不创建或常驻 `ReActAgent`）。Fork 会话继续在首次批次落盘确认后调用 `publish(session)`。
3. `SessionDirectory` 唯一监听 `session/created` 注册条目并广播 `api-session/added`，彻底消除此前 `commands.ts` 旁路直调 `directory.register` 的双轨割裂。
4. 全栈移除 `SessionDirectory.#temporary` / `#unknown`、`SessionCreationController` 后台核实轮询、`SessionCreationCleanupError`、`creationVerifier`、HTTP `503 session_creation_unknown` 响应及目录 SSE 的 `api-session/removed (reason: "creation-failed")` 帧分支，并同步更新 `GLOSSARY.md` 与 `ADR 0001`。

### 5. 按需惰性恢复、确定性中断修复与冷 `follow` 无缝交接

移除 `app.ts` `onReady` 启动时遍历 `persistence.list()` 逐个写打开恢复的全库扫描，使服务启动耗时降为与历史会话总数无关的常数级，并通过三项配合解决冷查看崩溃遗留会话的一致性：

1. **修复纯函数 100% 确定性化**：在 `packages/session/src/recovery.ts` 中，离线中断恢复不再调用 `Date.now()` 和 `randomUUID()`——所有合成收尾事件（`compaction/end`、`command/done`、错误 `tool/result`、`step/end`、`turn/end`）的 `time` 统一取持久前缀最后一条真实事件的 `last.time`，合成错误 `tool/result` 的 `message.id` 统一取 `interrupted-tool-result-${callId}-${seq}`。给定同一持久前缀，只读内存投影与后续写恢复落盘算出的收尾事件逐字节完全相等。
2. **读路径 100% 纯只读 + `(sessionId, revision)` 有界缓存**：
   - `GET /api/sessions/:sessionId` 与 `GET /api/sessions/:sessionId/export` 严格读取并返回物理已提交前缀及真实持久 `cursor`；
   - 在线后端的冷 `follow` 在会话尚未加载 `ReActAgent` 时，先调用 `persistence.stat(sessionId)` 校验 `revision`，命中进程内有界 LRU 冷观察缓存（如容量 32）则直接复用，未命中则通过只读句柄读取已提交前缀并在内存拼接确定性 `recoveryClosers` 生成闭合 `snapshot`（`cursor` 指向闭合末尾）。全程零数据库写入、不争抢写锁、**也不后台预热创建常驻 `ReActAgent`**。
3. **`agents.onLoaded` 构造期后缀补放**：当用户随后发消息或执行 `/compact` 触发 `AgentManager.load(sessionId)` 时，`#load` 取得写句柄，落盘完全相同的确定性收尾事件并构造 `Session`。`follow.ts` 的 `onLoaded` 回调在挂载实时监听的同时，提取 `agent.session.snapshot().events.slice(cursor + 1)` 插回待发帧队列头部，并保留 `event.seq <= cursor` 幂等跳过——若冷 `follow` 首帧已发过确定性收尾事件则零重发直接衔接新 Turn，若并发加载交错也能无缝补齐中间序号，绝不触发缺号断流。

### 6. JSONL 无损导入导出与流式诊断下载

在 `@mharness/session` 提供与数据库驱动解耦的逻辑日志序列化工具：

1. **行格式规范**：
   - 第 1 行：`{"type":"session/header","version":1,"header":<SessionHeader>,"inheritedEventCount":<number>}\n`；
   - 第 2 行起：按 `seq` 从 `0` 连续递增，每行一条经校验的原始 `SessionEvent` JSON（`\n` 结尾）。
   - `exportSessionJsonl` 与 `importSessionJsonl` 支持流式/全量读写且保证 100% 无损往返，`importSessionJsonl` 通过与恢复一致的 `Session` 重放校验（校验头、继承边界、`seq` 连续性与 `surface` 完整性）。
2. **只读流式导出路由**：`GET /api/sessions/:sessionId/export` 先校验路径参数（非法返回 `400`），打开只读句柄（不存在返回 `404`），先写出首行 `session/header`，再按每批 500 条读取已提交事件并穿插 `setImmediate` 流式写出 NDJSON。响应头固定为 `Content-Type: application/x-ndjson; charset=utf-8`、`Content-Disposition: attachment; filename="session-<safeSessionId>.jsonl"`、`Cache-Control: no-store`。鉴权凭据本不进入 `SessionEvent`，导出保持事件无损以支持离线重放与回归测试快照。

## Risks / Trade-offs

- **[主线程同步 SQLite I/O]** → 开启 `WAL` + `synchronous = NORMAL` 并合并 200ms 写批次，单次写事务为亚毫秒级；超长历史冷读与 `/export` 按 500 条分批加 `setImmediate` 让出事件循环；高并发多实例场景由未来 `@mharness/session-pg` 承接。
- **[单轨修剪入队后若磁盘写满，内存 `surface` 已先行更新]** → `session.flush()` 屏障保证在持久化确认前绝不发起任何依赖该 `surface` 的模型请求或工具执行，当前 Turn 立即 fail-closed 报错收尾；已确认回滚的队首批次在磁盘恢复后自动按原 `seq` 补齐落盘，若显式回滚无法确认则永久退役写连接退出写路径，绝不重放未确认批次。
- **[不维护旧版 SQLite Schema 自动迁移]** → 启动检测到旧版 `user_version` 时给出清晰错误提示，开发/演示环境删除旧本地库重建或使用 JSONL 离线导出/导入迁移指定会话。
- **[目录投影异步非阻塞写入可能在极端崩溃时落后于事件表]** → 冷目录恢复比较投影 `eventCount` 与会话真实已提交 `eventCount`，落后或缺失时自动回退为 `blank: false`（保证有聊天记录的会话绝不被误藏），无需扫描事件正文。

## Migration Plan

1. 新增 `packages/session-sqlite` 并纳入 workspace 构建与类型检查；在 `@mharness/session` 落地新契约、内聚写缓冲、`SessionProjectionStore`、JSONL 工具及 Conformance Suite。
2. 迁移 `apps/server` 与 `apps/web`：接入 `@mharness/session-sqlite` 与独立目录投影协调器，切换工具修剪至单轨 `appendBatch + flush`，移除 `#storageBlocked`、`onReady` 全扫、`503 session_creation_unknown` 与 `api-session/removed` 创建撤回分支，补充冷 `follow` 缓存、`onLoaded` 后缀补放与 `/export` 路由。
3. 删除遗留 `packages/session/src/storage/sqlite.ts`、旧 `createApp`、每会话锁文件实现及废弃测试，同步更新 `GLOSSARY.md` 与 `ADR 0001`。开发环境如存在旧版 `.sqlite` 文件，清理重建或离线导出为 `.jsonl` 后导入新库。
