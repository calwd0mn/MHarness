# Design

## Context

参见 `proposal.md` 的动机。当前 MHarness 已具备：
- 单轨 SQLite WAL 持久化与按需恢复（ADR 0002）；
- 纯惰性会话创建与受控 `QueueDock`（ADR 0003）；
- 会话级串行提交先于发布与终态驱逐（ADR 0004）；
- `pi-ai` 通用多提供方路由与跨阶段模型快照冻结（ADR 0005），其 `MODALITY_GATE` 仅声明 `text` 与 `image` 两种原生输入模态；
- 会话日志 Inbox 与步间引导（ADR 0006），`promptRequestSchema` 已采用 `{ requestId, content: Array<...> }` 块数组结构，`ReActAgent.prompt()` 在串行临界区首位执行 `hasRequest(requestId)` 去重。

## Goals / Non-Goals

**Goals:**
- 建立双轨内容块（`ImageBlock` / `FileBlock`）协议，保持 SQLite 会话日志、Inbox、SSE 与 `/export` 始终轻量。
- 通过 `AttachmentStore` 抽象解耦存储介质，首版落地零外部依赖的本地内容寻址目录，并兼容未来云端 S3/OSS 对象存储。
- 用统一两阶段流式上传与短期内存暂存凭证 `receiptId` 兼顾大文件传输、安全归属校验与 ADR 0003 纯惰性会话创建。
- 保持 LLM Adapter 只处理 `text` 与 `image` 两类模态；通过请求组装层无条件投影 `FileBlock` 为确定性 handle 文本并配合内置只读 `read_attachment` 工具，首版即闭环支持任意通用文件。
- 与现有 `requestId` 幂等、Inbox 队列、Fork、Compaction、`token-meter` 与 Web Composer 无缝衔接。

**Non-Goals:**
- 不在首版引入 `sharp` 等原生图像处理依赖（不做光栅解码缩放、EXIF 扶正或路由级派生缓存）。
- 不接入各厂商原生 Files API（避免破坏 ADR 0005 跨提供方切换边界）。
- 不在首版实现服务端 PDF/Office 文档解析器或引用感知后台垃圾回收（GC）。
- 不允许在 Inbox 队列编辑态增删附件，不将宿主机任意磁盘路径暴露给模型。

## Decisions

### 1. 双轨内容块（`ImageBlock` vs `FileBlock`）与无条件文件投影边界

会话事件 `user/message.data.content`、`agent/inbox/spliced` 队列项内容及内部投影显式拆分：
- `ImageBlock`：`{ type: "image", attachment: ImageAttachmentRef }`，其中 `ImageAttachmentRef` 包含 `attachmentId`（`sha256:<hex>`）、`mediaType`（`image/png | image/jpeg | image/webp | image/gif`）、`bytes`、`width`、`height`、可选 `name`（已剥离路径与控制字符）。
- `FileBlock`：`{ type: "file", attachment: FileAttachmentRef }`，其中 `FileAttachmentRef` 包含 `attachmentId`（`sha256:<hex>`）、`name`、`bytes`、可选 `mediaType`。

请求组装层（Adapter 之前）对两轨采取不同策略：
- **`FileBlock` 永不进入任何 LLM Adapter**：对所有路由无条件投影为确定性文本 handle（标明 `attachmentId`、显示文件名、字节数、可选媒体类型及通过 `read_attachment` 按需读取的提示）。这使任意模型路由、压缩摘要与跨 Provider 切换行为完全一致。
- **`ImageBlock` 仅进入支持视觉的路由**：当本 Step 冻结的模型快照支持 `image` 模态时，Adapter 异步从 `AttachmentStore` 读取字节并转换为 `pi-ai` `ImageContent`；当路由明确不支持 `image` 时（如历史已含图片后切换至纯文本模型），请求组装层将其替换为确定性占位文本，不改写只追加历史日志。

*替代方案*：使用泛化 `AttachmentBlock` 或在 Adapter 接入厂商 Files API。前者模糊了视觉直传与按需文件读取的消费契约；后者引入厂商锁定与 TTL 失效问题，违背 ADR 0005。

### 2. `AttachmentStore` 抽象与本地内容寻址实现

定义薄存储接口 `AttachmentStore`（支持流式写入返回内容摘要与字节数、按 `attachmentId` 流式/缓冲读取、存在与完整性校验）。协议与事件日志只保存不透明 `attachmentId`，绝不暴露磁盘路径或签名 URL。

