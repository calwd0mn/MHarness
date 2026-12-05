# follow Assistant 流切换实施计划

以 b1 集成为基线。保留 Attempt 持久化格式与提交后结算顺序，在一个集成提交中切换双端协议。

## 2.1 共享 follow 契约

- 在 `packages/session/src/api/follow.test.ts` 先覆盖紧凑活动快照、带时间的全量实时分片及损坏记录或旧帧形状。用 `pnpm --filter @mharness/server exec node --import tsx --test ../../packages/session/src/api/follow.test.ts` 见证红灯。
- 更新 `packages/session/src/api/follow.ts` 与 `packages/session/src/api/contracts.ts`，直接复用 b1 的 `streamChunkSchema`、`assistantStreamRecordSchema` 和 `timedStreamChunkSchema.shape.time`。活动流数组只读。条数与作用域等跨对象校验由客户端安装路径负责。移除旧 `AssistantChunk` 导出。复跑定向测试及 `pnpm --filter @mharness/session typecheck`。

## 2.2 服务端权威时间与全量透传

- 先更新 `apps/server/src/agent/assistant-stream.test.ts`、`assistant-stream-projection.test.ts`、`manager.test.ts`、`apps/server/src/session/follow.test.ts`。验证 Attempt 实时帧与诊断记录使用同一接收毫秒，合法边界和终态计入序号，未知 Attempt 分片不污染修订号，旧冻结快照与压缩后展开保持一致。运行 `pnpm --filter @mharness/server exec node --import tsx --test src/agent/assistant-stream.test.ts src/agent/assistant-stream-projection.test.ts src/agent/manager.test.ts src/session/follow.test.ts`。
- 在 `apps/server/src/agent/assistant-stream.ts` 透传累加器返回的 `time`。在 `assistant-stream-projection.ts` 按当前 Attempt 透传并以共享累加器维护快照，版本与序号只在已推流帧推进。保留已关闭或非法分片仅进入诊断的边界、提交后 end 顺序和无变化时快照身份。
- 迁移 `apps/server/src/agent/model-turn.test.ts`、`apps/server/src/text-session.test.ts`、`apps/server/src/session/subagent-follow.test.ts` 的协议与首个正文片判断，保留非法分片隔离、跟随与取消断言。复跑定向套件、`pnpm --filter @mharness/server typecheck`、`pnpm --filter @mharness/server test`。

## 2.3 Web 草稿恢复与结构化状态

- 先改 `apps/web/src/session/follow-controller.test.js`，测试稀疏且乱序的块索引按首次出现排列、边界时刻、空分片首字延后、最新 usage、最终文本覆写、重复关闭或迟到分片仍推进序号、工具身份一致性，以及重连展开条数错误回滚。用 `pnpm --filter @mharness/web exec node --test src/session/follow-controller.test.js` 见证红灯。
- 更新 `apps/web/src/session/follow-controller.ts` 与 `view.ts`。重连先展开校验，私有折叠成功才原子公布，实时与恢复复用同一字段更新规则。按块索引定位，保持首次出现顺序，替换目标块及外层数组，事务回滚覆盖索引与工具状态。这里计划采用常数时间的索引定位和正文增量拼接，发布不可变数组时复制成本随块数量增长。终态改变文本时低频重拼。继续走 chunk 调度旁路及结算节点复用。
- 适配 `fixture.tsx`、`app.test.jsx`、`mcp-turn-acceptance.test.jsx`、`tools-live.test.jsx`、`approval-cancel-live.test.jsx`、`session/view.test.js` 和 `scripts/session-directory-browser-acceptance.mjs`。按真实正文分片等待，保留展示、结算、取消和重连断言。运行 `pnpm typecheck`、`pnpm --filter @mharness/server test`、`pnpm --filter @mharness/web test`、`pnpm --filter @mharness/web build`。另用现有 Chromium 启动目录浏览器验收，命令为 `pnpm --filter @mharness/server exec node --import tsx ../web/scripts/session-directory-browser-acceptance.mjs 'D:/Cdocument/desktop/QZH/usehook-exporter/node_modules/playwright-core'`。

## 计划评审核对

- 活动快照折叠在未发布的局部块数组和索引上完成，运行态仍保持不可变替换。测试快照和逐帧输入得到相同块状态。
- `packages/session/src/api/assistant-stream.ts` 有一项共享校验兼容补充。实时分片经 Zod 校验时应保留所有原始合法会话 JSON 字段，包括 Zod 投影会略过的合法自有键。用 `packages/session/src/api/follow.test.ts` 覆盖直接实时帧和活动快照单片记录，先验证字段丢失，再校验结构且保留原始分片。保留现有严格外层帧边界，按共享契约拒绝不合法分片。
