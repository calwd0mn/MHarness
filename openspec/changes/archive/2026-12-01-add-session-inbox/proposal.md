# Proposal

## Why

MHarness 的活动 Turn 会拒绝新的普通消息，用户无法在模型工作时提交下一项任务或显式补充当前方向。现有 Web 已预留受控队列视图，可以接入服务端权威 Inbox，让已受理的内容跨断线和重启恢复。

## What Changes

- 以会话 Inbox 受理普通消息，按 FIFO 安排下一 Turn，允许在模型生成、工具处理、等待审批及独立压缩期间入队。
- 支持把待发消息引导到当前活动 Turn 的下一 Step，以及编辑或移除尚未领取的消息。
- 明确正常结束、输出上限、主动停止、异常、阻断和维护结束时的派发与唤醒规则。首次领取提交失败或 Agent 故障卸载后，待发内容停驻，等待新普通消息唤醒。
- 入队、变更及正式领取采用提交先于发布，支持稳定请求编号重试和经现有 `follow` 确认受理。
- 将 Web 的受控队列面板接入权威队列，保留单个发送／停止主按钮。
- 首次自有入队提交后即可从侧栏找回会话，并按最新活动时间参与在线排序。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `agent-execution`：会话 Inbox、幂等受理与变更、领取、步间引导以及运行和维护派发。
- `execution-streaming`：队列快照和增量确认、首次领取失败提示、会话目录和标题、Web 卡片与输入主动作。

- `tool-governance`：明确工具批次结束意向与待消费引导的交接。

## Impact

涉及 `packages/session` 的事件及 HTTP、SSE 契约，`apps/server` 的会话查询、Agent 调度、持久化和订阅，以及 `apps/web` 的提交协调与受控队列。继续通过现有 SQLite 会话日志持久化。范围限于普通文本消息及单条队列操作。