首版实现 `LocalAttachmentStore` 将纯原始字节按内容寻址写入实例数据目录 `data/attachments/v1/objects/<prefix>/<sha256>`（先写临时文件再原子重命名，只读不可变，相同内容天然去重）。授权读取端点 `GET /api/sessions/:sessionId/attachments/:attachmentId` 先校验目标会话已提交事件（含继承前缀）确实引用了该 `attachmentId`，通过后再流式返回字节并设置安全响应头（`X-Content-Type-Options: nosniff`，通用文件附 `Content-Disposition: attachment`）。

*替代方案*：将二进制存入 SQLite BLOB 表或首版强依赖 S3/MinIO。前者导致 WAL 写放大与锁竞争；后者增加单机部署门槛。通过 `AttachmentStore` 抽象即可在未来多实例云端部署时无痛切换 S3/OSS。

### 3. 统一两阶段流式上传、暂存凭证与纯惰性会话兼容

新增流式上传端点 `POST /api/attachments`（支持可选 `sessionId` 查询参数或表单字段，校验单文件/图片限额与图片 magic bytes / 宽高元信息），落盘成功后在服务端内存签发短期不透明凭证 `receiptId -> { sessionId: string | null, kind: "image" | "file", ref, expiresAt, lockedByRequestId?: string }`（默认 TTL 30 分钟，单次消费，重启失效）。

兼容 ADR 0003 纯惰性会话创建：
- 欢迎态（尚无 `sessionId`）上传时签发 `sessionId: null` 的暂存凭证；用户提交首条消息时，前端先 `POST /api/sessions` 创建会话，再携带该 `receiptId` 调用 `POST /api/sessions/:sessionId/messages` 完成归属绑定与消费。
- 已有会话内上传时，凭证直接绑定目标 `sessionId`，拒绝被其他会话消费。

*替代方案*：图片走 JSON base64 随消息提交、文件走两阶段上传（两套上传实现），或粘贴时即提前建空会话（破坏 ADR 0003）。统一两阶段流式上传只需维护一套进度、取消与背压机制。

### 4. 首版图片精简直存与限额基线

首版零原生图像处理依赖（不引入 `sharp`），通过纯 JS 校验 PNG/JPEG/WebP/GIF 文件头 magic bytes（确认真实格式与声明一致，拒绝 SVG 与远程 URL）并解析固有宽高元信息，满足限额后原样内容寻址落盘。

默认可配置准入限额：
- 图片：单图 `<= 10 MiB`、单消息最多 `10` 张、单消息图片总量 `<= 20 MiB`；
- 通用文件：单文件 `<= 50 MiB`；
- 单消息附件（图片 + 通用文件）合计上限 `10` 个；
- 允许“无文本、仅附件”提交（`text.trim().length > 0 || attachments.length > 0`）。

因底层对象内容寻址不可变，未来如需 EXIF 扶正或大图缩放，可在读取/请求层叠加派生缓存而不迁移历史日志。

### 5. `promptRequestSchema` 扩展与串行幂等顺序

`packages/session/src/api/prompt.ts` 的 `promptRequestSchema.content` 扩展为有序块数组，元素支持 `{ type: "text", text: string }` 与 `{ type: "attachment", receiptId: string }`，要求去除纯空白文本块后至少存在一条有效文本块或附件凭证块，且总附件数与图片约束满足限额。

在 `ReActAgent.prompt()` 会话串行临界区内严格按序执行：
1. **先查重**：`if (this.session.inbox.hasRequest(request.requestId)) return { accepted: true }`（即使首轮请求已退休 `receiptId`，客户端丢响应重试仍幂等返回成功）；
2. **校验并锁定凭证**：逐一校验 `receiptId` 未过期、未消费、未被其他请求占用且 `sessionId` 匹配（`null` 或等于当前 `sessionId`），同时检查单消息附件数量与图片总字节上限；
3. **视觉路由前置检查**：若本批包含 `ImageBlock`，解析当前会话有效模型路由；若该模型明确声明不支持 `image` 模态，则释放凭证锁定并返回结构化错误拒绝（保留前端草稿），不写脏事件；若模态声明未知则放行由 Adapter 兜底；
4. **原子提交与凭证退休**：将凭证替换为持久 `ImageBlock` / `FileBlock` 块（保留原顺序）并执行 `session.commit()` 写入 `agent/inbox/spliced`；落盘确认后正式退休全部 `receiptId`；若 `session.commit()` 失败则释放锁定，允许客户端重试。

