# Tasks

> 交付批次分组：单批次 `B1`（1.1–3.1），涵盖 HTTP/2 代理与提前拒绝流清理、客户端上传前预检、发送按钮与紧凑草稿附件 UI 重构及全量回归验证。

## 1. HTTP/2 代理防卡死与上传前客户端预检

- [x] 1.1 在 `apps/web/vite.config.ts` 中为 `/api` 代理增加 HTTP/2 提前错误响应与代理异常的流清理逻辑，并在 `apps/web/src/dev-http2.test.jsx` 中新增 >128 KiB 请求在上游不可达与提前返回 413 时立即收敛不卡死的回归测试（运行 `pnpm --filter @mharness/web exec vitest run src/dev-http2.test.jsx` 验证通过）。
- [x] 1.2 在 `apps/server/src/attachments/routes.ts` 提前返回 `400`/`413` 路径中避免未消费流导致连接挂起，并在 `apps/server/src/attachments/routes.test.ts` 中补充验证（运行 `pnpm --filter @mharness/server exec node --import tsx --test src/attachments/routes.test.ts` 验证通过）。
- [x] 1.3 在 `apps/web/src/session/attachments.ts` 新增客户端文件预检纯函数 `validateDraftFile`（单图 `10 MiB`、单文件 `50 MiB`、拒绝 `image/svg+xml`），在 `apps/web/src/session/use-conversation.ts` 的 `addAttachments` 中集成预检并通过 `notice` 提示不合规文件且不发起上传，在 `apps/web/src/session/attachments.test.js` 与 `apps/web/src/features/conversation/Attachments.test.tsx` 中补齐单测并验证通过。

## 2. 发送按钮状态样式与紧凑草稿附件 UI

- [x] 2.1 修复 `apps/web/src/features/conversation/ConversationView.module.css` 与 `apps/web/src/theme.css` 中 `.composer-action` 的圆形按钮样式覆盖问题，实现启用态蓝色圆底 + 白色箭头、禁用态淡灰圆底 + 浅色箭头及明暗主题同步，在 `apps/web/src/theme.test.tsx` 与 `apps/web/src/features/conversation/Composer.test.tsx` 中验证通过。
- [x] 2.2 重构 `apps/web/src/features/conversation/AttachmentViews.tsx` 与 `AttachmentViews.module.css`：移除底部阻断文案行，图片草稿项改为纯圆角缩略图 + 上传中半透明蒙版与居中动态 SVG 圆形进度条 + 完成后去蒙版 + hover/focus 右上角圆形 `×` 移除按钮与上方仅文件名气泡 + 失败警示蒙版与居中重试按钮；通用文件改为紧凑文件名芯片并复用一致交互；更新 `apps/web/src/features/conversation/Attachments.test.tsx` 与 `Composer.test.tsx` 并验证通过。

## 3. 全量验证与双独立只读审查

- [x] 3.1 运行前端与服务端全量单测与类型检查（`pnpm --filter @mharness/web typecheck`、`pnpm --filter @mharness/web test`、`pnpm --filter @mharness/server typecheck`、`pnpm --filter @mharness/server test`）并执行两路独立只读代码审查。

## Workflow follow-up

- 根据双独立只读代码审查结论决定是否修复并等待用户确认提交与归档。
