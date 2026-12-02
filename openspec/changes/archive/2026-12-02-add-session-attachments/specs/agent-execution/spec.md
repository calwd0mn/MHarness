# Agent Execution Delta

## MODIFIED Requirements

### Requirement: 确定性上下文估算
基础计量 SHALL 使用 JavaScript `.length` 的 UTF-16 code unit 数、每 4 个长度单位约 1 token、每块 4 tokens 和每消息角色 4 tokens 的开销。文本和 reasoning 块 SHALL 计 `ceil(length / 4) + 4`；工具调用 SHALL 分别对名称与参数字符串向上取整后相加再加 4；工具结果 SHALL 递归累计内部块再加 4；`FileBlock` SHALL 按请求组装层生成的确定性 handle 文本长度计 `ceil(length / 4) + 4`；`ImageBlock` 在支持图片输入的路由 SHALL 按保守固定值 `1024` tokens 估算，在纯文本降级路由 SHALL 按占位文本长度计 `ceil(length / 4) + 4`；其他块 SHALL 计 `ceil(JSON.stringify(block).length / 4) + 4`。消息 SHALL 累计各块并加 4，多块不合并后再计费。是否计入 reasoning 等内容 SHALL 对应该路由实际发送的消息投影。

#### Scenario: 文本及嵌套工具结果的开销
- **WHEN** 一条消息只有长度 100 的文本块，另一条只有包含该文本块的工具结果块
- **THEN** 两条消息分别估算为 33 和 37 tokens；工具结果的外层块开销不能省略

#### Scenario: 工具调用分别取整
- **WHEN** 一条消息仅有名称长度 12、参数字符串长度 100 的工具调用块
- **THEN** 工具块估算为 32 tokens，整条消息为 36 tokens

#### Scenario: 不同字符串长度单位
- **WHEN** 文本分别含汉字和 emoji，工具修剪器同时检查同一文本
- **THEN** token-meter 按 UTF-16 code unit 计长度，工具修剪按 Unicode 码点计长度，不混用两种单位

#### Scenario: 图片与文件块按路由投影计量
- **WHEN** 同一条包含 1 个 `ImageBlock` 与 1 个 `FileBlock` 的消息分别在支持图片路由和纯文本路由下估算
- **THEN** `FileBlock` 在两类路由均按其 handle 文本长度计量；`ImageBlock` 在视觉路由按 `1024` tokens 计入，在纯文本路由按实际降级占位文本长度计入

### Requirement: live Session 受理 prompt
Session 命令入口 SHALL 明确各命令是否需要激活 Agent。`prompt` SHALL 接受有序内容块数组（支持文本块与附件暂存凭证块），允许“无文本、仅附件”输入并强制单消息附件总数与图片总量上限。在会话串行临界区内，`prompt` SHALL 先按 `requestId` 查重，未命中时校验并锁定凭证、对含图片提交执行当前路由视觉能力前置检查，将凭证替换为持久 `ImageBlock` / `FileBlock` 后提交到 Inbox 的 `next-turn`，落盘确认后再退休对应凭证并返回 `202 { accepted: true }`。提交失败 SHALL 释放凭证锁定。首次业务模型请求 SHALL 等待领取批次成功提交。

#### Scenario: 内存已受理但尚未调用模型
- **WHEN** 入队已落盘而消息仍在等待或首个业务请求尚未开始
- **THEN** 接口可以确认受理，HTTP 断开不取消输入或活动 Turn

#### Scenario: 入队提交失败
- **WHEN** 新编号的入队提交失败并确认回滚
- **THEN** 返回受理错误，队列、日志和回执无变化，已锁定凭证被释放以允许重试，未发布对应 Inbox 事件且不登记唤醒

#### Scenario: 受理前加载或取得写入权失败
- **WHEN** 新请求尚未被受理，Agent 加载、恢复校验或写入权取得失败
- **THEN** 返回受理错误，不登记请求编号，不消费凭证，不产生用户消息或新 Turn

#### Scenario: 纯文本路由前置拒绝新图片提交
- **WHEN** 当前会话有效模型路由明确声明不支持 `image` 模态，用户提交包含图片凭证的消息
- **THEN** 服务端在写入事件前返回明确结构化错误拒绝本次提交，释放凭证锁定且不产生队列项或用户消息

### Requirement: 重发已受理的 prompt
系统 SHALL 在同一 Session 的串行区先按 `requestId` 查重，优先于 `receiptId` 有效性校验。命中已提交入队回执时 SHALL 返回 `202 { accepted: true }`，保留首次受理内容和身份。旧版本的已提交自有用户追加记录也可作为原有凭据。重启从已提交自有前缀恢复凭据，fork 继承消息不占用子会话编号。

#### Scenario: 并发重发同编号
- **WHEN** 同一会话并发收到相同编号的请求，后续请求的内容可相同或不同
- **THEN** 只有一次入队和调度，重复请求取得首次结果

#### Scenario: 重试时 Agent 正忙
- **WHEN** 活动或维护期间重发原编号，原队列项可能已被编辑、删除、转移或领取
- **THEN** 返回首次受理结果，不恢复或再次移动原项；新编号按正常入队规则处理

#### Scenario: 重启后重发
- **WHEN** 进程重启，客户端重发原编号
- **THEN** 若可从提交日志恢复凭据，则确认原受理且不唤醒队列；否则按新编号的受理规则处理