### 6. 内置只读 `read_attachment` 工具与沙箱演进预案

注册内置只读工具 `read_attachment`（`sideEffect: "read-only"`，免人工审批），执行上下文限定在当前会话已提交事件（含继承前缀）引用的 `attachmentId` 集合内：
- 入参：`{ attachmentId: string, startLine?: number (1-based, 默认 1), maxLines?: number (默认 200, 上限 500) }`；
- 行为：校验 `attachmentId` 属于当前会话已提交引用后读取字节，检测是否含 NUL 字节或非法 UTF-8；若为非文本二进制文件，返回 `{ name, bytes, mediaType, isText: false, message }` 而不输出乱码；若为有效 UTF-8 文本，按行切片并在 `32 KiB` 硬字节上限内截断，返回 `{ name, bytes, mediaType, isText: true, totalLines, returnedRange, truncated, content }`。

**沙箱演进预案**：未来 MHarness 接入代码执行沙箱时，可在请求投影与沙箱启动阶段将当前会话引用的只读附件挂载至沙箱只读目录，并在 `FileBlock` 的确定性 handle 文本中追加沙箱可读路径，使沙箱内 shell/python/文件工具可直接处理 PDF、CSV、压缩包等任意二进制文件，无需修改会话事件协议或历史日志。

### 7. `token-meter`、Compaction、Fork、Export 与 Inbox 队列

- **`token-meter`**：`FileBlock` 按实际投影出的 handle 文本长度计入 token；`ImageBlock` 在支持 `image` 的路由按保守固定值 `1024` token 计入 pre-step 压力估算，在纯文本降级路由按实际占位文本长度计量；真实消耗仍以 Provider 返回 `usage` 为准。
- **Compaction**：摘要请求沿用与业务请求一致的投影规则（视觉路由带图，纯文本路由用占位符，`FileBlock` 用 handle 文本）；摘要检查点保持纯文本，被折叠前缀中的旧图不再重复发送。
- **Fork**：子会话继承父会话事件前缀中的附件引用，授权接口与 `read_attachment` 均覆盖继承前缀，无需复制底层对象。
- **Export**：`GET /api/sessions/:sessionId/export` 保持轻量流式 JSONL 事件格式，仅导出轻量引用块。
- **Inbox 队列操作**：含附件消息可正常入队、`steer`、`remove`；`edit` 操作仅允许修改文本（当条目含附件时保留原有附件块且仅更新文本块，或当条目为纯附件无文本时拒绝纯文本编辑并返回明确 409/400，严禁通过编辑态增删附件）。首条自有入队为纯附件无文本时，侧栏标题兜底为 `[图片]` 或 `[文件] <name>`。

### 8. Web 上传与展示交互

- 支持按钮选文件、输入区 `Ctrl+V` 粘贴、拖拽投放；前端维护并发上限为 3 的上传队列，每项支持进度、取消、失败重试与移除。
- 草稿区有任一附件处于“上传中”或“上传失败”时，阻止消息提交并明确提示（避免发送残缺内容）；所有草稿附件就绪时允许纯附件发送，沿用现有单一 Composer 主按钮与运行态切换规则。
- 消息流与 `QueueDock` 中的 `ImageBlock` 通过会话授权 URL 展示缩略图，单击打开原图 Lightbox（`Esc` / 点击遮罩关闭）；`FileBlock` 展示紧凑文件芯片（文件名 + 大小），点击触发浏览器下载。

## Risks / Trade-offs

- **无自动 GC 导致磁盘只增不减** → 首版优先保障历史、恢复与 Fork 安全（不可变内容寻址天然去重缓解膨胀），后续单独引入引用感知 GC。
- **精简直存无法自动压缩手机超大原图或扶正 EXIF** → 通过默认 `10 MiB` 单图上限与清晰错误提示约束首版输入；不可变存储支持后续平滑叠加派生缩放管线。
- **暂存凭证驻留内存，服务端重启后未发送草稿凭证失效** → 前端提交收到凭证失效错误时保留草稿并提示重新上传，已发送落盘消息不受影响。
- **读取损坏或缺失的持久对象会阻塞对应请求** → 读取时校验 SHA-256 与字节长度，明确返回结构化错误而非静默吞图。

## Migration Plan

前后端一同部署。旧会话日志不含附件块，现有只读历史、恢复、Fork 与 Inbox 逻辑完全向后兼容；新写入含 `ImageBlock` / `FileBlock` 的会话日志需由支持新事件 schema 的后端版本读取。
