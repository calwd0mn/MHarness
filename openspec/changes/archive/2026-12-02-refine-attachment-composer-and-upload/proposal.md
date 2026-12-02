# Proposal

## Why

当前前端输入区存在两类影响体验与可用性的问题：其一，发送按钮的圆形背景被 `Button.module.css` 覆盖导致启用/禁用态辨识度不足，且草稿附件栏的信息密度过高（常驻文件名、大小、移除按钮及底部阻断文案）；其二，Vite 开发环境启用 HTTP/2 代理后，当上游不可达或提前返回错误响应而未消费完请求体时，HTTP/2 流停在半关闭态导致浏览器 XHR 上传在 128 KiB 处永久卡死，同时前端缺少上传前的文件大小与格式预检。

## What Changes

- **发送/取消主按钮视觉修复与状态强化**：
  - 修复 `.composer-action` 与通用 `.button` 的样式覆盖问题，恢复明显圆形背景。
  - 发送按钮启用态采用蓝色圆底 + 白色箭头（适配明暗主题），禁用态采用清晰的淡灰色圆底 + 浅色箭头；运行态切换为取消按钮时保持清晰的圆形底色。
- **草稿附件栏紧凑化重构**：
  - 移除草稿栏底部的「附件上传中，请等待上传完成后再发送」与「存在上传失败的附件…」整行文案（仍保留提交门禁与按钮禁用态）。
  - 图片草稿项改为纯缩略图卡片：默认不显示文件名栏、大小和移除按钮；鼠标悬停或键盘聚焦（`:hover` / `:focus-within`）时，右上角浮现圆形 `×` 移除按钮，图片上方以气泡（tooltip）仅展示图片名称（不展示大小）。
  - 图片上传中（`queued` / `uploading`）在缩略图上覆盖半透明蒙版并居中展示动态 SVG 圆形进度条，上传成功后移除蒙版；上传失败时保留警示蒙版与居中重试按钮，上方气泡展示失败原因。
  - 非图片通用文件草稿项采用紧凑芯片（仅文件名，不展示大小），复用 hover/focus 右上角 `×` 移除按钮与小型圆形进度条/失败重试入口。
- **客户端上传前预检**：
  - 在 `addAttachments` 触发网络上传前，先按与服务端一致的默认限额校验单图上限（`10 MiB`）、单文件上限（`50 MiB`）与拒绝 `image/svg+xml`；不合规文件直接阻断上传并通过提示反馈具体原因，不产生无效草稿卡与无效网络请求。
- **HTTP/2 代理与提前错误响应防卡死**：
  - 在 Vite 开发服务器 `/api` 代理中对代理错误与上游提前结束的非 2xx 响应主动排空/关闭 HTTP/2 客户端请求流，消除浏览器 XHR 在 128 KiB 处永久卡死问题。
  - 在服务端附件上传路由提前返回 `400`/`413` 时确保不挂起未消费流，并补齐自动化回归测试。

## Capabilities

### New Capabilities

（无新增独立能力，全部归属既有规范的增量演进。）

### Modified Capabilities

- `execution-streaming`: 更新「Web 附件添加、并发上传与草稿管理」要求，补充客户端上传前大小/格式预检、紧凑型缩略图与气泡/蒙版进度交互、移除草稿栏底部阻断文案，以及发送按钮启用/禁用态清晰区分。
- `session-attachments`: 强化「两阶段流式上传与暂存凭证」在 HTTP/2 开发代理与服务端提前拒绝路径下的流终止可靠性，防止大载荷提前错误响应导致客户端上传流永久挂起。

## Impact

- 前端样式与组件：`apps/web/src/features/conversation/ConversationView.tsx`、`ConversationView.module.css`、`AttachmentViews.tsx`、`AttachmentViews.module.css`、`apps/web/src/theme.css`
- 前端上传与状态：`apps/web/src/session/attachments.ts`、`apps/web/src/session/use-conversation.ts`
- 开发代理与服务端上传路由：`apps/web/vite.config.ts`、`apps/server/src/attachments/routes.ts`
- 回归测试：`apps/web/src/features/conversation/Attachments.test.tsx`、`Composer.test.tsx`、`apps/web/src/dev-http2.test.jsx`、`apps/web/src/session/attachments.test.js`、`apps/server/src/attachments/routes.test.ts`
