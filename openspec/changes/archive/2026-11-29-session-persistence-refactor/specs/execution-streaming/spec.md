# Spec Delta

## ADDED Requirements

### Requirement: 会话创建落盘后统一广播目录新增
`POST /api/sessions` SHALL 以空会话头的确定性持久化提交为唯一成功边界：头提交确认后，尝试保存初始空目录投影并释放写句柄（投影写入或句柄关闭失败仅记录服务端告警，不改变创建成功结论），再与分支初始化统一经 `SessionStore` 触发 `session/created`，由会话目录唯一监听该事件注册条目并广播含完整摘要的 `api-session/added`，随后返回 `201 Created` 和 `{ sessionId }`。空会话头持久化失败 SHALL 直接返回 `500 { code: "session_creation_failed" }`，不注册临时项、不返回 `503 session_creation_unknown`，也不存在创建失败撤回广播。释放已保存会话的 Agent SHALL 保留目录条目。

#### Scenario: 空会话落盘确认后广播并支持立即重启恢复
- **WHEN** 客户端调用 `POST /api/sessions` 创建成功收到 `201`，尚未发送首条消息即重启后端进程
- **THEN** 创建完成时订阅窗口收到一次 `blank: true` 的 `api-session/added`，重启后 `GET /api/sessions` 与历史查询仍包含该空会话，不会变成 `404`

#### Scenario: 空会话头持久化失败不污染目录
- **WHEN** `POST /api/sessions` 在提交会话头阶段发生存储故障并回滚
- **THEN** 接口直接返回 `500 { code: "session_creation_failed" }`，目录快照与 SSE 均不出现该会话，也无需发送撤回帧

#### Scenario: 会话头已提交但关闭句柄或初始投影写入失败
- **WHEN** 空会话头事务已确认提交，随后写句柄 `close()` 报错或初始投影写入告警
- **THEN** 接口仍返回 `201 Created` 和 `{ sessionId }` 并正常触发 `session/created` 广播新增，单独记录服务端告警，不丢失已提交会话

#### Scenario: 普通新建与分支创建共用同一发布通道
- **WHEN** 系统分别完成一次普通空会话落盘和一次分支会话首批落盘
- **THEN** 两者均通过 `SessionStore` 发布 `session/created` 驱动 `api-session/added`（普通空会话派发后立即释放 `SessionStore` 内存引用，不驻留 `ReActAgent`）

#### Scenario: 已保存会话的 Agent 被释放
- **WHEN** 已保存会话的 Agent 退出注册表
- **THEN** 目录仍列出该会话，查询到的 `running` 为 `false`

## MODIFIED Requirements

### Requirement: 订阅与 Turn 生命周期独立
系统 SHALL 由持有数据库实例锁的在线后端通过会话级 SSE 订阅提供实时 follow。成功的订阅先发送全量 snapshot，再按序交付原始 `event`、通用 `agent/error` 及封装于 `assistant-stream` 的 start、chunk、end。订阅同步故障通过终止 `error` 报告。建立或关闭订阅 SHALL 不启动或取消 Turn，也不在后台隐式预热激活 `ReActAgent`。当尚未加载运行对象的会话存在崩溃遗留未闭合范围时，在线后端冷 follow SHALL 通过按 `(sessionId, revision)` 键控的有界只读缓存返回附带确定性中断收尾事件的闭合 snapshot（不写入数据库），并在该会话随后被 `AgentManager` 加载激活时补放超过 `snapshot.cursor` 的构造期后缀事件、幂等跳过不高于 `cursor` 的事件。独立只读进程 SHALL 仅查询已提交历史或只读配平视图。

#### Scenario: 浏览器断开
- **WHEN** Turn 仍在进行时，会话的 SSE 连接关闭
- **THEN** 后端继续处理该 Turn，用户可重新读取历史和 Turn 状态并订阅后续事件

#### Scenario: 活动草稿仅由在线后端提供
- **WHEN** 在线后端仍在生成，客户端重新连接该后端，同时有独立只读进程查询同一会话
- **THEN** 重连快照包含当前活动草稿，只读查询仅返回已提交前缀，不提供实时订阅或草稿基线

