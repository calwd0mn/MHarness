# 双轨附件内容块、无条件文件句柄投影与不透明存储边界

MHarness 需要在保持单轨 SQLite WAL 轻量（ADR 0002）、纯惰性会话创建（ADR 0003）、`Commit-Before-Publish`（ADR 0004）、`pi-ai` 统一路由边界（ADR 0005）与会话日志 Inbox（ADR 0006）的前提下，支持图片多模态输入与通用文件附件。为此确立以下长期架构边界：

1. **双轨内容块分离与无条件文件句柄投影**：会话事件与协议层显式拆分 `ImageBlock`（`ImageAttachmentRef`）与 `FileBlock`（`FileAttachmentRef`），不采用泛化附件块。`FileBlock` 永远不进入任何 LLM Adapter，由请求组装层对所有路由（含压缩摘要）无条件投影为确定性 handle 文本，交由受控只读工具 `read_attachment`（按当前会话已提交含继承前缀引用集鉴权）或未来代码执行沙箱的只读挂载按需读取；`ImageBlock` 仅对支持 `image` 模态的路由（如 `pi-ai` 及启用视觉的直连 `deepseek`）经 `AttachmentStore` 内联传输，新提交命中明确不支持图片的路由时前置拦截并保留草稿，历史图片切换至纯文本路由时按请求降级为确定性占位文本而不改写只追加历史。
2. **`AttachmentStore` 抽象与两阶段暂存凭证**：会话事件日志、Inbox 与流式诊断导出仅保存不透明 `attachmentId` 与轻量元数据，绝不写入二进制字节、base64、宿主机路径或易过期 URL。服务端通过 `AttachmentStore` 抽象解耦存储介质，首版以本地不可变内容寻址目录实现（零外部依赖、天然去重、发响应头前完整性预检，首版不做自动 GC 以保障回放与 Fork 安全），未来多实例或云端部署可无缝替换为 S3/OSS 对象存储。上传统一走两阶段流式 HTTP 端点并签发内存短期暂存凭证 `receiptId`（兼容欢迎态 `sessionId: null` 惰性建会话与跨会话互斥锁定），`ReActAgent.prompt()` 在串行临界区内严格按 `hasRequest(requestId)` 去重先于凭证消费、落盘确认后再退休凭证的顺序保证幂等。
3. **精简直存与平滑演进预留**：首版图片采用纯 JS 魔数/尺寸校验与原样内容寻址落盘（零 `sharp` 等原生二进制依赖），未来如需光栅缩放、EXIF 扶正或路由级派生缓存，可在不可变内容寻址对象之上无痛叠加派生层；同时 `FileBlock` 协议与沙箱路径解耦，未来接入代码执行沙箱时只需在请求投影层补充沙箱只读路径而无需迁移历史日志。

这一选择放弃了在 SQLite 中存储大 BLOB（导致 WAL 写放大与锁竞争）、在 Adapter 层接入各厂商原生 Files API（引入厂商锁定与 TTL 失效，违背 ADR 0005）以及首版引入重型原生文档/图像解析依赖，以「双轨分离 + 句柄投影 + 存储抽象」换取了跨提供方切换一致性、历史日志长期轻量与向云端对象存储及沙箱的平滑演进能力。

来源 `add-session-attachments`（归档于 `@openspec/changes/archive/2026-12-02-add-session-attachments/design.md`）。
