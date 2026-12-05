# MHarness

本地 Agent Harness 系统（React 19 / Vite + Fastify + 共享 Zod 协议 + 单轨 SQLite WAL）。开发环境需要 **Node.js 24** 和 **pnpm 10**，Windows 下推荐使用 PowerShell 7（`pwsh`）。

## 快速开始

```powershell
pnpm install
pnpm dev
```

打开 `https://127.0.0.1:5173` 即可开始问答：

- Vite 为本地开发生成自签名证书，浏览器首次访问提示证书未受信任时确认本机地址后继续即可。
- 本地 HTTPS 通过 HTTP/2 多路复用目录 SSE、会话 follow SSE 与普通 `/api` 请求，并代理至本机 Fastify（默认 `http://127.0.0.1:3000`）。
- 后端启动时自动加载仓库根目录的 `.env`（进程已有环境变量优先）。未配置模型 Provider 且未配置 `config/models.json` 默认路由时，默认回退到内置 `mock` Adapter。

## 工作区结构

| 路径 | 职责 |
| --- | --- |
| `apps/server` | Fastify HTTP/SSE 服务、Agent Loop（`ReActAgent`）、模型运行时与 Adapter（`pi-ai` / `deepseek` / `mock`）、附件存储、工具治理与审批、子 Agent 委托 |
| `apps/web` | React + Vite 前端工作区（纯惰性会话创建、实时流式渲染、草稿附件上传、Inbox 队列、Approval Dock、子会话只读钻取） |
| `apps/mock-mcp` | 模拟 MCP Streamable HTTP 服务，内置 SQLite 幂等台账与故障注入，用于审批与工具副作用联调 |
| `packages/session` | 会话核心状态机、事件/快照/队列/附件共享 Zod 契约（`@mharness/session/contracts`）与服务端运行时（`@mharness/session/server`） |
| `packages/session-sqlite` | 单轨 SQLite WAL 持久化实现、目录投影存储与单实例文件锁 |
| `packages/protocol` | 共享基础协议类型与校验边界 |
| `config` | 本地端口/超时配置（`local.ts`）、健康检查 Schema（`health.ts`）与多提供方模型配置示例（`models.example.json`） |
| `docs/adr`、`GLOSSARY.md` | 长期架构决策记录（ADR 0001–0007）与共享领域术语表 |

## 核心能力

- **多提供方模型路由与直连 DeepSeek（ADR 0005）**
  - 支持通过 `config/models.json`（参考 `config/models.example.json`，可用 `MHARNESS_MODELS_CONFIG` 指定路径）配置基于 `@earendil-works/pi-ai` 的多提供方模型目录，按模型动态解析上下文窗口、输出预留、推理档位与 `inputModalities`，并在跨阶段（准备 → 生成 → 同路由摘要）冻结快照。
  - 保留内置直连 `deepseek` Adapter（走 `/chat/completions`），默认声明 `inputModalities: ["text", "image"]`，接入 `AttachmentStore` 以 OpenAI `image_url` data URI 传输图片，并支持覆盖为纯文本路由。
- **单轨 SQLite WAL、惰性创建与 Commit-Before-Publish（ADR 0001–0004）**
  - 前端点击“新建会话”仅进入未选中欢迎态，提交首条消息时才惰性物化会话；侧栏隐藏空会话。
  - 在线 `Session` 通过串行 `commit()` / `commitBatch()` 先完成 SQLite 事务落盘再更新内存并发布 SSE，落盘失败时内存零污染。
  - 服务端启动仅 O(1) 恢复目录投影，崩溃遗留的未闭合会话在冷 follow 时提供确定性中断配平视图，按需加载时再惰性修复。
  - 支持流式 JSONL 无损导出（`GET /api/sessions/:sessionId/export`）。
- **会话待发队列（Inbox）与 Step 边界插话（ADR 0006）**
  - 会话运行期间提交的新消息持久化进入 `agent/inbox/spliced` 队列，支持排队等待下一 Turn（`next-turn`）或引导至当前 Turn 下一 Step（`next-step` / steering），并支持队列项编辑与移除。
  - 手动停止或异常结束时未消费队列条目保持停驻，直到后续新消息显式唤醒。
- **双轨会话附件与只读读取工具（ADR 0007）**
  - 上传走两阶段流式端点（`POST /api/attachments`）并签发短期内存暂存凭证 `receiptId`（兼容欢迎态惰性建会话与幂等重试），底层按内容寻址（`sha256:<64hex>`）存储于本地 `AttachmentStore`，日志仅保存轻量引用，绝不写入二进制或 base64。
  - **图片（`ImageBlock`）**：视觉路由内联传输；明确不支持图片的纯文本路由在提交前以 HTTP 400 `attachment/image-unsupported` 拦截并保留草稿，历史图片切换至纯文本路由时自动降级为确定性占位文本。
  - **通用文件（`FileBlock`）**：永不进入任何 LLM Adapter，由请求组装层无条件投影为句柄文本，供模型调用内置只读工具 `read_attachment` 按当前会话授权集按需读取。
