# ORDO 功能与优化文档（v0.6 → v1.0 路线）

> 实现状态（2026-12-19，v0.9.5）：**导出独立应用改为轻量运行器**——mac `viewer/mac/main.swift`（Swift + WKWebView 原生壳，~100KB 二进制，模板 ~0.5MB，`viewer/shim.js` 只读 `window.ordo` 垫片），Windows `viewer/win/Launcher.cs`（.NET Framework 小启动器，尾部 `ORDOPAY1`+int64 长度，读追加 zip 解到 `%TEMP%`，调用系统 Edge/Chrome `--app`），由 `scripts/build-viewers.mjs` 与 GitHub Actions `Build ORDO Viewer runtimes` 构建；`src/standalone.js` 重写：导出 `app` → macOS 原生 `<名>.ordo.app`（写入 `Contents/Resources/doc.ordo`、改显示名、重签），非 mac → `<名>.ordo.app.zip`（纯 JS zip 保留可执行位），导出 `exe` → 任意平台产出单文件 `<名>.ordo.exe`（launcher + payload zip + 尾标记）；导出菜单与 `ordo_export` **只保留** `ordo` / `app` / `exe`（默认 ordo），旧 PDF/HTML/MD/DOCX/PPTX/XLSX 入口全部移除；运行模式底部翻页提示 `.hint` 隐藏；另修复：编辑界面切换页面时右侧滚动条闪一下（仅 `body.zoomed` 放大后显示）、编辑视图最小缩放为适应窗口并上下顶格。测试：`test/standalone.test.js` 6 项；smoke `aiExport` 改为校验 ordo/app/双点命名/旧格式被拒；`npm test` 29+75+6 与 smoke 全绿。
>
> v0.9.4 实现状态：**元素删除 / 引用到对话 / 视觉理解 / 手动与批量新建页 / 工具卡片折叠滚动 / 运行模式顶满与左侧翻页按钮 / 页号列表限高滚动**已落地——① 编辑模式下选中媒体块/HTML 组件/文字块后按 Delete/Backspace，或右键「删除元素」即可删除（无需先开「编辑」；`removeElement` 依赖的 `data-idx` 由 `renumberPages()` 维护，引用标签会同步清理）；② 右键任意元素「引用到对话」→ 右侧输入框上方 `#refBar` 出现引用标签，发送时 `refs` 随用户消息下发（`buildContext` 注入「用户明确引用了…」前缀），历史消息回放用 `userMessageHtml` 显示引用标签；③ 连接设置新增 `#fVision`「支持图片理解（视觉）」（`looksVisionModel` 按模型名自动识别，用户勾选后显式覆盖并持久化）；`src/gateway.js` 支持 OpenAI `image_url` / Anthropic `image(base64)` 多模态消息；可把图片拖进右侧面板或粘贴进输入框（最长边 1600 JPEG、上限 6 张 / 单张 20MB）；新增工具 `sys_view_image({path})`（IPC `ordo:sys:readImage`）与 `ordo_view_media({page,mediaId|index})`，调用后以「AI 查看了图片」视觉消息附给模型（`CHAT.pendingImages` 在全部 tool 结果入队后消费，保持 tool_calls/tool 配对）；④ 左侧页栏末尾纯文字「＋」`#railAdd` 与菜单「编辑 → 新建页」（⌘⇧N）手动新建空白页；⑤ `ordo_add_page` 支持 `pages` 数组 / `count` 批量新增（一次最多 200 页，`goto:false` 可留原页）；⑥ 工具卡片 `.tool` `max-height:104px; overflow-y:auto` 并带细滚动条；⑦ 运行模式 `#stage` padding=0、顶部对齐、`fit()` 按 `min(w/W,h/H)` 且不设 2 倍上限（上限 8 且向下取整避免 1px 滚动条），竖向页面上下紧贴视口；⑧ 运行模式左侧 `.runrail` 顺序为「退出 → 页号列表(`.rpages`, 限高 `calc(100vh - 190px)`、可滚动、隐藏滚动条) → 纯文字 ▲/▼ 翻页按钮(`.rnav`，绑定 `retreat()/advance()`，按页码/步进自动置灰)」；⑨ 去掉编辑模式底部黑色浮条 `.editbar`；编辑视图支持缩放（`S.zoom` 倍率 0.4–4，`fit()` 编辑模式按 `适应倍率 × S.zoom` 夹在 0.15–6；状态栏 `#stZoom` 改为 `− / 百分比 / +` 控件，点百分比重置；菜单「视图」新增放大/缩小/适应窗口 ⌘= / ⌘− / ⌘0；⌘/Ctrl + 滚轮以光标为中心缩放）；运行模式 `fit()` 忽略 `S.zoom` 始终顶满；⑩ 测试：gateway 单测新增视觉自动识别/显式覆盖与多模态请求体断言（29 项），smoke 新增 v10 阶段覆盖以上 UI 与工具行为，`npm test`（29+75）与 smoke 全绿。上一版 v0.9.3：每个文件多对话（`.chatbar` 下拉切换 + `＋ 新对话`，`userData/chats/<sha1>.json`，旧格式自动迁移，不写入 `.ordo`、不随导出）。