#### Scenario: 只订阅尚未加载运行对象的会话
- **WHEN** 用户仅查看持久历史并建立订阅，没有提交新消息
- **THEN** 系统不为订阅创建或后台预热 `ReActAgent`，不请求模型，也不获取会话写句柄；初始快照经只读缓存返回（若持久前缀未闭合则附确定性内存中断收尾事件）

#### Scenario: 冷订阅未闭合崩溃会话后提交新消息激活
- **WHEN** 某会话在等待审批或生成中崩溃重启，用户先建立冷 follow 订阅（收到含确定性中断收尾事件 `seq=k` 的闭合 snapshot），随后发送新消息触发 `AgentManager.load()` 落盘该修复事件并启动新 Turn（`seq=k+1`）
- **THEN** 首帧即消除失活审批或运行状态，加载交接时幂等跳过已交付的 `seq<=k`（若并发订阅持有更早 `cursor` 则按序补发差额修复事件），紧接着连续推送 `seq=k+1` 的新 Turn 事件，不发生缺号断流或客户端快照漂移重刷

#### Scenario: 断线期间已经完成
- **WHEN** 用户重新打开会话，断线时的活动 Turn 已结束
- **THEN** 前端从 follow 快照重建 Turn 的结果与终态，不依赖曾经收到 SSE 完成事件

#### Scenario: 独立压缩期间观察会话
- **WHEN** Agent 处于 `maintenance` 并等待摘要结果
- **THEN** 历史查询与 follow 可继续读取已确认的会话事实，观察操作不会改变维护任务的执行占用

#### Scenario: 手动压缩期间断开连接
- **WHEN** /compact 已进入维护执行，浏览器切换会话、关闭 SSE 或丢失 HTTP 响应
- **THEN** 后端维护任务继续，断线不等价于取消；重连通过压缩原始事件恢复状态，不自动重发命令

### Requirement: 服务端会话目录

`GET /api/sessions` SHALL 每次从 `SessionPersistence.list()` 读取当前后端的已提交会话清单，并从独立的 `SessionProjectionStore` 读取可用目录检查点，再按会话 ID 合并身份兼容的在线会话状态，返回带有 SSE 覆盖进度的完整 `{ revision, sessions }` 快照。查询 SHALL 不写持久化存储、不读取事件正文、不加载 Agent、不派发目录 SSE，也不推进 `revision`。已提交清单读取失败时 SHALL 返回错误，空目录 SHALL 返回成功与空数组。

摘要包含 `sessionId`、`createdAt`、`updatedAt`、`running`、`blank`，分支可包含 `parentSessionId`。时间为 Unix 毫秒。列表 SHALL 按 `updatedAt` 降序排列，并列时按会话 ID 升序排列。查询 SHALL 保留读取期间发生的较新在线变化。

#### Scenario: 列出当前实例的会话
- **WHEN** 当前实例有已提交的普通会话与分支会话（含在线或冷态），另一个实例使用独立存储
- **THEN** 目录返回当前实例的所有已提交会话条目，且不包含另一实例或尚未完成持久化提交的会话

#### Scenario: 没有会话
- **WHEN** 目录查询成功，且当前实例没有任何已提交会话
- **THEN** 目录返回 HTTP 200、当前 `revision` 和空数组

#### Scenario: 查询发现已提交但未发布 Agent 的分支
- **WHEN** 查询从已提交清单发现一个尚未进入目录且没有在线 Agent 的分支
- **THEN** 每份查询快照各包含一条该分支的冷摘要且 `running: false`。查询不推进 SSE 进度，也不向其他窗口发出新增通知

#### Scenario: 未发布分支等待下一次列表查询
- **WHEN** 分支已提交但没有发布 Agent，且没有新的列表 GET
- **THEN** 后端不为补录该分支单独扫描存储或向窗口推送新增。下一次列表 GET 返回该分支

