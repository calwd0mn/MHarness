# Tasks

## 1. 基础视觉原语、测试运行器配置与受控待发队列组件

- [x] 1.1 更新 `apps/web/package.json` 的 `test` 脚本使 Vitest 同时执行 `.test.jsx` 与 `.test.tsx` 单测（保留 `node --test src/session/*.test.js` 纯逻辑测试）；在 `apps/web/src/theme.css` 补充状态语义色（进行中、成功、琥珀警示、危险悬停及代码块底色，同时支持系统明暗偏好与 `:root[data-theme="light"|"dark"]` 属性以替换 `fixture.tsx` 硬编码颜色表）；实现 `StateDot` 与 24px 紧凑披露行 `DisclosureRow` 组件，并通过组件单测验证四类状态语义、辅助技术状态文本、悬停箭头切换、键盘 `Enter`/`Space` 展开收起及 `prefers-reduced-motion` 降级。
- [x] 1.2 实现独立受控待发消息队列组件 `QueueDock`（空数组不渲染、单条直出预览与操作按钮、多条默认显示计数折叠头并可展开、行内编辑支持 `Enter` 保存与 `Escape` 取消及 IME 组合保护、移除与立即发送回调），在 `fixture.tsx` 增加队列预览场景并通过组件单测验证全部交互。

## 2. 会话标题缓存与 Composer 合一按钮先行重构

- [x] 2.1 在 `apps/web/src/session/` 新增纯 TypeScript（零 JSX/CSS 导入）的会话标题缓存与相对时间模块（`localStorage` 键 `mharness.sessions.titles`，按 `inherited-message < first-message < summary` 优先级提取前 24 个码点摘要，冷历史非空会话回退为 `会话 · <短ID前6位>`，容忍存储异常）；编写 `src/session/*.test.js` 单测验证自有消息覆盖分支继承标题、空白归一化、存储异常降级与重排不跳号。
- [x] 2.2 重构 `Composer` 与运行态判定（暂保留顶栏操作直至 `3.1` 切换）：移除 `<textarea>` 原生拖拽手柄并实现高度上限（`180px`）内随内容自动伸缩；支持默认 `Enter` 提交、`Shift+Enter` 换行、IME 组合输入保护（`isComposing`、`keyCode === 229` 及 `compositionend` 后 `10ms` 窗口）与 `event.repeat` 防连发；在 `useCompaction` 导出有界 `isCompacting` 并实现无死锁 `isTurnRunning`（校验 `state.status === "ready"` 避免断线或重启孤儿 `accepted` 死锁）；将右下角按钮改为单个圆形纯图标主按钮（带明确 `aria-label`，空闲态右箭头发送，运行态切换圆角正方形请求取消且保护草稿不误发，收到 `409 agent_busy` 且非运行态时在忙碌提示旁提供内联「取消任务」兜底，预留队列入队开关 Props）。升级 `app.test.jsx`、`approval-cancel-live.test.jsx` 与 `mcp-turn-acceptance.test.jsx` 的按钮查找辅助以支持 `aria-label`，并通过新增键盘/IME/运行切换/断线不锁死单测及既有全量测试。

## 3. 纯惰性会话创建、侧栏真折叠与顶栏精简

- [ ] 3.1 更新 `useConversation`、`SessionNavigation` 与 `ConversationHeader`：侧栏严格仅展示 `blank: false` 非空会话并渲染渐进缓存标题、运行呼吸点与相对时间（不主动捡取目录中的空会话）；实现侧栏收起时收缩列宽释放主区域并保留展开入口；移除顶栏「关闭会话」与「取消任务」按钮，将真实 `turn/end` 全枚举（`completed / aborted / blocked / max-tokens / interrupted / error`）映射为自然中文并在存在压缩或同步状态反馈时保持可见；落地纯惰性会话创建（从非空会话点击「新建会话」仅切回 `selected = null` 欢迎态并聚焦输入框；欢迎态直接可编辑草稿，提交普通消息时绑定 `creating` 互斥锁串行 `POST /api/sessions` → 同步刷新 `selectedRef`/`submissionsRef` 并 `confirmCreation` → `POST /messages`，处理创建失败保留草稿、创建在途切走会话中止自动发消息及欢迎态 `/compact` 拦截提示）。同步更新并通过 `session-selection.test.jsx`、`directory-sync.test.jsx`、`dev-fixture.test.jsx`、`app.test.jsx`、`tools-live.test.jsx`、`conclude-turn-live.test.jsx` 与 `mcp-turn-acceptance.test.jsx`。

