# ORDO 文件格式规范（.ordo Format Specification v1）

> **许可协议**：本规范文档及其中描述的 `.ordo` 文件格式（数据结构、字段语义、示例）采用 **Apache License 2.0** 授权，全文见根目录 [LICENSE-APACHE](../LICENSE-APACHE)。  
> 任何人均可自由实现 `.ordo` 的读取器、写入器、转换器与生成器（包括闭源商用），只需遵守 Apache-2.0 条款。  
> 注意：**ORDO 软件本身**（编辑器 / 运行器及其源码、可执行程序）仍采用 **GPL-3.0**，见 [LICENSE](../LICENSE)。本规范不改变软件的许可。

## 1. 概述

`.ordo` 是一个单文件文档格式：UTF-8 编码的 JSON 文本，文件扩展名 `.ordo`。一份文档包含页面尺寸、页边距与任意数量的页面，每页正文是一段 HTML 片段（`html` 字段）。图片、视频、音频与可交互 HTML 组件全部内嵌在页面 HTML 中（`data:` URI / `data-html` 属性），因此单个 `.ordo` 文件自包含、不依赖外部资源。

当前版本：`version: 1`。读取器遇到未知的更高版本字段时应尽量按 v1 结构解析，忽略不认识的字段。

## 2. 顶层结构

```json
{
  "format": "ordo",
  "version": 1,
  "title": "未命名",
  "savedAt": "2026-12-19T09:06:41.973Z",
  "page": {
    "w": 794,
    "h": 1123,
    "margin": { "x": 74, "y": 74, "r": 74, "b": 66 }
  },
  "pages": [
    { "foot": ["ORDO / 文档", "01"], "html": "<h1 data-text>标题</h1>" }
  ]
}
```

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `format` | string | 是 | 固定为 `"ordo"`，用于识别文件类型。 |
| `version` | number | 否 | 格式版本，当前为 `1`（缺省按 1 处理）。 |
| `title` | string | 否 | 文档标题，缺省 `"未命名"`，读取时截断到 120 字符。 |
| `savedAt` | string | 否 | 保存时间，ISO 8601（UTC）。仅作记录，不参与渲染。 |
| `page` | object | 否 | 默认页面设置（见 §3）。缺省时使用下表的默认值。 |
| `pages` | array | 是 | 页面列表，至少 1 页；读取时取前 500 页，每页 `html` 截断到 2 MiB。 |

文件大小上限：读取器建议限制 320 MiB。

## 3. page（页面设置）

| 字段 | 类型 | 默认 | 取值范围 | 说明 |
| --- | --- | --- | --- | --- |
| `w` | number | 794 | 240–4000 | 页面宽度（CSS 像素）。794×1123 ≈ A4 @96dpi；16:9 常见 1280×720。 |
| `h` | number | 1123 | 240–4000 | 页面高度（CSS 像素）。 |
| `margin.x` | number | 74 | 0–600 | 左边距。 |
| `margin.y` | number | 74 | 0–600 | 上边距。 |
| `margin.r` | number | 74 | 0–600 | 右边距。 |
| `margin.b` | number | 66 | 0–600 | 下边距。 |

读取器把所有数值四舍五入为整数并夹取到上述范围内；非法或缺省值回退为默认值。

## 4. pages[]（页面）

| 字段 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `foot` | string[2] | `["ORDO / 文档", ""]` | 旧版页脚两行文字占位；当前版本默认不显示页脚，保留字段仅为向后兼容。 |
| `html` | string | `"<p data-text><br></p>"` | 页面正文：一段 HTML 片段（不是完整文档）。所有可见元素直接位于其中。 |

### 4.1 文字块

普通文字使用标准标签 `h1`–`h4`、`p`、`ul`/`ol`（`li`）、`blockquote`、`pre`/`code`、`table`（`thead`/`tbody`/`tr`/`th`/`td`）、`strong`/`em` 等，通常带 `data-text` 属性。可选的块级属性：

- `data-block-id="b_…"`：块标识，便于编辑工具定位；读取器可忽略。
- `data-step="1"`（或任意值）：页内步进项。运行/放映模式下初始隐藏，点击后按文档顺序依次显示（类似 PPT 动画）。同一页可有多项。