#### Scenario: 在线会话与已提交记录身份冲突
- **WHEN** 在线会话和已提交会话具有同一 ID，但创建时间、普通或分支身份、父会话 ID 或继承边界不兼容
- **THEN** 快照只返回该已提交会话的冷摘要，`running: false`，不混入冲突的在线投影。其他会话仍可列出

#### Scenario: 查询窗口纠正已有的冷摘要
- **WHEN** 两个窗口此前都用 `blank: false` 显示一个未选中的冷会话，之后窗口 A 发起查询，读到该会话有效的空检查点，且此间没有实时目录变更
- **THEN** A 用相同 `revision` 的新快照替换本地目录，并隐藏该会话。B 不收到查询触发的通知，在自己下次获取快照时校正

#### Scenario: 已提交清单读取失败
- **WHEN** 后端无法读取已提交会话清单，但仍有之前建立的内存目录
- **THEN** 查询返回错误，客户端保留已展示的目录供后续重试

### Requirement: 会话目录元数据检查点

后端 SHALL 通过独立于核心事件存储的 `SessionProjectionStore` 保存已提交前缀的 `blank`、`lastPromptAt`、继承数和事件数。核心层目录检查点协调器 SHALL 在默认累计 200 条已提交事件或首条待保存已提交事件满 5 秒时触发保存；创建提交、已提交的 `turn/end` 和写句柄关闭也 SHALL 触发保存。新空会话首次提交时 SHALL 保存 `blank: true` 和 `lastPromptAt: null`。检查点写入失败 SHALL 仅记录服务端告警，不阻塞或回滚权威会话头与事件提交，也不推进 SSE 进度。

启动重建及列表查询 SHALL 组合 `SessionPersistence.list()` 与 `SessionProjectionStore` 生成冷摘要，不读事件正文。检查点有效并覆盖当前已提交 `eventCount` 时，目录 SHALL 采用其 `blank`，并取 `createdAt` 和 `lastPromptAt` 的较大值作为 `updatedAt`。后者为 `null` 时取 `createdAt`。缺少有效检查点、检查点落后、检查点读取失败或无法验证分支继承边界时，目录 SHALL 使用 `blank: false` 和 `updatedAt: createdAt`。

#### Scenario: 只有已提交会话头参与重建
- **WHEN** 后端在新会话头提交前崩溃并重启
- **THEN** 目录不包含该会话

#### Scenario: 首个 Turn 尚未提交时重启
- **WHEN** 新空会话的头及初始检查点已保存，首个 `turn/start` 已进入内存但尚未提交，后端崩溃并重启
- **THEN** 初始检查点仍覆盖当前已提交前缀，目录恢复为 `blank: true`，即使崩溃前曾广播 `blank: false`

#### Scenario: 首个 Turn 已提交但检查点尚未保存
- **WHEN** 旧检查点记录 `blank: true`，之后首个 `turn/start` 已提交，但后端在新检查点保存前崩溃并重启
- **THEN** 旧检查点落后，目录使用 `blank: false` 保留该会话的可见性，重建不读取该会话的完整事件日志

#### Scenario: 单条检查点内容无效
- **WHEN** 已提交会话的检查点包含超出安全整数范围的数值，或零事件检查点带有用户活动时间
- **THEN** 启动重建与 GET 仍包含该会话，以 blank 为 false、updatedAt 为 createdAt 生成冷摘要。其他有效会话不受影响，GET 不推进目录版本

#### Scenario: 旧会话缺少检查点
- **WHEN** 已提交会话没有可用的目录元数据检查点，或投影存储未返回该条目
- **THEN** 目录列出该会话并以创建时间参与排序，无需重放该会话的日志

#### Scenario: 冷分支的检查点缺少可验证的继承边界
- **WHEN** 已提交的冷分支有检查点，但无法验证它覆盖子会话自己的继承前缀
- **THEN** 查询按 `blank: false` 和 `updatedAt: createdAt` 返回该分支，不读取事件正文

### Requirement: 目录通知就绪帧与版本

