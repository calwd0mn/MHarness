# Tasks

## 1. 协议契约、附件存储与上传读取端点

- [x] 1.1 在 `packages/session` 扩展双轨附件内容块（`ImageBlock`、`FileBlock`、`ImageAttachmentRef`、`FileAttachmentRef`）、`user/message`、`agent/inbox/spliced` 及 `promptRequestSchema`（支持 `{ type: "attachment", receiptId }` 与纯附件提交），同步维护中文 JSDoc。通过契约测试验证合法与非法引用块（路径穿越、控制字符、非法 MIME）、纯附件非空校验、旧纯文本日志向后兼容与 JSONL 导出不含二进制。
- [x] 1.2 实现 `AttachmentStore` 抽象接口与 `LocalAttachmentStore` 本地内容寻址实现（`data/attachments/v1/objects/<prefix>/<sha256>` 原子写入、只读去重与读取摘要校验），以及纯 JS 图片文件头魔数/固有尺寸解析器（支持 PNG/JPEG/WebP/GIF，拒绝 SVG 与伪造 MIME），同步维护中文 JSDoc。通过单元测试验证去重落盘、畸形/伪造头拒绝、字节上限拦截及损坏或缺失对象报错。
- [x] 1.3 实现内存暂存凭证管理器（`receiptId` 签发、默认 30 分钟 TTL、单次锁定/释放/退休、`sessionId` 绑定与欢迎态 `null` 归属兼容）及流式上传路由 `POST /api/attachments` 与会话授权读取路由 `GET /api/sessions/:sessionId/attachments/:attachmentId`，同步维护中文 JSDoc。通过 HTTP 路由测试验证合法上传、超限/非法类型拒绝、跨会话与过期凭证拒绝、已提交消息/待发项/Fork 继承前缀授权读取、安全响应头及未引用附件越权拒绝。

## 2. Agent 受理、模型投影、计量与只读附件工具

- [x] 2.1 在 `ReActAgent.prompt()` 会话串行临界区接入附件凭证受理链路（先查 `hasRequest(requestId)` 去重 → 校验并锁定 `receiptId` 与单消息总量上限 → 校验当前路由视觉能力 → 替换持久块并 `session.commit()` → 落盘后退休凭证），并接入含附件 Inbox 条目的编辑限制（图文项仅改文本保留附件，纯附件项拒绝纯文本编辑，引导与移除正常生效），同步维护中文 JSDoc。通过测试验证丢响应同编号重试不误报凭证失效、落盘失败释放锁定可重试、纯文本路由前置拒绝新图提交，以及含附件队列项的编辑/引导/移除行为。
- [x] 2.2 实现请求组装层双轨投影（`FileBlock` 无条件投影为确定性 handle 文本、永不进入 Adapter；历史 `ImageBlock` 在纯文本路由降级为确定性占位文本且不改写历史）、`pi-ai` 视觉路由 `ImageContent` 转换，以及 `token-meter` 差异化计量（`FileBlock` 按 handle 长度，`ImageBlock` 视觉路由按 `1024` tokens、纯文本路由按占位长度），同步维护中文 JSDoc。通过单元测试验证视觉路由图文顺序交付、纯文本路由历史降级、对象损坏显式失败及两类路由的压力计量。
- [x] 2.3 接入 Compaction 与 Fork 的附件边界（压缩摘要复用双轨投影规则且检查点仅含纯文本、折叠后旧图不再重复发送；Fork 子会话继承附件引用且不复制对象），并注册极简内置只读工具 `read_attachment`（`sideEffect: "read-only"`，免审批，限定当前会话已提交含继承前缀引用集，按 1-based 行号与 `32 KiB` 硬上限分段读取 UTF-8 文本，非文本返回 `isText: false`），同步维护中文 JSDoc。通过测试验证压缩前后投影、Fork 共享只读访问、`read_attachment` 分段/截断/二进制识别与越权拒绝。

## 3. Web 上传协调、草稿门禁与附件展示

