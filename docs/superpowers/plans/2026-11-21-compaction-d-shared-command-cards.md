# D 线问题二至四：共享压缩卡片、提交反馈与请求校验实施计划

> 状态：规划，尚未授权修改代码。本计划覆盖 D2、D3 和 D4。D3 随 D2 的前端切片实施，D4 随路由切片实施。本轮不启动第二批，不合并分支。用户后续明确授权代码修改后才执行；执行前复核 D 工作区及相关依赖的实际状态。

目标是在同一 Session 的两个客户端上从共享日志重建独立命令卡片。C2 在 C1 活动期间被拒绝，或在会话空闲后开始、成功或无范围，都有独立记录。命令卡片不创建用户消息、Turn 或 Assistant 草稿，不改变模型 surface。

正式依据：`@openspec/changes/agent-harness-prototype/design.md:384`、`@openspec/changes/agent-harness-prototype/specs/agent-execution/spec.md:382`、`@openspec/changes/agent-harness-prototype/specs/execution-streaming/spec.md:164`、`@openspec/changes/agent-harness-prototype/tasks.md:211`。主工作区 OpenSpec 是规划事实来源；相关行号可能随修订变化。D 代码在 `@.worktrees/compaction-d-manual`，保留其未提交代码与 D1 修复，不重置或覆盖其他工作区和已有规划变更。

## 范围和不可变约定

- `command/run` 与 `command/done` 为 log-only 事件，公共外壳由 Session 分配 `seq`、`time`。run 保存服务端生成的 `commandId`、不带 `/` 的 `name`、可选原始 `args` 和 `source: { kind: "user" }`；参数保留分隔空白，`recordInput: false` 时省略。done 同 ID，`kind` 为 `success | error`，可选 `text`，仅成功可选 `sourceEventSeq`。成功压缩时该引用指向本命令先前的 `compaction/summary`。
- 手动压缩事件和 checkpoint 关联 `sourceCommandId`；压缩身份 `compactionId` 仍独立，必须与手动请求的固定身份一致。自动压缩与旧日志不强制新关联。同一 Session 的每个 `commandId` 只对应一个 run 和至多一个 done，继承前缀也参与校验。不同命令的记录可以交错。
- 无范围正常返回 success 与 `No compactable history yet.`，不调用模型、不写摘要或替换。busy 发生于命令识别后，正常记录 run 和 error done；请求方收到 409 `{ commandId, result: { kind: "error", text } }`，其他客户端通过 follow 看到同一持久记录。处理器异常或取消后尽力写 error done，写入失败保留原异常；因此无法保证每次异常都有持久 done，也不能保证每个 409 都有可重建终态。
- 正常返回先记录并确认 done、完成必要 flush；异常终态写入失败不得覆盖原错误或伪称持久完成。存储待核对时不绕过原压缩暂存安全门。取消信号作用于处理时当前任务，成功已提交优先于迟到取消。
- 服务端生成的 `commandId` 只有在请求响应或共享事件到达后才被客户端知道；共享卡片不判断发起页面。保留现有请求压缩身份供手动压缩关联；对于 HTTP 丢失、没有可靠请求关联的本地状态，不用最新卡片或时间猜测归属，不自动重发。
- D3 的提交反馈与共享卡片独立派生。HTTP 请求或响应体仍在等待时，follow 已送达终态就立即结算共享卡片。发起页确认终态属于当前提交时结束「正在提交压缩」提示，HTTP 到期或迟到均不得让已知终态倒退。继续回归 D1：断线保留已安装终态，仅有开始且断线时不声称仍在运行。发现记录见 `@.scratch/compaction-batch-one/code-review.md:5`。
- D4 在 `/compact` 路由入口、命令识别之前拒绝无效请求。畸形或空 JSON、无效路径参数或正文结构返回 400，正文超过生效的大小限制返回 413，不支持的媒体类型返回 415。三种状态均返回 `{ commandId: null, result: { kind: "error", text } }`，使用该拒绝原因对应的安全文本。拒绝不调用命令执行器或摘要模型，也不写 Session 日志。仅发起页显示明确拒绝；已识别命令的 busy 仍使用带实际 ID 的 409 及共享记录。

## 阶段 A：首批可独立验收的契约与投影

这些切片可在真实摘要接线之前，基于可重放事件和可控服务端替身开发；不能据此声称 8.12 完成。