> 适用版本：ORDO Electron v0.6.0。本文档汇总已落地能力、当前问题、下一阶段功能设计（块级局部编辑、媒体删除、可中断 Agent、HTML 交互组件、跨平台）以及验收标准。**本文档只做规划与设计，不改代码。**

---

## 1. 产品定位

ORDO 是 **AI 主导的单文件文档编辑器 / 运行器**：

- 一份文档 = 一个 `.ordo` 自包含文件（JSON，图片 / 视频内嵌为 data URL，不依赖外部路径）。
- 人在左侧看页面、右侧对 AI 说话；唯一留给人的手动按钮是顶栏「编辑」。
- AI 通过工具直接操作文档（翻页、加页、删页、写内容、改尺寸、插入媒体、步进动画、导出），也能执行本机命令（`sys_shell`）。
- 一个文件对应一份对话（对话存本机 `userData/chats/`，不写进 `.ordo`，不随导出带走）。

**核心原则：最小改动、可归因、可撤销。** AI 应该像编辑一样「只改该改的那一块」，而不是每句话都重写整页或整份文档。

---

## 2. 已落地能力（v0.6 基线）

### 2.1 文档与页面

| 能力 | 说明 |
| --- | --- |
| `.ordo` 单文件 | JSON 格式（`format/version/title/page/pages[{html}]`），统一页面尺寸，读取时校验并夹取参数 |
| 页面尺寸 / 比例 | A4 竖/横、A5、A3、16:9、4:3、1:1、9:16 预设，或任意 240–4000px，可设版心边距 |
| 页内步进动画 | Markdown 行首 `++ ` 或 `data-step` 标记；运行模式下点一下出现一项，全部出现后翻下一页；支持逐项回退 |
| 几何检查器 | overflow / occlusion / overlap / clipped / upscale 检查，状态栏显示问题数 |
| 编辑 / 运行模式 | 顶栏「编辑」切换；运行模式负责步进与媒体交互，编辑模式支持直接改字 |

### 2.2 媒体（v0.6 已落地）

- 图片 / 视频 / 音频由 `ordo_insert_media({src, kind?, name?, page?, x?, y?, w?, h?})` 插入本机文件，主进程读成 `data:<mime>;base64,...` 内嵌（单文件上限 200MB）。
- 视频自动截首帧作封面（480 宽 JPEG）；渲染为「封面 + 视频 + 居中播放圆钮 + 自定义控制条（播放/暂停、可拖动进度条、时间、全屏）」；点击 / 双击可全屏，Esc 退出。
- 图片直接显示，不再生成 `<video>`；音频用原生控件。
- Chromium 拒绝 `<video src="data:...">`，渲染进程把 data URL 解码成 `Blob` 的 `blob:` 地址播放。
- 编辑模式隐藏控制条并暂停媒体；翻页或离开运行模式会暂停非当前页媒体。

### 2.3 文件管理与导出

