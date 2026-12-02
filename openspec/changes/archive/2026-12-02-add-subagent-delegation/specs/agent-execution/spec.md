# Spec Delta

## ADDED Requirements

### Requirement: 子会话元数据持久化与按父查询
会话元数据 SHALL 支持子会话身份字段，包含 `kind: "subagent"`、`parentSessionId`、`parentCallId`、`agentProfile`、`title` 与非负安全整数 `delegationDepth`。持久化存储 SHALL 原子保存上述元数据并提供按 `parentSessionId` 查询直接子会话清单的能力。当 SQLite 持久化子包打开与新表结构或 `user_version` 不兼容的旧库时 SHALL 立即报错拒绝启动。

#### Scenario: 创建并重读持久化子会话元数据
- **WHEN** 服务端创建带有完整子会话身份字段的持久化子会话并按父会话标识查询子清单
- **THEN** 查询结果包含该子会话的 `sessionId`、`parentCallId`、`agentProfile`、`title`、`delegationDepth` 与时间戳

### Requirement: 子会话顶层目录隐藏与只读写保护
会话目录 SHALL 过滤所有 `kind: "subagent"` 的会话，不将其列入顶层会话目录基线，也不广播顶层 `api-session/added` 事件。服务端 HTTP 写入口（`POST /messages`、`POST /inbox/:itemId/actions`、`POST /compact`、`POST /fork`、`POST /cancel`）对子会话 SHALL 一律 fail-closed 拒绝并返回 `409 subagent_read_only`，同时保留只读观察接口（`GET`、`/follow`、`/export`）与审批答复接口（`POST /approvals/:id`）可用。

#### Scenario: 子会话不进入侧栏顶层目录
- **WHEN** 父会话派生持久化子会话后，客户端获取会话目录快照或订阅目录事件流
- **THEN** 顶层目录不包含该子会话条目，也不向顶层目录广播其新增或状态事件

#### Scenario: 外部直接向子会话提交写操作被拒绝
- **WHEN** 客户端直接对子会话调用 `POST /messages`、`/inbox/:itemId/actions`、`/compact`、`/fork` 或 `/cancel`
- **THEN** 服务端拒绝执行并返回 `409 subagent_read_only`，子会话日志与运行状态不受影响

#### Scenario: 子会话允许只读观察与审批答复
- **WHEN** 客户端对子会话调用 `GET /api/sessions/:id`、`GET /follow`、`GET /export` 或 `POST /approvals/:approvalId`
- **THEN** 服务端按既有契约正常提供只读历史、实时流、诊断导出或持久化审批决定
