# Proposal

## Why

MHarness 当前仅支持纯文本用户输入，无法在对话中上传图片进行多模态理解，也无法附加代码、日志、CSV 等通用文件供 Agent 按需读取。随着 `pi-ai` 通用模型适配（ADR 0005）与会话日志 Inbox（ADR 0006）归档落地，现在需要引入一套既保持事件日志轻量、又与多提供方路由和队列调度严丝合缝的图片与通用文件附件能力。

## What Changes

- 引入双轨持久化内容块模型：`ImageBlock`（`ImageAttachmentRef`）与 `FileBlock`（`FileAttachmentRef`），会话事件日志、Inbox 与导出流只保存不透明引用与轻量元数据，绝不内联 base64、原始二进制、宿主机路径或易过期 URL。
- 定义 `AttachmentStore` 存储抽象及首版本地内容寻址目录实现（不可变原始字节去重落盘），并支持后续无缝替换为云端 S3/OSS 对象存储。
- 新增统一两阶段流式 HTTP 上传端点与内存短期暂存凭证（`receiptId`），兼容 ADR 0003 纯惰性会话创建（支持欢迎态无 `sessionId` 先上传并在首条消息提交时绑定归属），并提供受会话引用归属校验的授权下载/预览接口。
- 扩展 `POST /api/sessions/:sessionId/messages` 的 `content` 块数组支持 `{ type: "attachment", receiptId }` 与“无文本、仅附件”提交；在 `ReActAgent.prompt()` 串行临界区按“先查 `requestId` 去重 → 校验锁定 `receiptId` → 校验路由视觉能力 → 落盘后退休凭证”的顺序保证重试幂等。
- 在请求组装与模型层区分两轨：`ImageBlock` 仅对支持 `image` 模态的路由经 `pi-ai` 内联发送，历史图片切换至纯文本模型时确定性降级为占位文本；`FileBlock` 永不进入任何 LLM Adapter，由请求组装层无条件投影为确定性 handle 文本。
- 新增极简内置只读工具 `read_attachment`（`sideEffect: "read-only"`，免审批），仅可读取当前会话已提交事件引用的附件元信息及分段 UTF-8 文本（带 `32 KiB` 硬上限），并预留未来沙箱只读挂载的演进路径。
- 扩展 `token-meter`、Compaction、Fork、Inbox 队列编辑（禁止编辑态增删附件）及 Web Composer / 消息流 / `QueueDock`（选文件/粘贴/拖拽、并发上传与门禁、图片缩略图与原图 Lightbox、通用文件芯片下载与纯附件侧栏兜底标题）。

## Capabilities

### New Capabilities

- `session-attachments`: 附件存储抽象与本地内容寻址实现、两阶段流式上传与暂存凭证、双轨内容块（`ImageBlock` / `FileBlock`）与准入校验、会话授权读取，以及内置只读 `read_attachment` 工具与沙箱演进边界。

### Modified Capabilities

- `agent-execution`: 扩展 `prompt` 受理含附件凭证与幂等顺序、视觉模型前置拦截与历史图片降级、`FileBlock` 请求组装层 handle 投影、`token-meter` 差异化计量、含附件队列项编辑限制，以及 Compaction / Fork / Export 附件边界。
- `execution-streaming`: 扩展 Web 附件上传并发与草稿提交门禁、Composer 纯附件发送、消息流与 `QueueDock` 缩略图/原图 Lightbox/文件芯片下载，以及纯附件首条入队的侧栏标题兜底。

## Impact

- 涉及 `packages/session` 的事件、Inbox 与 HTTP 契约（`user/message`、`agent/inbox/spliced`、`promptRequestSchema` 及新增附件引用 schema）。
- 涉及 `apps/server` 的附件存储与路由模块、`AgentManager` / `ReActAgent` 受理与能力校验、`request-projection` / `pi-ai` 上下文转换、`token-meter`、压缩摘要及内置工具注册。
- 涉及 `apps/web` 的 Composer 上传协调、草稿附件栏、消息流与 `QueueDock` 图片/文件渲染、原图 Lightbox 及侧栏标题提取。
- 零新增原生二进制依赖（首版图片精简直存，纯 JS 校验头部与尺寸元信息）。