- 新建（⌘N）、打开（⌘O）、打开最近、保存（⌘S）、另存为（⇧⌘S）、关闭前未保存询问（1.5s 超时兜底）。
- 导出：HTML（单文件全页面）、Markdown、Word `.docx`、PowerPoint `.pptx`（每页一张幻灯片）、Excel `.xlsx`（每页一个 sheet，含表格识别）、PDF（隐藏窗口 `printToPDF`）。导出只带文档模型，不带对话。
- 规范菜单栏：文件 / 编辑 / 视图 / 窗口 / 帮助；`⌘↩` 切运行编辑、`⌘\` 页栏、`⌥⌘H` AI 面板、全屏、DevTools。
- 标题栏 `文件名 — ORDO`，有未保存改动前缀 `● `。

### 2.4 文件关联与桌面启动

- `.ordo` 的 UTI 为 `com.ordo.document`，默认打开方式已设为 `com.ordo.editor`（ORDO）。
- `~/Desktop/ORDO.app` 是 Electron 外壳，`Resources/app/launcher.js` 直接 `require` 项目 `main.js`，双击永远运行最新源码；再次双击聚焦已有窗口（`second-instance`）。
- 访达双击 `.ordo` 或 `open xxx.ordo` 直接打开文件。

### 2.5 Agent、对话与上下文

- 工具调用轮数**不设上限**：直到模型不再调用工具、用户点暂停或连接出错。
- 上下文预算 48000 字符：截断超长工具结果（4000 字）、清理不成对的 tool / tool_calls、按用户消息分组、超预算从最早轮次折叠成一条摘要（最近一轮始终保留）。
- 一个文件一份对话，保存 / 另存为时迁移 `untitled` 对话到文件路径键，打开别的文件自动切换（带序号防竞态）。
- 每步持久化，重开文件可重建对话 UI（按 `toolCallId` 关联工具参数与结果）。

### 2.6 连接与安全

- 支持 OpenAI 兼容（`/chat/completions`）与 Anthropic（`/v1/messages`），流式 SSE；流式分片工具参数拼装；兼容网关返回整包 JSON 的情况。
- 多连接管理，API Key 用本机 `storage.key`（32 字节随机，权限 0600）+ AES-256-GCM 加密（`local:` 前缀），渲染进程只拿 `hasKey / keyHint`；兼容读取旧 `safe:` / `plain:`。
- 渲染进程 `contextIsolation + sandbox`，无 Node 直连；外链交系统浏览器；CSP `connect-src 'none'`。
- `sys_shell` 黑名单拒绝格式化磁盘、关机重启、fork 炸弹、删除系统根目录等极端命令。

---

## 3. 当前问题清单（按用户反馈与代码审视）

| 编号 | 问题 | 现状 | 严重度 |
| --- | --- | --- | --- |
| P-01 | 暂停 / 打断按钮「点了没反应」 | 流读取未响应 `AbortSignal`；等待工具命令时取消不生效；UI 必须等网络层返回才退出流式态 | 高 |
| P-02 | 没有删除媒体的工具 | 工具集只有 `ordo_insert_media / move / resize / place`，没有 `delete`；AI 只能整页重写来「去掉」媒体，且重写会丢媒体块 | 高 |
| P-03 | 只能整页重写，不能选哪里改哪里 | `ordo_set_page_content` 一次重写整页 HTML；改一个字也会重建整页 DOM，拖累步进、媒体、表格等结构化内容 | 高 |
| P-04 | 无法精确指向「哪一块」 | `ordo_get_page` 的 blocks 只有顺序 index 与预览，没有稳定块 id；用户选中内容时 AI 不知道选区 | 高 |
| P-05 | 缺少撤销 / 变更预览 | AI 的每次工具写入立即生效，无法一步撤销；写前没有 diff 预览 | 中 |
| P-06 | 只能 macOS 使用 | shell 写死 `/bin/zsh`、标题栏 `hiddenInset`、菜单与快捷键文案、桌面外壳均为 macOS | 高（跨平台） |
| P-07 | 媒体与块无稳定标识 | 保存重开后媒体只有 DOM 顺序，无法按 id 追踪 | 中 |
| P-08 | 长文档性能 | 全量重建页栏缩略图、全量 hydrate 所有媒体；大量内嵌视频时内存高 | 中 |
| P-09 | 工具反馈可读性 | 工具调用日志是一行文本，缺少状态（运行 / 成功 / 失败 / 被取消）与耗时 | 低 |
| P-10 | 权限与确认策略 | 只读工具与写入工具混在一起，缺少「写前确认」可选项 | 低 |
| P-11 | 没有原生交互组件 | 页面只有静态文本 / 表格 / 媒体，不能塞入可滚动、可点击、可运行的 HTML 小窗（图表、模拟器、迷你应用） | 高 |

> 说明：P-01 的代码层修复已在工作区开始（见 §4.3 方案），但**尚未完整验证与收尾**，以本文档验收标准为准。

---

## 4. 下一阶段功能设计

### 4.1 核心：块级局部编辑（选哪改哪，不重写整页）

#### 4.1.1 目标

用户说「把第二段标题改短一点」「删掉这句话」「把表格里 2025 改成 2026」「只把第三页那段加粗」时，AI 只修改命中的那一块 / 那一个单元格 / 那一段文字，**其他块的 HTML 字节保持不变**（包括 `data-step`、媒体块、表格）。

#### 4.1.2 块模型设计

- 每个顶层内容块在渲染与保存时都带稳定标识：`data-block-id="b_<page>_<seq>_<rand>"`（写入 `.ordo`），从 `data-text` 块、标题、列表、引用、代码块、表格、媒体块统一编号。
- 媒体块额外有 `data-media-id`（与 `data-block-id` 区分），便于删除 / 替换 / 改封面时精确定位。
- 页面 DOM 维护内存索引：`S.blocksByPage[page] = [el, ...]`，与 `ordo_get_page` 返回一致。
- `.ordo` 仍保持 v1 兼容（`pages[].html`），只在 HTML 属性里新增 id；旧文件打开时自动为块补 id 并在首次保存写回。

#### 4.1.3 新增 / 调整工具

| 工具 | 参数 | 作用 |
| --- | --- | --- |
| `ordo_get_selection` | 无 | 返回用户当前选区：所在页、选中的块 id 列表、选中的纯文本（≤2000 字）、是否有媒体被选中 |
| `ordo_get_page`（增强） | `{page?, blockId?}` | blocks 增加 `id`、`kind`（heading/paragraph/list/table/code/quote/media）、`html` 长度、`mediaId` |
| `ordo_read_block` | `{page?, blockId}` | 读取单块完整文本 / HTML / 样式 / 步进标记 / 媒体属性 |
| `ordo_update_block` | `{page?, blockId, markdown? \| html? \| text?}` | 只替换该块的内部内容或整块，保留该块 id、步进标记与外部布局 |
| `ordo_patch_block_text` | `{page?, blockId, find, replace, all?}` | 块内精确字符串替换（适合改几个字、改数字），不改 DOM 结构；找不到时报错并返回块文本便于模型修正 |
| `ordo_insert_block` | `{page?, afterBlockId?, markdown?, html?, index?}` | 在某块之后 / 页首 / 页尾插入新块，返回新块 id |
| `ordo_delete_block` | `{page?, blockId \| index}` | 删除单块；若是媒体块等价于删媒体 |
| `ordo_move_block` | `{page?, blockId, afterBlockId? \| toIndex}` | 页内移动块顺序 |
| `ordo_duplicate_block` | `{page?, blockId}` | 复制块到其后 |
| `ordo_set_block_step` | `{page?, blockId, step: true \| false \| number}` | 单独开关某块的步进属性（不再靠整页 `ordo_set_steps`） |
| `ordo_set_block_style` | `{page?, blockId, align?, color?, size?, bold?}` | 改单块排版样式（写入内联样式白名单） |
| `ordo_set_table_cell` | `{page?, blockId, row, col, text}` | 精确改表格单元格，不动整表 |

保留 `ordo_set_page_content` 作为「整页重写」显式工具，但系统提示中要求：**除非用户明确要求重写整页 / 清空页面，否则优先用块级工具**。

#### 4.1.4 用户选区联动

- 后端在渲染进程监听 `selectionchange`，把当前选区同步到 `S.selection`（防抖 150ms）。
- 输入框上方显示上下文 chip：`第 3 页 · 选中 2 个块` / `选中视频 sample.mp4` / `未选中（默认当前页）`，可点 × 清除。
- 发送消息时把选区摘要注入 system 提示 / 消息前缀：「用户选中了第 3 页第 2–3 块：……」，AI 第一选择就是 `ordo_patch_block_text` / `ordo_update_block`。
- 用户点击媒体块（运行模式或编辑模式均可）→ 选中该媒体，`ordo_get_selection` 返回 `mediaId`，可直接说「删掉它」「换成另一张图」「封面换一帧」。

#### 4.1.5 最小变更保障

- 每个写入工具返回 `changed: {blockId, before, after}` 摘要，工具日志显示 `b_3_2 · 12 字 → 9 字`。
- 冒烟断言：修改一块后，其余块的 `outerHTML` 哈希保持不变；步进标记与媒体块数量不丢。
- 失败原子性：一个工具内部先构建新节点，校验通过后才替换，出现异常不破坏原块。

#### 4.1.6 撤销与变更历史

- 每次用户消息触发的 AI 工具批处理作为一个事务：写前对涉及页面做快照（HTML 字符串栈，最多 30 步）。
- 顶栏 / 视图菜单加「撤销 AI 修改」`⇧⌘Z`（或 `⌘Z` 在运行模式可撤销）；状态栏显示「已改 2 块 · 撤销」。
- 可选「写前预览」：设置里开启后，非只读工具先展示 diff 卡片，用户点应用才写入。

### 4.2 媒体工具补齐

| 工具 | 参数 | 作用 |
| --- | --- | --- |
| `ordo_list_media` | `{page?}` | 列出媒体：`{mediaId, page, kind, name, x, y, w, h, duration, bytes, hasPoster}` |
| `ordo_delete_media` | `{page?, mediaId? \| index? \| name? \| all?}` | 删除指定媒体块（默认删除当前页最后一个或选中媒体）；返回删除数量；不会动页面其他内容 |
| `ordo_replace_media` | `{page?, mediaId, src, kind?, name?}` | 原位替换媒体文件，保留坐标尺寸；新文件重新内嵌与截封面 |
| `ordo_set_media_poster` | `{page?, mediaId, time?}` | 重新截取指定秒（默认 0.15s）作为视频封面 |
| `ordo_update_media` | `{page?, mediaId, x?, y?, w?, h?, name?}` | 合并现有 move / resize，一次改位置尺寸并写回 `data-*` |
| `ordo_export_media` | `{page?, mediaId, dir?}` | 把内嵌媒体导出为独立文件（默认 `~/Downloads/ORDO媒体/`） |

要求：

- `ordo_delete_media` 支持 `mediaId` / `name` / `index` / `all`，找不到时明确报「当前页没有名为 xx 的媒体，现有：…」。
- 删除后自动调用 `ordo_check` 并汇报剩余媒体数量。
- 渲染与保存路径保持 `mediaId` 稳定；`.ordo` 中媒体元数据同时写入 `data-media-id`。
- 系统提示明确列出「删媒体用 `ordo_delete_media`，不要用 `ordo_set_page_content` 整页重写」。

### 4.3 暂停 / 打断按钮（三层取消）

#### 4.3.1 根因

1. `chatStream` 只把 `AbortSignal` 交给首次 `fetch`，SSE 的 `reader.read()` 不响应 abort，网络层要等下一块数据或超时才返回。
2. 等待工具（尤其 `sys_shell`）时点击暂停，只改 `CHAT.aborted`，正在跑的子进程不会被杀。
3. 渲染层 `streamOnce` 的 Promise 只能等主进程事件才 resolve，点击后界面仍显示「正在输出」，体感「打断不了」。
4. 主进程在 abort 后可能仍发出 `done` 事件，而不是 `aborted`，渲染层无法区分。

#### 4.3.2 方案

- **UI 层**：点击圆形暂停按钮立即调用 `CHAT.cancelStream()` 结束当前等待（保留已输出文本并标注「已停止」），按钮恢复为发送态，状态栏显示「已暂停」；同时 `ORDO.chat.abort(requestId)`。
- **网络层**：`sseStream(body, signal)` 监听 abort → `reader.cancel()` → 抛 `GatewayError("aborted")`；OpenAI / Anthropic 两条读取循环每次迭代检查信号；主进程 abort 后统一发 `{type:"error", error:{code:"aborted"}}`，不再发 `done`。
- **工具层**：`sys_shell` 接收 `cancelId = requestId`，主进程 `activeShells` 记录子进程；`ordo:chat:abort` 时 `SIGKILL`（Windows 用 `taskkill /pid … /T /F`）；对「暂停先于命令启动」的竞态用 `abortedChats` 集合补杀。
- **状态机**：`idle → streaming → tool-running → stopping → idle`；`stopping` 时按钮显示为旋转 / 灰色并禁用重复点击，全部收尾后恢复。
- **协议完整性**：暂停后为未执行的 `tool_calls` 补 `{error:"用户已暂停，未执行"}` 的 `role:"tool"` 结果；已部分输出的 assistant 文本写入历史；保证下一次请求上下文合法。
- **快捷键**：`Esc` 在非弹层状态等价于点暂停。
- **验收**：mock 服务端每 200ms 吐一个字、持续 30s；点击暂停后 300ms 内按钮回到发送态、界面显示「已停止」、服务端连接关闭；执行 `sleep 15` 的 `sys_shell` 时点击暂停，2 秒内进程结束且记录 `aborted:true`。

### 4.4 跨平台（macOS / Windows / Linux）

#### 4.4.1 支持矩阵

| 平台 | 最低版本 | 运行方式 |
| --- | --- | --- |
| macOS | 11 Big Sur+（Apple Silicon / Intel） | `npm start` 或 `~/Desktop/ORDO.app` |
| Windows | 10 1809+ / 11（x64、arm64） | `npm start` 或桌面 `ORDO.bat`；后续 electron-builder NSIS |
| Linux | Ubuntu 22.04+ / Fedora 38+（x64、arm64） | `npm start`、`.desktop` 启动器；后续 AppImage / deb |

#### 4.4.2 代码适配清单

| 模块 | macOS | Windows | Linux |
| --- | --- | --- | --- |
| `sys_shell` | `/bin/zsh -lc`（缺失回退 bash） | `cmd.exe /d /s /c`（或 PowerShell 参数） | `/bin/bash -lc`（回退 `$SHELL`） |
| 杀进程 | `child.kill("SIGKILL")` | `taskkill /pid <pid> /T /F` | `child.kill("SIGKILL")`；建议 `detached:true` + 进程组 |
| 快捷键文案 | `⌘N` / `⇧⌘S` / `⌘↩` | `Ctrl+N` / `Ctrl+Shift+S` / `Ctrl+Enter` | 同 Windows |
| 窗口外壳 | `titleBarStyle:"hiddenInset"` + 红绿灯位置 | 标准边框，或 `titleBarOverlay` 自绘 | 标准边框 |
| 菜单 | 含 appMenu（关于/服务/隐藏/退出） | 文件/编辑/视图/窗口/帮助，退出在文件菜单 | 同 Windows |
| 路径 | `/`，`~` 展开 | 盘符 + `\`，`~` 同样展开；`path.resolve` 处理 | `/` |
| 字体栈 | `-apple-system, "PingFang SC"` | `"Microsoft YaHei UI", "Segoe UI"` | `"Noto Sans CJK SC", "WenQuanYi Micro Hei"` |
| 文件关联 | `CFBundleDocumentTypes` + UTI（已做） | 安装脚本写 `HKCU\Software\Classes\.ordo` 与 `ORDO.ordo\shell\open\command` | `.desktop` 中 `MimeType=application/x-ordo;` + `update-desktop-database` |
| 桌面启动器 | `ORDO.app`（加载最新源码） | `ORDO.bat`（`cd /d` 项目目录 + `npm start`），可创建快捷方式到桌面 | `ORDO.desktop`（`Exec=… npm start`，`Terminal=true` 或后台日志） |
| 媒体 | H.264/AAC 正常 | H.264/AAC 正常 | 官方 Electron 含专有编解码；需在目标发行版实测 mp4，异常时提示转 WebM |

#### 4.4.3 平台探测与提示

- 渲染进程已加 `body.mac / body.win`；后续加 `body.linux`，用于调整顶栏左侧留白（红绿灯占位仅在 mac 生效）。
- AI 系统提示动态生成平台名：「用户这台 macOS / Windows / Linux 电脑」，命令说明同步调整（`zsh` → `cmd.exe` / `bash`）。
- `ordo.app.info()` 返回 `{version, electron, chrome, node, platform, arch, encryptedScheme, userData}`，设置页展示。

#### 4.4.4 打包（后续）

- 用 electron-builder 出三平台产物：macOS dmg/zip（Developer ID 签名 + 公证）、Windows NSIS（可选 arm64）、Linux AppImage/deb。
- 应用图标统一使用 `docs/icon-1024.png`（mac icns / win ico / linux png 512）。
- 自动更新（electron-updater）作为 v1.0 可选项。

#### 4.4.5 测试矩阵

- 三个平台各跑：`npm test`（92 项纯 Node 单测）、`npm run smoke`（真窗口 E2E）、手动清单（打开 / 保存 / 导出 5 种格式 / 插入 mp4 播放全屏 / 暂停 / 删除媒体 / 修改单块 / 重启恢复对话）。
- CI（GitHub Actions）矩阵：`macos-latest`、`windows-latest`、`ubuntu-latest`，Node 22 + Electron 33，无显示器用 `xvfb-run`。

### 4.5 UI / UX 优化

1. **输入框上下文条**：显示当前页 / 选中块数 / 选中媒体 / 文档名，可点 × 清空；发送时随消息一起展示。
2. **工具调用时间线**：每个工具显示状态点（运行中脉冲 / 成功绿 / 失败红 / 取消灰）、耗时、一句话结果；可折叠全部。
3. **撤销 AI 修改**：顶栏提示条「AI 修改了 2 个块 · 撤销」，快捷键 `⇧⌘Z`；历史面板列出最近 30 次事务。
4. **写前预览模式**（可选）：调用写工具前先显示 diff（增/删行着色），点「应用 / 取消」。
5. **空状态与错误**：连接失败给出可点击的「打开连接设置」按钮（已有）；导出、保存失败用 toast + 状态栏。
6. **媒体选中框**：运行模式下点击媒体显示细虚线选中框与角标（类型 + 文件名），再点空白取消。
7. **性能**：页栏缩略图延后到 `requestIdleCallback`；媒体离开视口时释放 blob URL、回来重建；超过 50 页的文件启用页栏虚拟滚动。
8. **无障碍**：所有按钮有 `aria-label` 与键盘焦点样式；AI 面板可 Tab 遍历工具记录。

### 4.6 Agent 与上下文优化

- **计划-执行**：多步任务先由模型在一次回复里列步骤（存为 `assistant.plan`），再逐步调用工具；失败步骤重试不超过 2 次并回报。
- **只读并行**：`ordo_get_*`、`ordo_check` 等只读工具在同一轮内可并行执行（目前逐个执行），减少往返延迟。
- **工具参数校验**：执行前按 JSON Schema 粗校验必填项与类型，错误直接返回给模型纠正，不出「静默空操作」。
- **长任务进度**：`sys_shell` 超过 2 秒时向界面发送 `tool-progress` 事件（最后一行输出），不阻塞界面。
- **上下文**：
  - 已实现 48000 字符预算 + 折叠摘要；后续将摘要升级为模型生成（每 8 轮或超预算时异步生成，失败回退规则摘要）；
  - 工具结果按工具类型设上限：读状态 ≤3000、读页 ≤6000、命令输出 ≤4000；
  - 同一文件多次对话只保留最近 4000 条，超过 12MB 逐批淘汰（已有）。
- **文档级指令**：`.ordo` 的 `meta.instructions`（可选）作为该文档的附加系统提示，改文件即改 AI 行为。
- **权限分级**：只读 / 文档写入 / 本机命令 / 删除与格式化 四级；默认全开，可在设置里对「删除、覆盖已有文件、本机命令」开启逐次确认。

### 4.7 数据与安全

- `.ordo` 保持单文件自包含；媒体超 200MB 拒绝内嵌并提示压缩（建议命令 `ffmpeg -i in.mp4 -vf scale=1280:-2 -crf 28 out.mp4`）。
- 对话独立存放；导出任何格式都不含对话；`connections.json` 加密密钥与数据分离（`storage.key` 0600）。
- `sys_shell` 黑名单保留并扩展（`diskpart`、`format`、`bcdedit`、`shutdown /s`、`mkfs` 等跨平台规则）。
- 打开外部文件时只允许 `.ordo` 且 JSON 解析失败给出中文错误，不覆盖当前文档。

---

### 4.8 原生交互组件（HTML 小窗 / 可交互区域）

#### 4.8.1 目标

在页面里直接嵌入一段可交互的 HTML（图表、动画、小工具、计算器、mini app、数据面板等），表现为一个**可滚动、可点击、可输入**的小窗/区域；视觉上**无缝贴在底板上**（无边框、无阴影、透明底、无内边距），看起来就像页面本身长出来的一部分。运行模式可操作，编辑模式可选中、移动、缩放、删除。

#### 4.8.2 渲染方案

- 渲染载体：`<div class="component" data-component="1" data-comp-id="c_1_2" data-kind="html" data-mode="window">`，内部是 `<iframe class="ciframe" sandbox="allow-scripts allow-forms allow-modals allow-popups" referrerpolicy="no-referrer" scrolling="auto">`，内容通过 `srcdoc` 写入（不经网络，不依赖本地路径）；`data-html` 保存原始 HTML（`.ordo` 内嵌，和媒体一样自包含）。
- **默认无缝模式**：`background: transparent`、无 border / border-radius / box-shadow、`margin:0; padding:0`，组件根节点 `html,body{background:transparent}`；样式上与底板同一底色，肉眼分不出边界。可选 `frame:"card"`（细边框卡片）或 `frame:"none"`。
- 坐标尺寸复用媒体块一套：`x, y, w, h` 写在 `style` 上，编辑模式可拖动 / 四角缩放，AI 用 `ordo_move_component / ordo_resize_component` 或统一 `ordo_update_component`。
- 滚动：iframe 自带滚动条（`scrolling="auto"`），内容超高/超宽时出现；跑在运行模式时可滚轮 / 触控板 / 触摸滑动，组件区域内的滚动不会触发翻页或步进（事件不冒泡到页面，滚轮在组件内被 iframe 消费）。`data-scroll="inner|none"` 控制是否允许内部滚动；`none` 时按内容高度自适应（组件内脚本用 `ResizeObserver` 向父级 `postMessage({type:"ordo:resize", h})` 申请高度）。
- 交互：运行模式组件 `pointer-events:auto`，可以点击按钮、输入、拖滑块、Canvas 绘图；编辑模式组件 `pointer-events:none`，只作为区域被选中和缩放；`data-interactive="false"` 则纯展示（如静态 HTML 快照）。
- 组件脚本可向父级 postMessage：`ordo:resize`（自动高度）、`ordo:state`（自定义状态，持久化到 `data-comp-state`）；父级提供 `window.ORDO_COMP` 注入（`page`、`theme`、`width/height`、`onResize`），并约定不提供文件系统、Node、网络默认权限。
- 安全：`sandbox` 默认不含 `allow-same-origin`，与外层渲染进程隔离；`srcdoc` 内 CSP 默认 `default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:;`——即**可运行内联脚本与内联样式、可显示内嵌图片，但默认不可联网**；用户可对单个组件打开 `data-network="true"`（放开 `connect-src https:`，需在设置里确认）。

#### 4.8.3 工具

| 工具 | 参数 | 作用 |
| --- | --- | --- |
| `ordo_insert_html` | `{page?, html, x?, y?, w?, h?, frame?, scroll?, network?, interactive?, title?}` | 把一段 HTML 插入成组件块（内嵌进 `.ordo`）；不传 x/y 时落在版心内默认位置（如页面下半部居中），不传 w/h 时默认 480×320；自动避开已有块重叠可调 `ordo_place_media` 同类逻辑 |
| `ordo_insert_html_page` | `{page?, src}` | 读取本机 `.html` 文件 → 内嵌为组件（主进程 fs 读入，限制 5MB） |
| `ordo_set_html` | `{page?, compId, html}` | 替换组件内容，保留位置尺寸与 compId |
| `ordo_get_html` | `{page?, compId}` | 读取组件源码 |
| `ordo_list_components` | `{page?}` | 列出组件：`{compId, page, kind, title, x, y, w, h, scroll, network, interactive, bytes}` |
| `ordo_update_component` | `{page?, compId, x?, y?, w?, h?, frame?, scroll?, interactive?, title?}` | 移动 / 缩放 / 改属性 |
| `ordo_delete_component` | `{page?, compId? \| index? \| all?}` | 删除组件块（同 §4.2 媒体删除，绝不整页重写） |
| `ordo_reload_component` | `{page?, compId}` | 重新加载 srcdoc（用户改了内容或状态异常时） |

#### 4.8.4 与现有机制的兼容

- **步进**：组件可标为步进项（`data-step`），运行模式按顺序淡入；组件内部交互不推进步进。
- **检查器**：组件参与 overflow / overlap / clipped 检查；组件内部内容溢出不算页面问题（由组件自身滚动解决）。
- **导出**：
  - HTML：原样内联 `<iframe srcdoc="...">`（外层加 sandbox 与尺寸样式）；
  - PDF：`printToPDF` 会渲染 iframe 当前画面（需要时导出前触发 `ordo_reload_component` 并等待 load）；
  - DOCX / PPTX / XLSX：无法携带可运行 HTML，导出前对组件区域截一张快照（`webContents.capturePage` 局部裁剪 → PNG 内嵌）作为静态图，并附源码注释 / 备用文本说明；导出对话框需提示「组件在 Office 格式中将以截图形式呈现」。
- **文件格式**：见 §7 的 `type:"component"` 块（`html` 字符串或 `data:html/text`，超过 2MB 时建议压缩/提示拆分）。
- **性能**：组件不在当前页时 iframe 保留但停止动画（`visibility:hidden` 或移除 srcdoc 缓存状态），翻页回来重建；每页建议不超过 4 个活动组件；无限动画组件会在后台被节流。

#### 4.8.5 验收

- 冒烟：插入一个含按钮 + 滚动列表的 HTML 组件 → 运行模式下点击按钮计数 +1、内部滚动条 `scrollTop` 变化且当前页步骤不变；编辑模式下 `pointer-events:none`、可调整宽高；保存重开后组件、状态、高度保持；`ordo_delete_component` 只删组件不影响同页文字与媒体；导出 HTML 打开后组件仍可交互。
- 视觉：组件默认无边框、透明底，截图与底板无可见接缝（放大 200% 逐像素检查边缘无白边）。

## 5. 版本路线图

| 版本 | 主题 | 内容 | 验收 |
| --- | --- | --- | --- |
| **v0.7** | 局部编辑 + 媒体管理 | 块 id、`ordo_get_selection`、`ordo_read_block`、`ordo_update_block`、`ordo_patch_block_text`、`ordo_insert_block`、`ordo_delete_block`、`ordo_move_block`、`ordo_delete_media`、`ordo_replace_media`、`ordo_list_media`；撤销 AI 修改（单步） | 冒烟：改 1 块其余块 HTML 哈希不变；删除媒体后媒体数 -1 且页面文字不变；「删掉视频」不触发整页重写 |
| **v0.8** | 可中断 Agent + HTML 交互组件 | 三层取消（UI / 网络 / 子进程）、`stopping` 状态、Esc 暂停、协议补全；工具时间线状态与耗时；只读工具并行；`ordo_insert_html / insert_html_page / set_html / list_components / update_component / delete_component`，sandbox iframe 无缝透明组件 | 冒烟：慢流 300ms 内停止；`sleep 15` 2 秒内被杀；暂停后下一轮对话正常；插入按钮+滚动列表组件可点击、可滚动、不触发翻页，删除组件不影响其他块，HTML 导出可交互 |
| **v0.9** | 跨平台 | shell 三平台、菜单 / 快捷键文案、窗口外壳、字体栈、启动器（bat / desktop）、Linux/Windows 文件关联脚本、CI 三平台矩阵 | Windows 11 与 Ubuntu 22.04 上 `npm start` 可完成打开→AI 插入视频→播放→导出 PDF |
| **v1.0** | 打包与打磨 | electron-builder 三平台安装包、图标、自动更新（可选）、写前预览、摘要生成、性能优化（缩略图懒渲染、媒体释放）、完整帮助文档 | 三平台安装包可安装、文件关联生效、连续 30 轮工具调用无内存泄漏 |

---

## 6. 测试与验收清单（汇总）

### 6.1 自动化

- 纯 Node 单测：`test/gateway.test.js` 25 项、`test/exporters.test.js` 67 项；新增 `test/block-tools.test.js`（块级工具纯函数与最小变更哈希）、`test/abort.test.js`（SSE 取消）。
- Electron 冒烟 `test/electron-smoke.js` 新增：
  1. 取消：慢速 mock 流，点 `#btnSend` → `busy=false`、消息含「已停止」、主进程请求表为空；
  2. 取消命令：`sleep 15` → 点暂停 → `shell.aborted === true` 且耗时 < 3s；
  3. 块级编辑：`ordo_get_page` 返回块 id → `ordo_patch_block_text` 改一处 → 校验其他块 `outerHTML` 不变、步进数不变；
  4. 媒体删除：插入 mp4 → `ordo_list_media` → `ordo_delete_media({mediaId})` → 媒体数 0、页面文字保留；
  5. 选区：模拟选择两段文字 → `ordo_get_selection` 返回块 id 与文本；
  6. 交互组件：`ordo_insert_html` 插入按钮 + 滚动列表 → 运行模式下点击生效、滚动 `scrollTop` 变化、步骤不推进；编辑模式 `pointer-events:none`；`ordo_delete_component` 只删组件；保存重开后仍可交互。