Web SHALL 使用独立于聊天 follow 的目录 SSE。服务端 SHALL 完成监听器注册后，以 `{ "type": "api-session/ready" }` 作为首个业务帧。Web 收到就绪帧后 SHALL 请求全量 GET 快照。SSE 消息 SHALL 以 JSON `type` 区分帧类型，`api-session/added` 的 `summary` SHALL 是完整会话摘要，协议不包含创建失败撤回的 `api-session/removed` 帧。

目录 SSE 进度 `revision` SHALL 是实例内从 `0` 开始的非负安全整数。后端每产生一条实时目录变更，SHALL 在同一个更新点修改对应的实时状态、递增进度一次，并将该序号写入变更帧。列表 GET、就绪帧、运行错误及相同值的重复通知 SHALL 保持当前进度。就绪帧和运行错误 SHALL 不带 `revision`。

#### Scenario: 新订阅就绪且无目录变更
- **WHEN** 新连接完成监听器注册，期间只有 Agent 错误或重复报告相同目录字段值
- **THEN** 就绪是首个业务帧，就绪和错误均不带版本，GET 的目录版本保持不变

### Requirement: 目录快照与通知合并

启动或重连 SHALL 建立新的连接代次。安装本代次快照前，Web SHALL 保留已展示的目录并缓存本代次的目录变更。服务端返回 `revision: N` 时，快照 SHALL 已体现或覆盖截至 N 的实时目录变更。Web SHALL 使用本次有效查询的完整快照建立基线，即使其 `revision` 与前一次相同。Web SHALL 按接收顺序重放比快照进度更新的变更，重放成功后一次性发布合并结果并核对选择。安装后 SHALL 实时应用本代次的目录变更。重放和实时应用时 SHALL 忽略序号不高于当前进度的变更，下一条有效变更须连续。遇到缺号 SHALL 重新订阅并获取全量快照。旧代次的回调 SHALL 不修改当前目录。

#### Scenario: 持久化清单读取期间有实时变化
- **WHEN** 读取清单前 SSE 进度为 11，读取期间在线 Agent 进入运行状态并产生序号 12 的通知
- **THEN** 快照若返回 `revision: 12`，则当前在线状态已经体现在该会话的摘要里，Web 可安全忽略第 12 帧

#### Scenario: 重放或实时合并时发现缺号
- **WHEN** 已应用到版本 12，随后收到版本 14 的目录变更
- **THEN** Web 重新订阅并获取全量快照，未按连续版本应用该条变更

#### Scenario: 快照已经包含较早的状态变化
- **WHEN** GET 返回 `running: false`，且快照已经覆盖的一条 `running: true` 出现在缓存中或在快照安装之后才送达
- **THEN** 旧通知不覆盖快照，最终目录保持 `running: false`

#### Scenario: GET 截点后有目录变化
- **WHEN** 目录读取期间收到比快照 `revision` 更新的新增、非空更新、运行状态或活动时间通知
- **THEN** Web 在快照上按顺序重放这些通知，同一 ID 只有一个条目

#### Scenario: 断线期间错过通知或后端重启
- **WHEN** 目录连接断开，在重连前有跨窗口变化或后端进程重启
- **THEN** 新订阅重新获取全量目录，以当前进程的快照和本代次的更新收敛，忽略旧代次的请求和通知

#### Scenario: 重启后通知先于版本更低的新快照
- **WHEN** 旧连接最后展示的目录版本为 20，后端重启后，新连接先收到版本 1 的目录变更，随后 GET 返回版本 0 的快照
- **THEN** 等待快照期间页面继续展示旧目录并缓存版本 1 的变更，随后在版本 0 的快照上重放该变更，一次性发布版本 1 的目录并核对选择

## REMOVED Requirements

### Requirement: 目录新增与创建失败撤回
**Reason**: 空会话创建改为在 SQLite WAL 确定性落盘确认后再统一经 `session/created` 发布目录通知，不再提前抢跑广播未提交的临时项，因此不再存在 `503 session_creation_unknown`、后台创建核实轮询或 `api-session/removed (reason: "creation-failed")` 撤回路径。
**Migration**: 由本规格新增的 `Requirement: 会话创建落盘后统一广播目录新增` 承接空会话与分支的确定性创建发布语义。