- [x] 3.1 在 `apps/web` 实现两阶段附件上传协调器与草稿附件栏（支持按钮选文件、粘贴与拖拽、默认并发 3 上传、进度/取消/失败重试/移除，以及欢迎态无 `sessionId` 暂存并在首条消息惰性建会话时消费），并接入 Composer 主按钮门禁（允许纯附件发送；存在上传中或上传失败附件时阻止提交并提示；提交被拒绝时保留草稿）。通过前端单元测试覆盖并发上传、门禁拦截、纯附件提交与失败保留草稿。
- [x] 3.2 在消息流、`QueueDock` 与侧栏接入附件展示与标题兜底：消息流与 `QueueDock` 渲染授权图片缩略图与紧凑文件芯片，单击图片打开原图 Lightbox（`Escape` / 点击遮罩关闭并恢复焦点），单击文件芯片触发授权下载；`QueueDock` 禁止含附件项增删附件并隐藏纯附件项文本编辑入口；首条纯附件消息或入队生成 `[图片]` / `[文件] <name>` 兜底标题并缓存。通过前端测试覆盖缩略图、Lightbox 焦点恢复、文件下载链接、队列限制与标题兜底。

## 4. 全链路联合验收

- [x] 4.1 编写并运行基于真实 HTTP、SSE、SQLite 与本地内容寻址存储的联合验收测试，覆盖欢迎态上传后惰性建会话提交、运行中带附件入队与步间引导、丢响应同编号重试、纯文本模型拦截与历史降级、`read_attachment` 真实调用与越权拒绝、Fork/Compaction/Export 边界。运行 `pnpm typecheck`、`pnpm --filter @mharness/server test`、`pnpm --filter @mharness/web test`、`pnpm --filter @mharness/web build` 和 `openspec validate add-session-attachments --type change --strict`，并核对本次变更的中文 JSDoc。

## 交付分批

- **B1 服务端附件底座、模型投影与只读工具**（1.1–1.3、2.1–2.3）。无前置批次。通过 HTTP、SSE、SQLite 与本地内容寻址存储验证双轨内容块、流式上传与暂存凭证、会话授权读取、`ReActAgent.prompt()` 幂等与视觉能力拦截、双轨投影（`FileBlock` 永不进 Adapter）、`pi-ai` 视觉转换、`token-meter`、Compaction/Fork 边界及内置只读 `read_attachment` 工具。
- **B2 Web 附件交互与全链路联合验收**（3.1–3.2、4.1）。依赖 B1。验证选文件/粘贴/拖拽、并发 3 上传与草稿门禁、欢迎态惰性建会话消费凭证、消息流与 `QueueDock` 缩略图/原图 Lightbox/文件芯片下载、纯附件侧栏标题兜底与全链路联合验收。B2 完成后前后端一起部署。

B1 已交付：`main` 交付提交为 `40240a2ec0b097f793a4d4f0dc75122a3edbc884`（起点 `7eae6e0df1767ea4d3a7d2cccbfdaa9ecfcc902b`，实施分支 `feat/add-session-attachments-b1` 保留于 `99630fd`，worktree 位于 `.worktrees/add-session-attachments-b1`，实施计划见 `docs/superpowers/plans/2026-12-01-add-session-attachments-b1.md`）。

B2 已交付：`main` 交付提交为 `f9705166b07fd07b40c7c2c4ccb068a09b356776`（起点 `40240a2ec0b097f793a4d4f0dc75122a3edbc884`，实施分支 `feat/add-session-attachments-b2` 保留于 `95ff9cb`，worktree 位于 `.worktrees/add-session-attachments-b2`，实施计划见 `docs/superpowers/plans/2026-12-02-add-session-attachments-b2.md`）。

## Workflow follow-up

- 任务清单与交付分批经用户确认后，将确认的分批方案记录到本文件并按批次通过 Superpowers 实施计划、人工审批、TDD 与双独立只读审查推进。
- 全部批次交付且代码、测试与规范对齐后，执行设计溯源检查并等待明确归档指令。
