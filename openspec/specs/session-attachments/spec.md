# Session Attachments Specification

## Purpose

提供会话级图片与通用文件附件的存储抽象、两阶段流式上传与暂存凭证、双轨持久化内容块引用、会话作用域授权读取，以及受控内置只读附件读取工具。

## Requirements

### Requirement: 双轨持久化附件内容块
会话协议与事件日志 SHALL 显式区分图片引用块 `ImageBlock` 与通用文件引用块 `FileBlock`。`ImageBlock` SHALL 携带不透明 `attachmentId`、已核验 `mediaType`、字节数、固有宽高与可选净化显示名；`FileBlock` SHALL 携带不透明 `attachmentId`、净化显示名、字节数与可选 `mediaType`。会话事件、Inbox 队列与诊断导出 SHALL NOT 内联原始二进制、base64、本地路径或易过期 URL。

#### Scenario: 校验图片与通用文件引用块
- **WHEN** 系统校验写入会话日志的 `ImageBlock` 与 `FileBlock`
- **THEN** 合法的 `sha256:` 不透明标识与净化文件名通过校验，包含路径分隔符、控制字符、内联 base64 或非法媒体类型的载荷被拒绝

#### Scenario: 旧纯文本历史保持兼容
- **WHEN** 系统读取仅包含纯文本块的既有会话日志或导出流
- **THEN** 历史读取、Inbox 恢复与流式诊断导出无需迁移即可正常解析

### Requirement: 附件存储抽象与本地内容寻址实现
服务端 SHALL 通过存储抽象接口隔离附件二进制读写与上层协议。默认本地实现 SHALL 将原始字节以不可变内容寻址对象原子落盘（按 SHA-256 去重），并在读取时校验摘要与字节长度。首版 SHALL NOT 自动删除已落盘对象，以确保历史回放、恢复与 Fork 的完整性。

#### Scenario: 相同内容去重落盘与完整性校验
- **WHEN** 客户端两次上传字节完全相同的文件，随后服务端读取该附件
- **THEN** 两次上传解析为同一不透明 `attachmentId` 且仅保留一份不可变对象；对象缺失或字节摘要不匹配时读取返回明确结构化错误

#### Scenario: 协议与存储介质解耦
- **WHEN** 服务端在本地实现与未来对象存储实现之间切换后端
- **THEN** 会话事件中的 `attachmentId` 与上层 HTTP/SSE 协议保持不变

### Requirement: 两阶段流式上传与暂存凭证
系统 SHALL 提供流式 HTTP 上传入口接收图片与通用文件，按可配置上限校验单文件大小与图片真实格式，落盘后签发驻留内存、带短期有效期的单次消费凭证 `receiptId`。已有会话内上传 SHALL 绑定目标 `sessionId`；欢迎态无 `sessionId` 时 SHALL 签发未绑定暂存凭证，仅在首条消息惰性建会话并提交时绑定归属。当开发代理或服务端在消费完完整请求体之前提前返回错误响应（如上游不可达 `500`/`502`、`400` 或 `413`）时，HTTP/2 代理与服务端 SHALL 及时终止或排空未完成上传流，确保客户端上传请求立即收敛为明确失败而非无限挂起。

#### Scenario: 合法图片与通用文件流式上传
- **WHEN** 客户端流式上传合法 PNG 图片（不超过 `10 MiB`）或任意通用文件（不超过 `50 MiB`）
- **THEN** 服务端核验图片文件头魔数与固有尺寸（或原样保存通用文件），返回带 `receiptId` 与元数据的受理结果

#### Scenario: 拒绝伪造图片类型、SVG 与超限文件
- **WHEN** 客户端上传 SVG、魔数与声明不符的伪造图片或超出配置大小上限的文件
- **THEN** 服务端立即拒绝上传并返回明确结构化错误，不签发 `receiptId`

#### Scenario: HTTP/2 代理遇到上游不可达或提前拒绝大载荷时不卡死
- **WHEN** 客户端通过 HTTP/2 开发代理上传大于 `128 KiB` 的文件，且上游不可达或提前返回 `400`/`413` 响应
- **THEN** 代理与服务端在返回错误响应后及时关闭或排空未完成的 HTTP/2 上传流，客户端流立即结束并收到明确错误，不再在 `128 KiB` 处无限挂起

#### Scenario: 跨会话消费与过期凭证被拒绝
- **WHEN** 请求携带已绑定其他会话的 `receiptId`、已过期凭证或服务端重启后失效的凭证提交消息
- **THEN** 服务端拒绝本次提交并返回可区分的结构化错误，不写入会话事件

### Requirement: 会话作用域授权读取
系统 SHALL 提供会话级只读读取接口按 `(sessionId, attachmentId)` 返回附件字节。服务端 SHALL 校验该 `attachmentId` 出现在目标会话已提交事件（含 Fork 继承前缀）或已提交待发队列中，校验通过后流式返回字节并附带安全响应头，防止跨会话越权访问。

#### Scenario: 授权读取本会话与继承前缀附件
- **WHEN** 客户端请求当前会话已提交消息、待发项或父会话继承前缀中引用的附件
- **THEN** 服务端流式返回对应字节并附带 `X-Content-Type-Options: nosniff`，通用文件附带下载处置头

#### Scenario: 拒绝读取未引用或他会话附件
- **WHEN** 客户端请求其他会话的 `attachmentId` 或尚未提交至本会话的凭证对象
- **THEN** 服务端拒绝访问且不泄露对象是否存在

### Requirement: 内置只读附件读取工具与沙箱演进边界
系统 SHALL 注册只读内置工具 `read_attachment`（只读副作用、免人工审批），仅允许访问当前会话已提交事件（含继承前缀）引用的 `attachmentId`。工具 SHALL 支持按 1-based 行号与行数上限分段读取 UTF-8 文本并施加 `32 KiB` 单次字节硬上限；遇到非 UTF-8 或含 NUL 字节的二进制文件 SHALL 返回结构化非文本说明而非乱码。设计 SHALL 保持 `FileBlock` 协议与未来沙箱只读挂载解耦。

#### Scenario: 分段读取当前会话文本附件
- **WHEN** 模型调用 `read_attachment` 并传入本会话已引用的文本附件 `attachmentId`、`startLine` 与 `maxLines`
- **THEN** 工具返回文件元信息、行数范围、截断标记及不超过 `32 KiB` 的 UTF-8 文本片段，且不触发人工审批

#### Scenario: 读取二进制附件或越权标识
- **WHEN** 模型对非文本二进制附件调用 `read_attachment`，或传入不属于本会话已提交历史的 `attachmentId`
- **THEN** 二进制附件返回 `isText: false` 与类型/大小说明；未授权标识返回明确拒绝错误