- **工具治理、有界并发调度与审批**
  - 支持本地工具与远端 MCP Streamable HTTP 工具；输入由 Zod 导出同源 JSON Schema，输出经契约校验后派生模型内容与展示数据。
  - 同一批次内声明为并发安全的只读工具通过有界并发池并行执行，并按模型声明顺序落盘结果；支持协作式取消与超时预算（只读超时按 Turn 累计预算）。
  - 副作用工具通过独立 `ApprovalService` 与前端 Approval Dock 进行单次允许/拒绝审批，持久化绑定工具名、版本、`operationId` 与不可变参数。
- **子 Agent 委托（`delegate_task`）**
  - 默认注册 `delegate_task` 工具，可创建持久化子会话执行子任务；子会话在目录侧受只读保护，父会话 `follow` 流聚合子状态与子审批，前端支持只读钻取查看。
- **上下文压缩（`/compact` 与自动压缩）**
  - 空闲会话输入 `/compact` 可触发手动维护压缩；同时支持 Step 前压力预警自动压缩与 `CONTEXT_WINDOW_EXCEEDED` 自动溢出恢复。摘要替换仅影响后续模型上下文，原始记录仍可完整回看。

## 模型配置

### 方式一：静态多提供方配置（`config/models.json`）

复制 `config/models.example.json` 为 `config/models.json`（或通过 `MHARNESS_MODELS_CONFIG` 指定路径），配置 `default` 与 `providers`，并在 `.env` 或进程环境中填写对应 `apiKeyEnv` 指定的密钥。路由键名不能与内置保留路由 `mock`、`deepseek` 冲突（可通过 `catalogProvider: "deepseek"` 配置别名路由）。

### 方式二：直连 DeepSeek（环境变量）

参照 `.env.example` 在根目录创建 `.env` 或直接设置进程环境变量：

| 环境变量 | 说明 | 默认值 |
| --- | --- | --- |
| `MHARNESS_MODEL_PROVIDER` | 指定 Provider（`mock` / `deepseek` / `models.json` 中的路由键），优先级高于 `models.json` 的 `default` | `mock` |
| `DEEPSEEK_API_KEY` | 直连 DeepSeek 鉴权密钥（仅发往配置的端点，不写入日志或历史） | 无（必填） |
| `MHARNESS_MODEL_NAME` | 模型标识 | `deepseek-v4-pro` |
| `MHarness_BASE_URL` | 自定义 API 基础地址（HTTP/HTTPS，保留路径前缀并追加 `/chat/completions`，禁止含用户信息/查询/片段） | `https://api.deepseek.com` |
| `MHARNESS_MODEL_MAX_TOKENS` | 显式输出 token 上限 | 未设置 |
| `MHARNESS_MODEL_REASONING_EFFORT` | 推理档位：`none` / `low` / `high` / `max`（非 `none` 时不支持显式采样温度） | `none` |
| `MHARNESS_MODEL_TEMPERATURE` | 采样温度（0–2） | 未设置 |
| `MHARNESS_MODEL_STOP` | 停止序列（JSON 字符串数组） | 未设置 |
| `MHARNESS_MODEL_CONTEXT_WINDOW` | 本地上下文窗口声明（十进制正整数，用于压力判断，不改变发送参数） | 未设置 |
| `MHARNESS_MODEL_DEFAULT_OUTPUT_TOKENS` | 默认输出预留（十进制正整数，不改变发送参数） | 未设置 |
| `MHARNESS_SESSION_DB_PATH` | SQLite 会话数据库路径（相对仓库根目录解析，附件默认存放在同级 `attachments/` 目录） | `data/mharness-events.sqlite` |

#### PowerShell 7 最小验证示例

```powershell
$env:MHARNESS_MODEL_PROVIDER = 'deepseek'
$env:DEEPSEEK_API_KEY = [System.Net.NetworkCredential]::new('', (Read-Host 'DeepSeek API key' -AsSecureString)).Password
$env:MHARNESS_MODEL_MAX_TOKENS = '64'
$env:MHARNESS_SESSION_DB_PATH = Join-Path $env:TEMP ("mharness-deepseek-" + [guid]::NewGuid() + '.sqlite')
pnpm --filter @mharness/server dev
```

在另一个 PowerShell 7 窗口提交消息并查询历史：