### 6.2 手动验收（每平台）

- [ ] 打开 `.ordo`（双击 / 菜单 / 最近）→ 内容、媒体、步进正常。
- [ ] AI 说「删掉这个视频」→ 只删视频，其他内容不变。
- [ ] AI 说「把第 2 段第二句改短」→ 只改那一段。
- [ ] 点暂停 → 立刻停，按钮回发送态。
- [ ] 插入 1080p mp4 → 内嵌保存 → 重开可播、有封面、进度条、全屏。
- [ ] 插入一个 HTML 交互小窗：透明无缝贴底板、运行模式可点击 / 滑动，翻页和步进不被它干扰；重开文件仍可交互。
- [ ] 导出 HTML / Markdown / Docx / Pptx / Xlsx / PDF 文件可打开，不含对话。
- [ ] 新文档 → 对话为空；打开旧文件 → 对话切回该文件的记录。

---

## 7. 附：文件格式 v2 草案（向后兼容 v1）

```json
{
  "format": "ordo",
  "version": 2,
  "title": "未命名",
  "page": 1,
  "meta": { "instructions": "", "createdWith": "ORDO 0.9.0" },
  "pages": [
    {
      "id": "p_1",
      "blocks": [
        { "id": "b_1_1", "type": "heading", "level": 1, "text": "标题", "step": null },
        { "id": "b_1_2", "type": "paragraph", "html": "正文 <strong>加粗</strong>", "step": 1 },
        { "id": "b_1_3", "type": "media", "mediaId": "m_1", "kind": "video", "name": "sample.mp4", "src": "data:video/mp4;base64,…", "poster": "data:image/jpeg;base64,…", "dur": 1.2, "x": 217, "y": 503, "w": 360, "h": 203 },
        { "id": "b_1_4", "type": "table", "rows": [["列一", "列二"], ["a", "b"]] },
        { "id": "b_1_5", "type": "component", "compId": "c_1", "kind": "html", "title": "计算器", "html": "<button>+</button>", "frame": "none", "scroll": "inner", "network": false, "interactive": true, "x": 217, "y": 760, "w": 420, "h": 260 }
      ]
    }
  ]
}
```

- 读取：`version:1` 的 `pages[].html` 自动解析成 blocks 并补 id；`version:2` 直接使用 blocks。
- 写入：新保存一律写 v2；另提供 `html` 兼容字段便于旧版本读取（可选）。
- 所有工具都基于 blocks 操作，导出器从 blocks 生成目标格式，避免正则改 HTML。