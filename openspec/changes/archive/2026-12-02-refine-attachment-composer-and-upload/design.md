# Design

## Context

参见 `proposal.md` 的背景说明。当前实现中：
- `@apps/web/src/features/conversation/ConversationView.tsx` 先导入 `ConversationView.module.css` 再导入 `Button.tsx`，导致 `Button.module.css` 中同权重的 `.button { background: transparent; color: var(--mh-text) }` 覆盖了 `.composer-action` 的圆形背景；
- `@apps/web/src/features/conversation/AttachmentViews.tsx` 在草稿栏展示大卡片（缩略图 + 文件名 + 字节大小 + 文本状态 + 常驻移除按钮）与底部阻断提示行；
- `@apps/web/src/session/use-conversation.ts` 的 `addAttachments` 直接入队上传，未做客户端大小/SVG 预检；
- `@apps/web/vite.config.ts` 使用 `@vitejs/plugin-basic-ssl` 提供 HTTP/2，经 `http-proxy-3` 转发 `/api` 到 HTTP/1.1 后端；当代理出错或上游提前返回错误响应而未消费请求体时，HTTP/2 客户端流滞留在半关闭态，使浏览器 XHR 在发完首批 128 KiB 后无限等待 `WINDOW_UPDATE`。

## Goals / Non-Goals

**Goals:**
- 修复发送按钮样式覆盖，使启用态（蓝色圆底 + 白色箭头）与禁用态（淡灰圆底 + 浅色箭头）清晰可辨，运行态停止按钮保持清晰圆形底色。
- 重构草稿附件栏为紧凑视觉：图片仅展示圆角缩略图，上传中覆以半透明蒙版与居中动态 SVG 圆形进度条，成功后去蒙版；hover/focus 显示右上角圆形 `×` 移除按钮与上方仅含文件名的气泡提示；失败时在蒙版中提供重试入口并用上方气泡显示失败原因；通用文件采用紧凑文件名芯片并复用一致交互；移除草稿栏底部阻断文案行。
- 增加客户端上传前预检（单图 `10 MiB`、单文件 `50 MiB`、拒绝 `image/svg+xml`），不合规文件直接拒绝并给出提示，不发起网络上传也不留下无效草稿卡。
- 修复 Vite HTTP/2 代理与服务端提前错误响应的流挂起问题，确保任何提前错误响应都能让客户端 XHR 立即收敛为明确失败而非卡在 128 KiB。

**Non-Goals:**
- 不改动已提交消息流与 `QueueDock` 中的附件展示协议或 `ImageLightbox` 行为。
- 不改动服务端附件落盘格式、内容寻址路径或 `receiptId` 生命周期。
- 不移除 Vite 开发环境的 HTTP/2（保持多路复用 SSE 能力不变）。

## Decisions

1. **发送按钮样式优先级修复与主题色令牌**
   - 在 `ConversationView.module.css` 中使用 `.composer .composer-action`（更高选择器权重）并显式定义 `:disabled` 状态样式，彻底消除与 `Button.module.css` 导入顺序耦合。
   - 在 `theme.css`（明暗两套变量，保持 `theme.test.tsx` 一致性）中提供发送按钮启用蓝底（复用/对齐 `--mh-ongoing` 或专用 `--mh-send-bg` / `--mh-send-disabled-bg`）与禁用淡灰底色，使亮暗主题均有明确对比度。
   - 备选方案：修改 `Button.tsx` 增加 variant prop。未采用：改动面更大，且局部提高 `.composer .composer-action` 权重更小、零副作用。

2. **草稿附件紧凑交互与无障碍设计**
   - 图片草稿项固定 `64×64` 圆角缩略图容器，不渲染右侧文件名/大小/文本按钮；移除底部 `blockingReason` `<p>` 元素，但保持 `Composer` 提交门禁（`canSubmit` 仍受 `attachmentBlockingReason` 约束，禁用发送按钮与 Enter 提交）。
   - 右上角圆形 `×` 移除按钮与上方文件名/错误气泡默认 `opacity: 0; pointer-events: none`，在 `.draft-item:hover`、`.draft-item:focus-within` 下显现，兼顾鼠标悬停与键盘聚焦可达性。
   - 上传中（`queued` / `uploading`）在缩略图上叠加半透明蒙版与 SVG `circle` 进度环（`stroke-dasharray` / `stroke-dashoffset` 绑定 `progress`，`queued` 或 `0%` 呈现轻量旋转动画，`prefers-reduced-motion` 下退化为静态环）；`ready` 后移除蒙版。
   - 失败态（`error`）在缩略图上保留警示蒙版与居中重试图标按钮，上方气泡展示 `item.error`；通用文件以紧凑芯片仅展示文件名（无大小），同样配小型圆形进度指示、失败重试图标与 hover/focus 右上角 `×` 移除按钮。

3. **客户端上传前预检边界**
   - 在 `apps/web/src/session/attachments.ts` 导出纯函数 `validateDraftFile(file)`，与服务端默认限额对齐（图片 `10 MiB`、通用文件 `50 MiB`、拒绝 `image/svg+xml`）。
   - `useConversation.addAttachments` 对批量选择的文件逐一预检：合规文件正常进入草稿栏并上传；不合规文件不创建草稿项、不发起上传，将汇总原因写入 `notice`（经 `role="status"` 向用户反馈）。

4. **HTTP/2 代理与提前拒绝流清理**
   - 在 `apps/web/vite.config.ts` 中为 `/api` 代理配置 `configure(proxy)`：
     - 监听 `proxy.on("error", ...)`：若客户端响应尚未发送则返回 `502`/`500` JSON 错误并结束响应；同时对未消费完的 HTTP/2 请求流调用 `req.resume()` 并在响应结束后对仍未完成写入的 HTTP/2 流发送 `stream.close(NGHTTP2_NO_ERROR)`，使客户端 XHR 立即收到响应并结束上传流。
     - 监听 `proxy.on("proxyRes", ...)`：当上游返回 `statusCode >= 400` 且在客户端请求体尚未结束前关闭响应时，在 `res` `finish` 后主动结束未完成的 HTTP/2 请求流。
   - 在 `apps/server/src/attachments/routes.ts` 中：对于提前返回 `400`（如无效会话、SVG）或 `413`（超限）的路径，显式设置 `Connection: close` 或排空/中止未消费流，避免 HTTP/1.1 keep-alive 连接复用污染与代理挂起。

## Risks / Trade-offs

- **去掉草稿栏底部阻断文案后，旧单测可能断言该文案存在** → 同步更新 `Attachments.test.tsx` 与 `Composer.test.tsx`，改为断言无底部阻断文案、发送按钮禁用、进度蒙版/气泡/移除按钮及预检提示符合新规范。
- **HTTP/2 `stream.close(NGHTTP2_NO_ERROR)` 时机过早可能截断响应体** → 仅在 `res` 触发 `finish` 且 `req.complete === false` 时才对 `req.stream` 执行 `close(NGHTTP2_NO_ERROR)`，确保响应头与响应体已完整写出。
