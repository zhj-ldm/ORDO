# ORDO

[![License: GPL-3.0](https://img.shields.io/badge/License-GPLv3-blue.svg)](LICENSE)
[![Format: Apache-2.0](https://img.shields.io/badge/.ordo%20format-Apache--2.0-green.svg)](docs/ORDO-%E6%A0%BC%E5%BC%8F%E8%A7%84%E8%8C%83.md)
[![Electron](https://img.shields.io/badge/Electron-33-47848F?logo=electron&logoColor=white)](https://www.electronjs.org/)
[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey.svg)](#跨平台)

> **AI 主导的单文件文档编辑器 / 运行器。** 用一个 `.ordo` 文件装下整份演示文稿：文字、图片、视频、表格、HTML 交互组件全部内嵌，既能当富文档编辑，也能像 PPT 一样全屏放映；右侧对话框里的 AI 通过 48 个工具直接改文档、操作界面，甚至读写这台电脑上的文件。

![ORDO 编辑器界面](docs/screenshot-editor.png)

## 特性一览

- **单文件 `.ordo`**：所有页面、样式、图片 / 视频 / 音频（自动截首帧作封面、可播放、进度条、应用内全屏）一律内嵌，拷走一个文件即可带走全部内容；支持 `.ordo` 文件关联与双击打开。
- **AI 直接改文档**：连接任意 OpenAI 兼容 / Anthropic 模型，AI 通过工具增删改页面与块、设置步进动画、改页面尺寸、批量建页，局部编辑而不用整页重写。
- **多对话**：同一文件可开多份互不共享记忆的对话，顶部下拉随时切换或新建。
- **引用与视觉**：右键任意元素「引用到对话」告诉 AI 说的是哪一块；支持把图片拖进 / 粘贴进对话框，AI 也能用 `sys_view_image` / `ordo_view_media` 主动看图。
- **原生 HTML 交互组件**：页面里可以直接嵌入可滑动、可点击的 HTML 小组件（沙盒 iframe，透明底无缝贴页面）。
- **演示模式**：页内步进动画、全屏顶满、左侧页号栏 + 翻页按钮、应用内视频全屏与明确的退出按钮。
- **导出**：只保留三种「双击就能放映」的运行格式 — `.ordo` / `.ordo.app` / `.ordo.exe`（HTML 交互组件、视频、图片全部保留）；AI 也可以直接调用 `ordo_export` 导出。
- **跨平台**：macOS / Windows / Linux 均可运行，附带启动脚本与文件关联安装脚本。

## 下载安装包

最新安装包在 GitHub Releases（[v0.9.5](https://github.com/zhj-ldm/ORDO/releases/tag/v0.9.5)）：

- **macOS（Apple Silicon）**：`ORDO-0.9.5-mac-arm64.dmg`，打开把 ORDO 拖进「应用程序」。
- **Windows（x64）**：`ORDO-0.9.5-win-x64.exe`（NSIS 安装包），双击安装。

本地自行构建：`npm ci && npm run viewers && npm run dist:mac`（DMG）或 `npm run dist:win`（Windows 安装包）；`.github/workflows/release.yml` 会在 macOS / Windows runner 上构建并发布到 Release（`workflow_dispatch` 或推送 `v*` tag）。安装包未做 Apple 公证 / Windows 代码签名，首次打开 macOS 若被拦，右键 ORDO → 打开。

## 截图

| 16:9 演示页 | 模型连接设置 |
| --- | --- |
| ![16:9](docs/screenshot-16x9.png) | ![连接设置](docs/screenshot-connection.png) |

| 新建文档 | 步进动画 |
| --- | --- |
| ![新建文档](docs/screenshot-newdoc.png) | ![步进动画](docs/screenshot-steps.png) |

## 导出独立应用（.ordo.app / .ordo.exe）

导出菜单（文件 → 导出）和 AI 工具 `ordo_export` 只保留三种运行格式，默认 `ordo`，文件名用两个点区分：

| 格式 | 产出 | 说明 |
| --- | --- | --- |
| `ordo`（默认） | `文档名.ordo` | 普通单文件，需要安装 ORDO 才能打开 |
| `app` | `文档名.ordo.app`（在非 macOS 系统上导出为 `文档名.ordo.app.zip`，拷到 Mac 解压即用） | macOS 原生只读运行器 + 当前文档，双击直接放映，无需安装 ORDO |
| `exe` | `文档名.ordo.exe` | Windows 单文件：小启动器 + 内嵌的渲染器与文档，双击后用系统自带的 Edge / Chrome 以应用窗口放映（Windows 10/11 x64） |

原理：运行器是**轻量只读壳**，不是整份 Electron——复用同一套 `renderer/`，强制运行模式，没有编辑 / AI / 写文件能力：

- **macOS**：`viewer/mac/main.swift`（Swift + WKWebView 原生窗口，约 0.5 MB），资源目录放 `renderer/`、`shim.js`（只读 `window.ordo` 垫片）与 `doc.ordo`。
- **Windows**：`viewer/win/Launcher.cs`（.NET Framework 小启动器，约 20 KB），导出时把 `launcher.exe + zip(renderer/index.html 注入垫片, app.js, doc.ordo) + 16 字节尾标记` 拼成一个 `.ordo.exe`；运行时启动器把负载解到 `%TEMP%` 并用系统 Edge/Chrome 的 `--app` 模式打开。
- **构建模板**：`npm run viewers`（macOS 上用 `swiftc` 编出 `viewers/darwin-<arch>/ORDO Viewer.app`；Windows 上用 `csc.exe` 编出 `viewers/win32-x64/launcher.exe`）。GitHub Actions `.github/workflows/build-viewers.yml` 在 macOS / Windows runner 上分别构建并上传产物（`viewer-darwin-arm64.zip`、`viewer-win32-x64.zip`），解压到 `viewers/` 即可；打 `v*` tag 时自动挂到 GitHub Release。
- **体积**：模板本身约 0.5 MB（Mac）/ 20 KB（Win）；导出的独立文件只比文档多约 0.5 MB（Mac）或 0.1 MB（Win 的渲染器压缩后），不再是 200 MB 级别。`viewers/` 不进 git（`.gitignore` 已忽略）。

## 版本摘要（v0.9.5）

v0.9.5 新增：导出只保留 `ordo`（默认）/ `app`（macOS 独立应用 `.ordo.app`）/ `exe`（Windows 单文件 `.ordo.exe`），双点命名；运行器改为轻量只读壳（Swift + WKWebView / C# 小启动器 + 系统浏览器），体积从 ~200 MB 降到 ~0.5 MB（Mac 模板）/ ~20 KB（Win 启动器），Windows 模板由 GitHub Actions 编译；主程序与独立运行器底部都不再显示翻页提示行；编辑器切换页面时不再闪出右侧滚动条（仅放大后显示）；编辑视图最小缩放为适应窗口并上下顶格。

v0.9.4 新增：编辑模式删除选中元素（Delete / 右键「删除元素」）；右键「引用到对话」；视觉理解（连接设置「支持图片理解」勾选、拖图/粘贴发图、`sys_view_image`、`ordo_view_media`）；人工「＋」新建页与 `ordo_add_page` 批量建页（`pages` / `count`，上限 200）；工具卡片限高 104px 内部滚动；运行模式页面顶满、左侧栏页号列表隐藏滚动条 + 圆角三角上/下翻页按钮（48px 触控热区）；去掉编辑模式底部黑色浮条；编辑视图支持缩放（状态栏 − / 百分比 / +、⌘/Ctrl + 滚轮、菜单「视图」⌘= / ⌘− / ⌘0），运行模式始终顶满。完整历史见 [docs/ORDO-完整优化文档.md](docs/ORDO-完整优化文档.md)。

---

## 运行

```bash
cd ordo-app
npm install        # 已装好可跳过；下载 Electron 失败时见下方「安装备注」
npm start
```

- 安装备注：若 `electron` 二进制下载报证书/网络错误，用镜像安装：
  `ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/" NODE_TLS_REJECT_UNAUTHORIZED=0 npm install`
- 测试：`npm test`（网关 29 项 + 导出器/文件格式 75 项 + 独立应用导出 6 项，纯 Node）；`npm run smoke`（真窗口 + 本地 mock 模型，端到端覆盖文档操作、系统工具、文件读写与导出、内嵌视频/图片播放与封面、对话折叠/循环/按文件存储，并截图到 `/tmp/ordo-*.png`）。
- **桌面应用**：`~/Desktop/ORDO.app` 是带 ORDO 图标与 `.ordo` 文件类型的 Electron 应用外壳，内部 `launcher.js` 直接 `require` 本目录的 `main.js`，所以双击永远运行当前最新源码，不是打包快照；再次双击会聚焦已有窗口（`second-instance`）。`.ordo` 默认打开方式已设为 `com.ordo.editor`（ORDO）：访达双击 `.ordo`、`open xxx.ordo`、或把文件拖到 Dock 图标都会在 ORDO 里打开。

## 界面

- 顶栏：左侧 `ORDO` + 文件名，**正中间是「编辑」按钮**（唯一留给人的手动编辑入口），右侧是连接状态胶囊（如 `● deepseek-chat`）与「运行」。
- 左侧页缩略图栏（随页面比例自动变化）；中间画布；右侧 AI 面板（拖左缘调宽 320–680px，`⌥H` 或 `›` 收起，收起后右缘出现「‹ AI」唤醒条）。
- 输入框：圆角框内右下角只有一个**圆形发送按钮**（↑）；发送中变为**圆形暂停按钮**（朱红双竖条，点一下打断 AI），不额外占一行。
- 状态栏：`页码 · 缩放 · 页面尺寸（可点，弹出比例预设）· 步进进度 · 模式 · 检查器`。
- 点击右上角连接胶囊 → 「模型连接」弹层：API 地址、API Key、模型、协议、温度、最大 token、测试连接、获取模型列表、多连接管理。
- 改字 / 运行模式、检查器（overflow / occlusion / overlap / clipped / upscale）、AI 工具循环均可用；未配置连接时自动退化为离线演示（只会几类固定指令）。

## 页内步进动画（像 PPT，单页里点一下出现一项）

- 标记：Markdown 里行首写 `++ ` 的段落 / 列表项 / 标题 / 引用 = 步进项（渲染为 `data-step`，去掉前缀）；也可直接写 `<p data-step>`；已有页面用 `ordo_set_steps`。
- 运行模式：进入页面时步进项隐藏（占位不跳版）；**点击页面 / → / 空格 / Enter / j = 先揭示下一项**，本页全部显示后再翻下一页；**← / PageUp / k / 点最左侧 22% = 先收回一步**，没有可收的则回上一页（回退到上一页时先显示其完成态，再按 ← 才逐步收起）。媒体块点按照旧只控制自己的播放。
- 右下角显示「本页 n / m 步」，状态栏显示「步进 n/m」；退出运行模式后所有内容照常可见可编辑。
- 已有示例：第 05 页的 5 条检查规则已标为步进项，进入运行模式翻到第 5 页即可试。
- AI：`ordo_step({action:"next|prev|reset|all", page?})`；`ordo_get_page` 的 `blocks` 会列出每块 `step` 序号；`ordo_get_state` 带 `revealed` 与每页 `steps` 数量。

## 页面尺寸 / 比例

- 7 个预设：A4 竖版 794×1123（默认）、A4 横版 1123×794、A5 559×794、A3 1123×1587、16:9 幻灯片 1280×720、4:3 1024×768、1:1 方形 1000×1000；`ordo_set_page_size` 还接受任意 `width`/`height`（240–4000px）和可选 `margin`。
- 改尺寸时版心边距、正文内边距、页脚、缩略图比例、缩放适配、检查器、媒体落位全部按新尺寸换算；已有媒体块会被收进新页面范围内。
- 人可以点状态栏的尺寸胶囊选预设；AI 直接调 `ordo_set_page_size`（整份文档统一尺寸）。

## 连接模型

一条连接（保存在 `app.getPath('userData')/connections.json`，macOS 为 `~/Library/Application Support/ORDO/connections.json`）：

| 字段 | 说明 |
| --- | --- |
| `id` | `conn_` + 12 位随机十六进制，自动生成 |
| `name` | 仅本机显示的名称，默认取 API 主机名 |
| `protocol` | `openai`（Chat Completions，`/chat/completions`）或 `anthropic`（Messages，`/v1/messages`） |
| `baseUrl` | Base URL。保存前会剥掉误粘的 `/chat/completions`、`/v1/messages`、`/models` 尾巴；OpenAI 兼容协议若结尾没有版本段（`/v1`、`/v4`、`/api/v3`…）自动补 `/v1` |
| `apiKey` | **只在主进程内存与落盘密文里存在**。本机 `storage.key`（32 字节随机密钥，权限 0600）+ AES-256-GCM 加密（`local:` 前缀，12 字节 IV + 16 字节 tag + 密文）；不依赖系统钥匙串（桌面外壳是重签名的 Electron 副本，走钥匙串会反复索要登录密码）。仍兼容读取旧版 `safe:`（钥匙串）与 `plain:`（base64）。渲染进程只拿 `hasKey` 与 `keyHint`（尾 4 位） |
| `model` | 模型名，可从 `/models` 拉取后选择，也可手填 |
| `temperature` | 0–2，默认 0.3 |
| `maxTokens` | 64–128000，默认 2048 |
| `headers` | 额外请求头（不允许覆盖 host / content-type 等保留头） |
| `createdAt` / `updatedAt` | 毫秒时间戳 |

规则：

- 非本机地址必须是 `https://`；`http://` 仅允许 `localhost` / `127.0.0.1` / `*.local`（本地 Ollama 等）。
- 更新时 `apiKey` 留空 = 保留原 Key；`clearKey: true` = 清空。
- 多连接可共存，`activeId` 指向当前使用的那条；首次保存自动激活。
- 鉴权：OpenAI 兼容 → `Authorization: Bearer <key>`；Anthropic → `x-api-key` + `anthropic-version: 2023-06-01`。
- 端点解析：`endpoints(protocol, baseUrl)` → `{ base, messages, models }`，弹层里实时显示「实际请求」。

### IPC 通道（contextIsolation + sandbox，preload 只暴露 `window.ordo`）

| 方法 | 方向 | 说明 |
| --- | --- | --- |
| `ordo.connection.list()` | invoke | 返回 `{ activeId, connections[] }`（已脱敏） |
| `ordo.connection.save(conn)` | invoke | 新建/更新并激活，返回 `{ connection, list }` |
| `ordo.connection.remove(id)` / `activate(id)` | invoke | 删除 / 切换当前连接 |
| `ordo.connection.test(conn)` | invoke | 先 `GET /models`（测延迟、数量），无该接口时回退一次最小对话请求 |
| `ordo.connection.models(conn)` | invoke | 拉模型列表（去重排序） |
| `ordo.chat.start({ requestId, messages, tools })` | invoke | 启动一次流式请求；主进程异步用 `webContents.send('ordo:chat:event', { requestId, event })` 推回 `text` / `reasoning` / `done` / `error` |
| `ordo.chat.abort(requestId)` | invoke | 中断流式请求 |
| `ordo.app.info()` | invoke | 版本、平台、加密方式（`local-aes-256-gcm`） |
| `ordo.sys.shell({ command, cwd?, timeoutMs? })` | invoke | 用 `/bin/zsh -lc` 在用户 Mac 上执行命令；默认 cwd 为主目录，超时 1s–300s（默认 60s）；返回 `{ exitCode, stdout, stderr, timedOut, cwd, durationMs }`，stdout 截断 12000 字、stderr 6000 字 |
| `ordo.sys.open(target)` | invoke | 用系统默认方式打开网址（交默认浏览器）或本机文件 / 文件夹 |

安全：渲染页 CSP `connect-src 'none'`，渲染进程不能直连网络；`nodeIntegration: false`、`contextIsolation: true`、`sandbox: true`；导航与 `window.open` 被拦截，外链交系统浏览器。

## 模型 ↔ 工具（Agent 循环）

渲染进程持有对话历史，主进程只做协议转换与流式传输。一轮对话：`chat.start` → 流式文本 → `done` 带回 `toolCalls` → 渲染进程逐个执行工具、把结果作为 `role:"tool"` 追加进历史 → 再次 `chat.start`，**不限制轮数**：直到模型不再调用工具、用户点暂停或连接出错才结束；暂停时会为未执行的工具补上「用户已暂停，未执行」的结果，保持消息协议完整。

工具（名称即 OpenAI function name / Anthropic tool name）：

**界面与媒体（ordo_，12 个）**：`ordo_get_state`、`ordo_goto`、`ordo_next`、`ordo_prev`、`ordo_set_mode`、`ordo_set_edit`、`ordo_set_panel`、`ordo_insert_media`、`ordo_move_media`、`ordo_resize_media`、`ordo_place_media`、`ordo_check`

**文档结构（ordo_，5 个，全部发生在当前窗口）**：

| 工具 | 参数 | 作用 |
| --- | --- | --- |
| `ordo_get_page` | `{ page? }` | 读某页（默认当前页）的纯文本、步进数量与 `blocks`（顶格块的 `index`、`tag`、`preview`、`step`、`media`） |
| `ordo_new_document` | `{ title?, pages?: string[] }` | 清空整份文档重新开始（不是新窗口）；`title` 改文件名（自动补 `.ordo`），`pages` 每项是一页 Markdown 正文；不给 `pages` 则只留一页空白 |
| `ordo_add_page` | `{ index?, markdown? }` | 在 `index` 处加页（默认当前页之后），可带 Markdown 内容；不指定 `index` 时新页成为当前页 |
| `ordo_delete_page` | `{ page? }` | 删页（默认当前页）；只剩一页时清空为空白页 |
| `ordo_set_page_content` | `{ page?, markdown?, html? }` | 用 Markdown（或原生 HTML）重写整页正文；`mdToHtml` 支持 `#` 标题、列表、`>` 引用、代码块、`**粗体**`、行内 `code`，以及行首 `++ ` 步进项 |

**步进与页面尺寸（ordo_，3 个）**：

| 工具 | 参数 | 作用 |
| --- | --- | --- |
| `ordo_set_steps` | `{ page?, steps: number[] \| "all" \| "none" }` | 按正文顶格块序号（1 起）标记步进项；会先清掉该页原有步进标记 |
| `ordo_step` | `{ action: "next"\|"prev"\|"reset"\|"all", page? }` | 控制步进显示；先传 `page` 会跳到那页 |
| `ordo_set_page_size` | `{ preset? \| width+height, margin? }` | 改整份文档的页面尺寸 / 比例；预设 `a4 / a4landscape / a3 / a5 / 16:9 / 4:3 / 1:1 / 9:16` |

**电脑控制（sys_，2 个）**：

| 工具 | 参数 | 作用 |
| --- | --- | --- |
| `sys_shell` | `{ command, cwd?, timeout_ms? }` | 通过 `ordo.sys.shell` 执行 zsh 命令（文件、脚本、装包、系统命令都行）；返回 `exitCode/stdout/stderr` |
| `sys_open` | `{ target }` | 用默认程序打开 URL 或本机路径（支持 `~`） |

- 主进程 `SHELL_DENY` 黑名单兜底：格式化磁盘、改写块设备、关机重启、fork 炸弹、删除系统根目录等极端破坏性命令直接拒绝并返回说明，不会执行（清单见 `main.js`）。其余命令不做确认，AI 直接调用（完全访问模式）。
- `ordo_get_state` 额外返回 `pageList: [{ page, chars, preview, media }]`，系统提示每轮注入页面列表，所以 AI 始终知道有几页、当前在第几页、每页大概写了什么。
- 新建/加页/删页后 `rebuildAfterDocChange` 统一重建左侧页栏、运行模式页栏、页脚与页码、重新绑定改字、重新 fit；`ordo_new_document` 之后用户若在改字模式，编辑能力仍在。

- 页面坐标系以当前页面尺寸为准（默认 794×1123 A4）；`check()` / `autoPlace()` / 媒体落位都动态读取 `S.pw / S.ph / S.m`，不再写死。
- 系统提示内置 ORDO AI SPEC 七条（忠实意图 / 可归因 / 不静默覆盖 / 声明不确定 / 人保留决定权 / 说明做了什么 / 权限逐级申请），并注入当前页与媒体块状态。
- 流式兼容：`reasoning_content`（DeepSeek 等）折叠显示为浅色思考块；兼容网关无视 `stream:true` 返回整包 JSON 的情况也能解析；SSE 里分片到达的 `tool_calls` / `input_json` 会拼装完整。

## 文件管理、导出与菜单

- 文件模型：一个 `.ordo` 文件 = JSON（`format:"ordo"`、`version`、`title`、`page`、`pages:[{html}]`），整份文档统一页面尺寸；`.ordo` 内不含对话。
- 文件菜单（macOS 规范）：新建 `⌘N`、打开 `⌘O`、打开最近（userData/recents.json）、保存 `⌘S`、另存为 `⇧⌘S`、导出子菜单（`ORDO 文档（.ordo）` / `macOS 独立应用（.ordo.app）` / `Windows 独立应用（.ordo.exe）`）、关闭窗口 `⌘W`；编辑菜单用系统 roles；视图菜单：切换运行/编辑 `⌘↩`、页栏 `⌘\`、AI 面板 `⌥⌘H`、全屏、DevTools；帮助菜单。
- 导出（`src/exporters.js`，纯 Node 自实现 ZIP，无第三方依赖）：HTML 为单文件、含全部页面；Markdown 按页输出；DOCX 按每页正文块生成；PPTX 每页一张幻灯片；XLSX 每页一个 sheet（含 Markdown 表格时按表格写出）；PDF 用隐藏窗口 `printToPDF`。导出只带文档模型（`docModel()`），不带对话。
- 标题栏显示 `文件名 — ORDO`，有未保存改动时前缀 `● `；关闭窗口 / 退出前询问是否保存（`ordo:close-ask` 握手，1.5s 超时强关）。
- 打开非 `.ordo` / 损坏 JSON 会给出明确错误提示，不会覆盖当前文档。

## 媒体（内嵌图片 / 视频 / 音频）

- AI 通过 `ordo_insert_media({src, kind?, name?, page?, x?, y?, w?, h?})` 插入本机真实文件：主进程把文件读成 `data:<mime>;base64,...` 内嵌进文档（`MEDIA_INLINE_LIMIT = 200MB`，超过请先用 ffmpeg 压缩），`.ordo` 单文件自包含、不依赖外部路径。
- 视频自动截首帧封面（480 宽 JPEG，`data-poster`），渲染为「封面 + 视频 + 中央大播放圆钮 + 自定义控制条（播放/暂停、可拖动进度条、`00:00 / 00:01` 时间、全屏按钮）」；点击视频或双击可全屏播放，Esc 退出。图片直接显示，不生成 `<video>`，悬停出现放大全屏按钮；音频用原生控件。
- Chromium 拒绝 `<video src="data:...">`（`Media load rejected by URL safety check`），所以 `toPlayableUrl()` 在渲染进程把 data URL 解码为 `Blob` 并生成 `blob:` 地址播放；图片直接用 data URL。
- 编辑模式下媒体不响应点击、控制条隐藏；离开运行模式或翻页会暂停视频/音频。

## 对话与上下文管理

- **一个文件一份对话**：对话存在 `userData/chats/<sha1(key)>.json`（`key` 为文件绝对路径，未保存的新文档用 `untitled`）；`.ordo` 与任何导出文件都不含对话。新建文档回到空对话并显示欢迎；保存/另存为后把 `untitled` 对话迁移到新文件路径；打开另一个文件自动切换到它自己的对话（带序号保护，避免异步竞态）。
- 上下文预算 `CONTEXT_BUDGET_CHARS = 48000` 字符：构建请求前截断超长工具结果（4000 字），丢弃不成对的 `tool` / `tool_calls`（有文本则降级为普通 assistant），按用户消息切组；超出预算时从最早轮次开始折叠成一条 `【较早对话摘要（N 轮，原文已折叠以节省上下文）】` 的 user 消息，最近一轮始终原样保留。
- UI 重建（`renderChatHistory`）按 `toolCallId` 关联工具调用与结果；每步持久化，重开文件可看到历史对话。

## v0.8 新增（暂停 / 局部编辑 / 媒体 / HTML 交互组件 / 导出 / 跨平台）

### 暂停 / 打断
- 输入框右下角圆形按钮：发送中自动变为朱红暂停按钮；点一下或按 `Esc` 立即停止当前流式响应、中止网络请求并终止正在运行的 `sys_shell` 子进程（跨平台杀进程树），按钮马上恢复为发送。`streamOnce` 有本地 `cancelStream` 回调，不依赖网络层超时才退出。

### 块级局部编辑（不再整页重写）
- 每个顶格块都有稳定 `data-block-id`，媒体有 `data-media-id`，HTML 组件有 `data-comp-id`。
- 选中文字 / 点击媒体或组件会记录选区（`S.sel`），自动注入系统提示，AI 可用 `ordo_get_selection` 读到「第几页 + blockIds + 选中文字 / mediaId / compId」。
- 新工具：`ordo_get_selection`、`ordo_read_block`、`ordo_update_block`、`ordo_patch_block_text`（find/replace、append、prepend）、`ordo_insert_block`、`ordo_delete_block`、`ordo_move_block`、`ordo_duplicate_block`、`ordo_set_block_step`、`ordo_set_table_cell`。`ordo_set_page_content` 仅保留给「整页重写」场景。

### 媒体管理
- `ordo_list_media`、`ordo_delete_media`（mediaId / name / index / all）、`ordo_update_media`（x/y/w/h/name）、`ordo_replace_media`（换文件、重新截封面、fit 保持比例）、`ordo_set_media_poster`（指定秒数重新截帧）。删媒体只动媒体块，不碰文字。

### HTML 原生交互组件
- 页面里放一个沙盒 iframe 小窗（`sandbox="allow-scripts allow-forms allow-modals allow-popups"`，不给 `allow-same-origin`，拿不到本机文件与 Electron）：**默认透明底、无边框、无阴影，无缝贴在底板上**；`scroll:"inner"` 内部可滚动，`scroll:"none"` 按内容高度自动伸缩；可点击、输入、拖动、跑脚本、放小游戏 / 图表 / 表单 / 小网页。
- 编辑模式下可拖动位置、右下角手柄缩放，内部 iframe 暂停接收指针；运行模式下直接操作组件，点组件不会触发翻页。
- 工具：`ordo_insert_html`、`ordo_insert_html_page`（读本机 `.html`，经 `ordo:file:readText`，上限 2MB）、`ordo_set_html`、`ordo_get_html`、`ordo_list_components`、`ordo_update_component`（x/y/w/h/title/frame/scroll/interactive）、`ordo_delete_component`、`ordo_reload_component`。`frame:"card"` 才带细边框卡片样式。

### 导出
- **HTML / PDF**：导出 HTML 内嵌运行时，打开时从 `data-*` 水合出图片、可播放视频（`data:` 自动转 `blob:` + 原生 `controls` + 封面）、音频、以及可交互的 HTML 组件 iframe（透明无边框）。PDF 导出窗口启用 JS 并等待 `__ORDO_READY` 后再打印，组件与媒体都能渲染进去。
- **Markdown**：组件输出标题、可读文字与完整 HTML 源码块；媒体块带文件名与类型。
- **Word / PowerPoint / Excel**：组件输出标题、可读文字、占位说明（Word 附带前 40 行源码），不会丢内容或让文档打不开。

### 对话滚动
- 聊天区只有用户本来停在底部时才自动跟随；往上翻历史时新输出不会把人拽回底部（`feedPinned` + `scrollFeed()`）；用户自己发消息时强制回到底部。

### 跨平台
- 主进程 shell 已按平台选择：macOS `zsh -lc`、Linux `bash -lc`、Windows `cmd /c`，并跨平台杀子进程树；系统提示里的平台名与 shell 名动态生成，不再写死 macOS。
- 启动器与文件关联脚本在 `launchers/`：Windows 双击 `ORDO.bat` + `install-windows-fileassoc.ps1`；Linux `ORDO.sh` + `install-linux.sh`（注册 MIME 与 `ordo.desktop`）；macOS 继续用 `~/Desktop/ORDO.app`。所有启动器都直接运行项目最新源码，不是打包快照。

## 目录

```
ordo-app/
  package.json
  main.js               Electron 主进程：窗口、菜单、文件/导出/对话/媒体 IPC、文件关联入口、本机加密连接存储
  preload.js            contextBridge → window.ordo（含 window.ordo.file）
  src/gateway.js        连接存储 + URL 规范化 + SSE 解析 + 两种协议（纯 Node，可单测）
  src/docfile.js        .ordo 序列化 / 解析与校验
  src/exporters.js      HTML / Markdown / DOCX / PPTX / XLSX 导出（含自实现 ZIP）
  renderer/index.html   ORDO 界面（样式、页面引擎、步进、媒体播放器、HTML 交互组件、选区）
  renderer/app.js       连接弹层、流式对话、工具集（46 个）、块级编辑、对话管理、文件/导出/菜单逻辑
  launchers/            Windows / Linux 启动器与 .ordo 文件关联脚本
  test/gateway.test.js  25 项网关单测
  test/exporters.test.js 75 项导出器 + .ordo 格式单测（含组件/媒体导出）
  test/electron-smoke.js 端到端冒烟（文件 / 媒体 / 对话 / 循环 / 系统工具 / 块编辑 / 暂停 / 滚动 / 组件）
  test/fixtures/        sample.mp4、sample.png
  docs/                 图标与截图
```

桌面应用：`~/Desktop/ORDO.app`（Electron 外壳，`Info.plist` 声明 `com.ordo.document` 并关联 `.ordo`，`Resources/app/launcher.js` 加载本目录最新 `main.js`）。

## 这一版没有做

- 步进动画只有一种效果（淡入 + 轻微上移 14px，0.45s）；暂时没有逐字、飞入、退场、自动播放、计时等更多动画类型，也没有步进项拖动排序（顺序 = 文档顺序）。
- 打包分发（electron-builder / 签名 / 公证）未配置，桌面 `ORDO.app` 是加载最新源码的开发态外壳。
- 启动不自动恢复上次未保存的文档，需要从「打开最近」或访达双击 `.ordo` 打开。
- 超过 200MB 的单个媒体不会内嵌，需先压缩。
- `sys_shell` 同步等待命令执行完才返回，长任务请让命令自己后台跑或调大 `timeout_ms`（暂停按钮会终止它）。
- Word / PowerPoint / Excel 里的 HTML 交互组件只能是静态占位 + 文字，交互效果请用 HTML 或 PDF 导出查看。
- 导出 HTML 的文件大小包含内嵌媒体与组件内容（与 `.ordo` 同量级）。
- 联网搜索、屏幕截图与鼠标键盘直控（等后续接入）。

## 贡献

欢迎提 Issue 和 Pull Request。提交前请先跑一遍 `npm test`；涉及界面的改动建议再跑 `npm run smoke` 并附上截图。

## 开源协议

本项目采用「软件 + 格式」分开授权的双协议：

- **ORDO 软件**（编辑器 / 运行器及其源码、安装包）：**GNU General Public License v3.0（GPL-3.0）**，全文见 [LICENSE](LICENSE)。你可以自由使用、修改、分发本软件（包括商用），但分发修改版或衍生作品时必须同样以 GPL-3.0 开源并保留版权声明。
- **ORDO 文件格式规范**（`.ordo` 格式定义与示例，见 [docs/ORDO-格式规范.md](docs/ORDO-格式规范.md)）：**Apache License 2.0（Apache-2.0）**，全文见 [LICENSE-APACHE](LICENSE-APACHE)。任何人都可以自由实现 `.ordo` 的读取器、写入器、转换器或生成器（包括闭源商用），只需遵守 Apache-2.0 的署名与声明保留条款。