## 4. 工具/推理/命令紧凑披露视图与底部审批瀑布流面板

- [ ] 4.1 重构 `ToolCard`、推理块与共享命令卡统一接入 `DisclosureRow`（`ToolCard` 在 `4.2` 前暂保留审批挂载以确保测试连续通过）：实现工具行关键参数/错误首行单行摘要、HTTP 审批确认状态完整映射（`已允许 · 等待结果 / 已拒绝 / 审批已失效 / 审批不存在`）、展开态圆角限高独立滚动 `IN / OUT` 双栏卡片及次级「协议详情」折叠区（完整保留原始参数、已校验参数、版本与 `meta`）；实现流式推理单行跟随最新思考行与 `/compact` 紧凑命令披露行。同步更新并通过 `tools-live.test.jsx`、`view.test.js`、`app.test.jsx` 与 `mcp-turn-acceptance.test.jsx` 工具及披露行断言。
- [ ] 4.2 将活跃待审批从 `ToolCard` 抽离为输入框正上方的 `ApprovalDock` 停靠面板（琥珀色警示条、原因、绑定工具名/版本与已校验参数预览、拒绝与单次允许主次按钮），实现多并发待审批 `1 / N` 瀑布流逐张切换，保持下方输入框与正方形取消按钮可达，并完整保留 `useApprovals` 请求锁、冲突/失效收敛与面板聚焦快捷键边界。同步更新并通过 `approval-live.test.jsx`、`approval-cancel-live.test.jsx`、`app.test.jsx` 与 `mcp-turn-acceptance.test.jsx`，新增多并发审批瀑布流单测。

## 5. 流式丝滑度管线、安全 GFM Markdown 与端到端回归

- [ ] 5.1 安装 `remark-gfm@^4.0.1`（更新 `apps/web/package.json` 与 `pnpm-lock.yaml`），重构 `AssistantMarkdown` 与消息视图：移除消息顶部冗余可见角色标题（保留 `<article>` 可访问语义，同步更新 `app.test.jsx` 中 `article.user` 文本断言），支持表格、任务列表与删除线，为代码块增加语言标签与紧凑复制状态顶栏，并在流式阶段实现前序已闭合顶层块缓存冻结（仅重解析尾部活跃块，保持禁原始 HTML 与安全链接白名单）。编写单测验证 GFM 渲染、安全过滤、未闭合围栏可读性及流式追加期间已闭合代码块节点不重挂载。
- [ ] 5.2 在 `FollowController` 草稿中增量维护 `text` 与 `reasoning` 字符串（含 `snapshot` 活动草稿初始化与 `tool-call-delta` 增量校验），在 `useConversation` 桥接层实现首片同步直通 + 同帧后续分片 `requestAnimationFrame` 尾刷合并（`snapshot`、`end`、原始 `event`、切态、错误与卸载立即取消挂起帧并同步提交）；重写 `MessageStream` 滚动跟随为同时观察滚动容器与内容列的单一持久 `ResizeObserver` + `{ top, maxTop }` 滚动账本（含本窗口发新消息自动恢复置底跟随），并增加运行 Turn 尾部流光状态提示（满 15 秒附加耗时并对合成历史时间戳做下界保护）。更新并通过 `follow-controller.test.js` 与 `app.test.jsx` 流式交接/滚动测试。
- [ ] 5.3 更新 `fixture.tsx` 覆盖全套视觉与交互演示场景，同步更新 `apps/web/scripts/session-directory-browser-acceptance.mjs` 浏览器目录验收脚本适配纯惰性创建、空会话隐藏与自然中文状态，执行 `pnpm typecheck`、`pnpm --filter @mharness/web test`、`pnpm --filter @mharness/web build` 及全套验收测试确认通过。

## Workflow follow-up

- 实现完成后执行双路独立只读代码审查（项目规范审查 + 通用缺陷与回归审查），向用户汇报发现并确认修复决策。
- 归档前执行设计溯源检查（核对是否需更新 `GLOSSARY.md` 或 `docs/adr/`），经用户明确确认后归档本次 OpenSpec 变更。