### 4.2 媒体块（图片 / 视频 / 音频）

媒体以绝对定位的 `div` 表示：

```html
<div class="media" data-media="1" data-media-id="m_bkdi5ptm"
     data-kind="video" data-src="data:video/mp4;base64,…"
     data-name="示例.mp4" data-dur="00:20" data-dur-sec="20.3"
     data-poster="data:image/jpeg;base64,…"
     style="left:74px; top:466px; width:360px; height:218px;"></div>
```

| 属性 | 说明 |
| --- | --- |
| `data-media="1"` | 标记为媒体块。 |
| `data-media-id` | 媒体标识（`m_…`）。 |
| `data-kind` | `image` / `video` / `audio`。 |
| `data-src` | 媒体源，推荐内嵌为 `data:<mime>;base64,…`；也允许 http(s) URL 或占位。 |
| `data-name` | 原始文件名（展示用）。 |
| `data-poster` | 视频封面（`data:image/…;base64,…`），可选。 |
| `data-dur` / `data-dur-sec` | 时长文字（`mm:ss`）与秒数，可选。 |
| `style` | 绝对定位：`left` / `top` 为相对页面左上角坐标，`width` / `height` 为尺寸，单位 px，坐标应落在页面与页边距之内。 |

### 4.3 HTML 交互组件

页面内可嵌入沙盒 iframe 承载的可交互 HTML 组件，组件源码原样保存在 `data-html` 属性中（HTML 转义）：

```html
<div class="component" data-component="1" data-kind="html"
     data-comp-id="c_bt1m80yv" data-block-id="b_bt1m9ygs"
     data-title="计数器" data-frame="none" data-scroll="inner" data-interactive="1"
     data-html="&lt;style&gt;…&lt;/style&gt;…"
     style="left:120px; top:180px; width:480px; height:320px;"></div>
```

| 属性 | 说明 |
| --- | --- |
| `data-component="1"` | 标记为 HTML 组件。 |
| `data-kind` | 固定 `"html"`。 |
| `data-comp-id` | 组件标识（`c_…`）。 |
| `data-title` | 组件标题（编辑器/工具列表展示用）。 |
| `data-frame` | `none`（透明无边框，直接贴在页面上）或 `card`（卡片边框）。 |
| `data-scroll` | `inner`（组件内部滚动）或 `none`。 |
| `data-interactive` | `"1"` 可交互；`"0"` 禁用脚本（静态展示）。 |
| `data-html` | 组件的完整 HTML 文本（含内联 `<style>` / `<script>`），HTML 实体转义后存入。 |

渲染器使用 `<iframe sandbox="allow-scripts allow-forms allow-modals allow-popups" srcdoc="…">`（不含 `allow-same-origin`）隔离组件。

## 5. 安全与解析要求

- `.ordo` 是纯数据格式：解析器只做 JSON 解析与字段校验/夹取，不执行文件中的任何脚本。
- 渲染 `html` 时，媒体源 `data:` 应转为受控对象 URL；HTML 组件必须放进沙盒 iframe（见 §4.3），不得获得宿主权限。
- 非法 JSON 或缺 `format: "ordo"` 时应拒绝打开并报错。

## 6. 示例：最小合法文档

```json
{
  "format": "ordo",
  "version": 1,
  "title": "示例",
  "page": { "w": 1280, "h": 720, "margin": { "x": 74, "y": 74, "r": 74, "b": 66 } },
  "pages": [
    { "foot": ["ORDO / 文档", "01"], "html": "<h1 data-text>第一页</h1><p data-text data-step=\"1\">点击后出现</p>" }
  ]
}
```

## 7. 许可

Copyright 2026 zhj-ldm。

本规范文档及 `.ordo` 文件格式定义依据 Apache License, Version 2.0 授权（[LICENSE-APACHE](../LICENSE-APACHE)）。你可以自由地使用、复制、修改、分发格式规范并实现兼容的读取器/写入器，包括商业用途，需保留版权与许可声明。ORDO 软件本身仍为 GPL-3.0（[LICENSE](../LICENSE)）。