1. **事件及关联契约。** 在 `@.worktrees/compaction-d-manual/packages/session/src/events.ts` 和 Session 相关关联校验处定义 run/done，保持现有导出及原始事件封装。先验收合法交错记录、可选空白参数、禁记录参数、可选文本及成功引用。对普通追加、暂存构建和重放分别拒绝重复 `command/run`，包括原命令已结算或 ID 来自继承前缀的情况。其余反例包括无效 kind、缺 run、重复 done、错误结果带引用、引用其他命令的摘要，以及不满足 `run.seq < summary.seq < done.seq` 的引用。断言拒绝的追加或批次不改变已接受前缀、surface 或后续 `seq`。恢复与 fork 使用同一关联规则，旧日志和自动压缩仍可重放。
2. **关联身份与重放夹具。** 为手动 `compaction/start`、`compaction/summary`、`compaction/end` 和 checkpoint 增加命令关联，保持可读取没有关联的既有事件。编造真实可重放的 C1 成功、C2 开始、C2 无范围、C2 busy 日志，使用真实 `Session` 重放核对 seq、surface、来源及命令日志；将 `sourceEventSeq` 与 `sourceEventSeqs` 的不同含义分别测试。正式 ID 交接依赖 A 线，禁止用静态夹具替代该交接。
3. **HTTP 共享契约与路由替身（D2、D4）。** 修改 `@.worktrees/compaction-d-manual/packages/session/src/api/compact.ts` 及 `@.worktrees/compaction-d-manual/apps/server/src/session/routes.ts`。正常 200 保留 `compactionId`/`status` 并增加服务端 `commandId`。共享 Schema 严格区分带实际 ID 的 busy 409 和 `commandId: null` 的入口拒绝。将 JSON 媒体类型检查和已知的解析错误映射限制在 `/compact` 路由，保留意外异常的脱敏 500。用真实 Fastify `inject` 覆盖畸形或空 JSON、无效路径或正文、超限 JSON、未知媒体类型和 Fastify 自带解析器支持的 `text/plain`。逐项验证状态码、精确响应结构、零命令与模型调用，Session 事件前缀和游标不变，follow 无新增事件。合法 `application/json; charset=utf-8` 可进入替身。并验证正常和 busy 响应、异常脱敏，以及 prompt/cancel 的既有行为。
4. **共享卡片投影。** 在 Web 的 session 投影与 `@.worktrees/compaction-d-manual/apps/web/src/features/conversation/ConversationView.tsx` 按 `commandId` 派生命令卡片，使用 run.seq 与消息、工具卡合并排序。已有 done 时展示命令结局。缺 done 且已有匹配的 `compaction/end` 时展示压缩结果，成功时保留摘要，失败、取消或中断显示对应结局。只有 summary 时可以先展示摘要正文，后续终态更新同一卡片。识别 `run.seq < inheritedEventCount` 的历史命令，缺少任何结果证据时显示「结果未记录」，不计为活动维护。无范围和 busy 仍依据 done 显示普通结果卡片。保持原始聊天、工具与模型 surface，不增加页面来源判断。`shadowedSeqs` 长度仅表示 surface 节点数。
5. **两客户端替身验收。** 使用两个独立页面/控制器、同一有效事件序列及真实 `Session` 构造的重放夹具：C1 成功后 C2 进行中，C2 分别成功、busy、无范围；两端同卡片顺序与 ID，C1 不退化或被覆盖。覆盖 summary 在 done/HTTP 前、HTTP 先于事件、事件先于 HTTP、同一事件重放、迟到响应、切换会话、重连保留已安装终态及开始后断线未知；用可重放的子会话快照验收缺 done 的成功、失败和取消卡片，以及只有 run 时显示「结果未记录」。验证刷新、重连后显示一致，继承记录不计为子会话的活动维护。观察和重连不重发、不取消。明确替身不证明生产 SQLite、忙碌写入或真实压缩已接线。

   D3 使用可控的 HTTP 等待与 follow 顺序。分别挂起发起页 B 的 HTTP 响应和响应体，交付开始与终态，在 5 秒窗口内断言两页同一卡片已经结算，B 对可可靠关联的本次提交已撤下「正在提交压缩」提示。继续验证超时和迟到响应不让已知状态退回提交中或未知，另一命令的终态只更新自己的卡片，不结束 B 的本地等待。

   D4 验证 B 按状态码和严格响应体展示 400/413/415 的拒绝文本，A 无该提示，两页均无对应共享卡片。意外 500、断网或无法识别的响应，在没有可靠执行证据时仍显示「压缩结果未知」，且不自动重发。

## 阶段 B：真实接线与持久验收（依赖后续能力）

以下是完整目标的必要交接，依赖 8.1、8.2、8.3 基础结算及 8.10；除非用户后续单独允许，不进入第二批或提前接通生产 `/compact`。