#### Scenario: 带附件提交落盘后响应丢失再重试
- **WHEN** 含 `receiptId` 的首次提交已落盘并退休凭证，但客户端未收到响应而以同一 `requestId` 与 `receiptId` 重试
- **THEN** 服务端先命中 `requestId` 已提交回执并直接返回 `202 { accepted: true }`，不因凭证已退休而误报错

### Requirement: 通用适配器的同步上下文转换与重复调用标识重映射
通用 Adapter SHALL 通过独立上下文转换将统一消息投影为底层请求上下文：非空助手推理转为思考块，工具结果从前置助手调用回查工具名（缺省 `"unknown"`，空文本兜底 `"(no output)"`），支持图片输入的路由 SHALL 将保留的 `ImageBlock` 转换为底层多模态图片内容块，且同一请求中若出现跨步骤重复的 `callId`，SHALL 确定性同步重映射对应工具调用与结果的引用标识。

#### Scenario: 跨步骤出现相同工具调用标识
- **WHEN** 同一模型请求的历史消息中两个不同步骤的助手工具调用使用了相同的 `callId`
- **THEN** 发送给底层协议的上下文将两次调用及其各自配对的工具结果同步重映射为互不冲突的唯一标识，且不修改持久会话日志

#### Scenario: 视觉路由交付用户图片块
- **WHEN** 支持 `image` 模态的通用 Adapter 路由处理包含文本与 `ImageBlock` 的用户消息
- **THEN** 底层请求按原顺序包含对应文本内容块与从附件存储读取并校验后的图片内容块

### Requirement: 队列编辑、移除和步间引导
系统 SHALL 支持按会话及队列项 ID 编辑或移除未领取项。编辑保留其身份和位置；对含附件的队列项，编辑 SHALL 仅允许更新文本内容且保持原有附件块不变，严禁在编辑态增删附件（纯附件无文本项拒绝纯文本编辑）。引导 SHALL 在存在可接纳的活动 Turn 且目标仍在 `next-turn` 时原子移到 `next-step` 尾部，保留身份；服务端使用接纳时的当前 Turn。引导不会中断模型、工具或审批；目标不可引导时保留条目。

#### Scenario: 等待审批时引导
- **WHEN** 工具仍待审批，服务端接纳对已排队项的引导
- **THEN** 引导等待当前 Step 结算，审批状态不变。正常 Step 若本应结束且可继续，引导使同一 Turn 开启下一 Step

#### Scenario: 引导恰逢 Turn 切换
- **WHEN** 服务端处理引导时，界面原先看到的 Turn 已结束
- **THEN** 已有新的可接纳 Turn 且项仍在 `next-turn` 时接受；正处于空闲、维护或取消收尾时拒绝转移；已领取的项返回不可用

#### Scenario: 编辑或移除待领取引导
- **WHEN** 客户端编辑或移除尚在任一队列的消息
- **THEN** 当该操作先于领取时使用新文本或移除该项；若领取已先完成，操作失败且不改变正式消息

#### Scenario: 含附件队列项的编辑限制与引导移除
- **WHEN** 用户对已排队的图文混合项或纯附件项发起编辑、引导或移除
- **THEN** 引导与移除正常生效并保留完整附件引用；图文混合项编辑仅更新文本并保留原附件块；纯附件项拒绝纯文本编辑并返回明确冲突错误

## ADDED Requirements

### Requirement: 请求组装层的双轨附件投影与历史图片降级
请求组装层 SHALL 在调用任何 LLM Adapter 之前无条件将每个 `FileBlock` 投影为确定性 handle 文本（包含 `attachmentId`、文件名、字节数与只读读取指引），`FileBlock` SHALL NOT 进入任何 Adapter。当会话历史包含 `ImageBlock` 但当前路由明确不支持 `image` 模态时，请求组装层 SHALL 将该 `ImageBlock` 替换为确定性文本占位符，不改写只追加历史日志。

#### Scenario: FileBlock 无条件投影为 handle 文本
- **WHEN** 任意路由（视觉或纯文本）组装包含 `FileBlock` 的业务请求或压缩摘要请求
- **THEN** Adapter 收到的消息仅包含对应确定性 handle 文本，不包含原始文件字节或 `FileBlock`

#### Scenario: 历史含图片后切换至纯文本模型
- **WHEN** 会话历史已提交 `ImageBlock`，用户随后切换至不支持 `image` 模态的纯文本模型继续对话
- **THEN** 请求组装层将历史图片替换为确定性文本占位符并正常发起请求，会话历史中的原 `ImageBlock` 保持不变

### Requirement: 压缩摘要与分支的附件边界
压缩摘要请求 SHALL 复用与业务请求一致的附件投影规则（视觉路由带图、纯文本路由占位、`FileBlock` 投影为 handle），生成的摘要检查点 SHALL 仅包含纯文本且折叠前缀后的旧图片不再重复送入后续业务请求。Fork 子会话 SHALL 继承父会话事件前缀中的附件引用并共享只读访问权限，不复制底层附件对象。

#### Scenario: 压缩折叠包含历史图片的前缀
- **WHEN** 包含历史 `ImageBlock` 的会话前缀被压缩为摘要检查点
- **THEN** 摘要检查点仅含纯文本，后续业务请求不再发送被折叠前缀中的旧图片

#### Scenario: Fork 子会话访问继承附件
- **WHEN** 从包含图片和通用文件的父会话创建子会话
- **THEN** 子会话历史与只读工具均可访问继承的 `attachmentId`，且底层对象存储不产生重复副本