```powershell
$api = 'http://127.0.0.1:3000/api'
$session = Invoke-RestMethod -Method Post -Uri "$api/sessions" -ContentType 'application/json' -Body '{}'
$body = @{ requestId = [guid]::NewGuid().ToString(); content = @(@{ type = 'text'; text = '请只回复两个字：你好' }) } | ConvertTo-Json -Depth 5
Invoke-RestMethod -Method Post -Uri "$api/sessions/$($session.sessionId)/messages" -ContentType 'application/json' -Body $body
Invoke-RestMethod -Uri "$api/sessions/$($session.sessionId)" | ConvertTo-Json -Depth 30
```

## 主要 HTTP / SSE 接口

默认前缀为 `/api`：

- **会话与目录**
  - `GET /api/sessions`：返回完整目录快照 `{ revision, sessions }`（不加载 Agent、不扫描事件正文）。
  - `GET /api/session-directory/events`：目录实时 SSE（首帧 `api-session/ready`）。
  - `POST /api/sessions`：创建会话并返回 `201 { sessionId }`。
  - `GET /api/sessions/:sessionId`：读取物理已提交历史前缀。
  - `GET /api/sessions/:sessionId/follow`：单会话 SSE。首帧是完整快照，后续推送已提交事件、Assistant 实时流和子 Agent 聚合更新。
    - `assistant-stream` 的 `chunk` 帧携带经校验的完整 `StreamChunk` 和服务端接收时间 `time`（毫秒），涵盖块边界、正文、推理、工具参数、用量和结束原因。
    - 生成中的快照通过 `assistantStream.activeAttempt.stream` 提供无损紧凑记录。客户端展开后校验分片数等于 `nextIndex`，再从该序号继续接收实时分片。
  - `GET /api/sessions/:sessionId/export`：流式导出会话 JSONL。
  - `POST /api/sessions/:sessionId/fork`：从指定会话历史派生分支会话。
- **消息、队列与控制**
  - `POST /api/sessions/:sessionId/messages`：提交文本或附件消息（幂等 `requestId`，运行中入队，返回 `202`）。
  - `POST /api/sessions/:sessionId/inbox/:itemId/actions`：对排队项执行 `edit`、`remove` 或 `steer`（使用 `operationId` 幂等去重）。
  - `POST /api/sessions/:sessionId/cancel`：取消当前活动 Turn 或维护压缩。
  - `POST /api/sessions/:sessionId/compact`：在空闲会话执行手动上下文压缩。
- **附件与审批**
  - `POST /api/attachments`：流式上传图片或文件附件并签发短期 `receiptId`。
  - `GET /api/sessions/:sessionId/attachments/:attachmentId`：按当前会话（含继承前缀）已提交引用集鉴权读取附件。
  - `POST /api/sessions/:sessionId/approvals/:approvalId/decision`：提交审批决定（`{ "outcome": "allowed-once" | "rejected" }`）。

## 模拟 MCP 工具

在一个 PowerShell 7 窗口启动模拟 MCP 服务（默认监听 `127.0.0.1:3101`，可通过 `MHARNESS_MOCK_MCP_PORT` 与 `MHARNESS_MOCK_MCP_DB_PATH` 覆盖）：

```powershell
pnpm --filter @mharness/mock-mcp dev
```

在另一个窗口显式启用 MCP 并启动应用：

```powershell
$env:MHARNESS_MCP_ENDPOINT = 'http://127.0.0.1:3101/mcp'
pnpm dev
```

`mock_read` 为只读免审批，`mock_write` 为需审批副作用工具并在独立 SQLite 台账中记录持久幂等结果（默认 `data/mock-mcp.sqlite`）。运行模拟服务自动化测试：

```powershell
pnpm --filter @mharness/mock-mcp test
```

## 验证与构建命令

在仓库根目录执行（PowerShell 7）：

```powershell
pnpm typecheck
pnpm --filter @mharness/server test
pnpm --filter @mharness/web test
pnpm --filter @mharness/web build
pnpm --filter @mharness/mock-mcp test
```

## 架构文档索引

- 领域术语：`GLOSSARY.md`
- 架构决策记录：
  - `docs/adr/0001-instance-local-session-directory-recovery.md`
  - `docs/adr/0002-single-track-wal-persistence-and-lazy-recovery.md`
  - `docs/adr/0003-lazy-session-creation-and-controlled-queue-boundary.md`
  - `docs/adr/0004-single-writer-commit-before-publish.md`
  - `docs/adr/0005-pi-ai-universal-adapter-and-model-routing-boundary.md`
  - `docs/adr/0006-session-log-inbox-and-step-boundary-steering.md`
  - `docs/adr/0007-dual-track-attachments-and-opaque-store-boundary.md`