6. **命令执行与身份交接。** 在 `@.worktrees/compaction-d-manual/apps/server/src/commands.ts` 所在装配边界实现已识别命令的 run/done；在 A 线 `@.worktrees/compaction-a-lifecycle/apps/server/src/agent/compaction-lifecycle.ts` 的正式交接中传递固定 `compactionId` 和 `sourceCommandId`，不覆盖自动路径随机身份。先用受控摘要替身验证 run 提交、取消传播、无范围零模型调用、成功 summary 引用、HTTP 与日志结果及 ID 一致。错误写 done 失败时断言仍向上传递完全相同的原始错误。
7. **活动任务与暂存写入竞争。** 由 Agent 按 Session 协调写入。记录 C2 到达时的 busy 结论和命令 ID，后续等待只用于提交拒绝记录。复用现有写入器与暂存提交，把 C2 的 run 与 error done 一次提交。活动任务已占用时先等待其当前批次结束。在能让所有相关写入者通过同一边界等待的路径，可使用活动任务主动让渡的短写入点。禁止 C2 仅因看到 `stagedOccupied === false` 就自行抢占，也禁止活动任务在 C2 占位时直接调用同步 append 或第二个暂存批次。未纳入同一协调边界的同步路径由活动任务先完成，再于结算交接处写 busy 批次，交接完成且存储准入开放后才接受后续任务。协调只覆盖日志写入，不跨模型等待持有写入权。

   用真实 SQLite 和可控检查点覆盖双向时序。先挂起 C1 的批次并提交 C2，断言 C2 等待写入，释放后只结算原 busy。再在 C1 的让渡点挂起 C2 busy 提交，让 C1 到达普通追加或下一批暂存的边界，断言它按写入顺序等待，C2 提交后 C1 正常结算。未使用中途让渡的路径应验证交接前不占位，交接期间新任务不能抢先写。全程断言没有写入竞争失败、没有第二次摘要、`seq` 连续、C2 的两条记录成对确认。注入回滚、提交确认丢失、仍待核对和存储故障，验证不重复追加或发布、保持既有存储阻塞且保留原 busy 错误。
8. **恢复与 fork。** 在 `@.worktrees/compaction-d-manual/packages/session/src/recovery.ts`、`@.worktrees/compaction-d-manual/packages/session/src/fork.ts` 及正式压缩结算交接中，从可靠持久前缀恢复。在线路径先核对并安装原暂存结论，再比较前缀。先结算遗留压缩，之后补本会话自有命令缺失的 done，最后关闭实际打开的 Step 和 Turn。为已持久化的 `succeeded`、`failed`、`cancelled`、`interrupted` 分别验证缺 done 时的结果，失败与取消保留原语义，只有成功引用已提交摘要。已写 done 保持原样，只有缺少可靠结局才按中断结算。覆盖 run 后与压缩 start 后中断、尚未得出无范围结果时中断、修复写入失败、事务仍待核对。用真实 SQLite 重开与在线恢复验证：按同一 `commandId` 只补一次、结果与关联终态一致、恢复成功前准入保持关闭、模型零重调。子会话启动和在线恢复均不得为继承的 run 补写 done，无论它是否带有压缩终态。

   fork 用同一次父会话快照检查 Turn、Step 和独立压缩是否闭合。缺少命令 done 时保留稳定前缀中已有的运行记录。验收三类夹具：

   - 轮间压缩批次已提交且有 `compaction/end`，命令 done 尚未追加。以该终态为锚点，确认子会话继承终态。成功时同时继承摘要、checkpoint 及替换后的 surface，失败和取消显示对应结果。
   - `T1 内 busy run → T1 end → T2 start → busy done` 防御性夹具。以 T1 锚定，子会话保留完整的 T1 和 run，连 T1 是首个闭合 Turn 的情况也应成功。历史卡片显示「结果未记录」，T2 和边界之外的 done 不进入子会话。另测两轮间一条 run 缺 done、另一条命令已结算时，两张历史卡片分别保留各自的事实。
   - 轮间压缩已有 `compaction/start` 但未结束。验证仍回退到压缩开始之前，先前的稳定记录可保留，包括更早的命令 run。锚点位于未闭合 Turn 时继续拒绝 fork。

   断言继承事件原样保留且不重编号。真实 SQLite 重开子会话并触发在线恢复，两条路径均不新增父命令 done、不执行模型。父会话随后补写 done 不影响已发布的子会话。
9. **双客户端真实联验。** 用真实应用、Agent、临时 SQLite、两条真实 follow 和模拟 Provider 建立 A/B。先挂起 C1 生成或提交，从 B 提交 C2，受控验证 C2 返回一致的 busy 错误、摘要调用仍只有 C1。完成 C1 后，两端保留 C1 摘要卡和 C2 的 busy 卡。另在 C1 已结算且会话空闲时提交新的命令，分别覆盖可压缩和无范围，核对不会覆盖 C1。比较两端原始事件、HTTP（只 B 收到）、卡片顺序、ID、摘要、结果文字和重连/重开结果。覆盖 HTTP 响应丢失，证明共享卡片可恢复但不猜本地请求归属；断言压缩调用次数、持久记录、surface 和原聊天。该联验通过才可声称真实共享记录可用。

## 执行和验证约束

- 授权后逐切片先编写针对缺陷有失败能力的测试，验证预期失败，再实现最小变更；不使用 TypeScript `any`。涉及的 JS/TS 公共约定同步维护中文 JSDoc，内部注释只说明非显而易见的原因。
- 定向执行对应 Node/Vitest 测试，完成切片后运行 D 工作区实际可用的 `pnpm --filter @mharness/server test`、`pnpm --filter @mharness/web test`、`pnpm typecheck` 和 `pnpm --filter @mharness/web build`；按实际执行结果记录，避免将不同工作区的测试数相加为集成证据。
- 工作区既有未提交和暂存内容属于现有工作，依赖代码按实际版本逐项核对，不覆盖 C 工作区已暂存的 A/B 快照。首批工作结束后进行项目与 Codex 原生评审，发现问题先修复；不自行提交、推送、合并、勾销任务或进入第二批。
