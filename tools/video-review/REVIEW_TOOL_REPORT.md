# 本地视频审片台 · 调研与验收报告

## 启动与使用

```bash
node "/Users/lorin/Documents/自媒体/ai-video-kit/tools/video-review/server.mjs" \
  --video "/Users/lorin/Documents/自媒体/05-双AI自动剪辑/第五期-双AI全自动精剪流水线-60fps精剪版.mp4" \
  --port 3080
```

浏览器打开 `http://127.0.0.1:3080`。也可省略 `--video`，从页面选择或拖入视频。服务使用 Node.js 原生模块和 HTML、CSS、JS、Canvas，无需安装 npm 包或构建。系统有 `ffprobe` 时自动读取分辨率与有理数帧率，缺少探测工具时可在页面设置帧率基准。帧率框接受 `60`、`29.97` 或 `30000/1001`。

暂停后选矩形、箭头或标点，在画面上标注，填写意见并按「添加到时间轴」。点击时间轴打点或批注卡片可返回对应位置。「保存标注与截图」写入 `review_notes/<视频名>-<标识>/review_notes.json` 和各条高清 PNG。「复制 AI 修改指令」先保存，再复制包含视频路径、帧率和分辨率、时间码、帧号、像素和百分比坐标、修改意见与截图绝对路径的 Markdown。

`--video` 默认导出到影片同级。页面选取的视频默认导出到启动时的工作目录，也可统一加 `--output "/导出父目录"`。浏览器选取文件时只提供文件名，导出的 Prompt 使用服务运行期间可访问的本地临时副本路径。原片固定路径可通过 `--video` 传入。刷新页面会恢复已保存的批注。若重启服务，页面选取的视频可重新打开以恢复其批注。

| 快捷键 | 操作 |
| --- | --- |
| `Space` | 播放／暂停 |
| `←` / `→` | 后退／前进一帧 |
| `Shift` + `←` / `→` | 后退／前进十帧 |
| `J` / `K` / `L` | 降一档／恢复 1×／升一档，档位为 0.5×、1×、1.5×、2× |
| `M` | 暂停并聚焦新批注 |
| `⌘` 或 `Ctrl` + `Enter` | 添加当前批注 |

帧号从 0 开始，时间码使用 `HH:MM:SS:FF` 非丢帧计数。逐帧定位按恒定帧率的帧格采样。可变帧率片源按所选参考帧率采样，实际画面由浏览器解码能力决定。推荐用 H.264 + AAC 的 MP4 审片。

## 上游调研

上游已浅克隆到 `/Users/lorin/Documents/自媒体/工具/video-review-vscode`，核对了提交 `dad9b4b` 的 README、MIT License、扩展入口、Webview、音频探测、会话与截图保存，以及 Codex 适配器。本工具的实现和界面均为独立编写。 [上游固定版本](https://github.com/guangjun5952/video-review-vscode/tree/dad9b4b32758019ecc2b68df2104589fbddde7c7) · [MIT License](https://github.com/guangjun5952/video-review-vscode/blob/dad9b4b32758019ecc2b68df2104589fbddde7c7/LICENSE)

| 项目 | 上游 Video Review for AI | 本地审片台 |
| --- | --- | --- |
| 宿主与架构 | TypeScript 扩展注册 VS Code 自定义只读编辑器，用 Webview 和消息桥处理播放器、评论和文件写入。macOS 另有 Codex 插件，复用 Webview 界面，经 Node 回环服务提供视频与会话。 | 浏览器访问 Node 回环服务。服务提供 HTTP Range、探测与本地保存，浏览器完成绘制和 PNG 合成。 |
| 交互 | 全局、时间点和区间批注，支持处理状态、二稿热重载、画笔和多色标注。VS Code 遇到 AAC 等兼容问题时可通过 FFmpeg 提取同步 WAV。 | 聚焦单帧返修，支持 1／10 帧跳转、四档播放速度、矩形／箭头／标点、深浅主题和批注打点。声音由浏览器解码。 |
| 60fps | 支持 60fps 参考档位。界面将探测值归到 24／25／30／50／60 档，步进以 `currentTime ± 1/fps` 实现，展示小数秒和参考帧号。 | 保留 ffprobe 的有理数帧率，恒定帧率视频定位到目标帧中部，播放时用浏览器的已呈现帧时间更新帧号。 |
| AI 导出 | 已支持高清标注 PNG，Markdown 写入图片绝对路径及百分比位置。VS Code 会话和缓存由扩展管理，Codex 插件独立存放会话。 | 在视频同级或指定位置留下可直接读取的 JSON 与 PNG。Markdown 同时给出像素坐标和归一化百分比。 |

帧率归档与跳帧见上游 Webview 脚本，PNG 落盘和音频兼容分别见扩展提供器与音频提取模块。 [Webview](https://github.com/guangjun5952/video-review-vscode/blob/dad9b4b32758019ecc2b68df2104589fbddde7c7/media/review.js) · [扩展提供器](https://github.com/guangjun5952/video-review-vscode/blob/dad9b4b32758019ecc2b68df2104589fbddde7c7/src/videoReviewProvider.ts) · [音频提取](https://github.com/guangjun5952/video-review-vscode/blob/dad9b4b32758019ecc2b68df2104589fbddde7c7/src/audioExtractor.ts) · [Codex 适配器](https://github.com/guangjun5952/video-review-vscode/blob/dad9b4b32758019ecc2b68df2104589fbddde7c7/codex/review.mjs)

本机 `code`、`cursor` 未加入 PATH，两者的 App 内置 CLI 均可调用。PATH 上的 `agy` 是 Antigravity 的代理 CLI，其帮助页不提供 VSIX 安装命令。使用 VS Code、Cursor 和 Antigravity IDE 各自的内置 CLI，在隔离的用户数据和扩展目录安装了发布版 VSIX，三个编辑器均列出 `guangjun.video-review-ai@1.3.2`。安装包通过发布摘要和 ZIP 校验。验证范围为安装与版本枚举，编辑器内的扩展运行未实测。 [发布版 v1.3.2](https://github.com/guangjun5952/video-review-vscode/releases/tag/v1.3.2)

## 端到端验收

macOS · Node.js 25.8.2 · ffprobe 9.0.1 · Headless Chrome 159。使用真实第五期成片，经 Chrome DevTools Protocol 驱动页面。

| 验收项 | 实测结果 |
| --- | --- |
| 探测与流式加载 | ffprobe 读取 1920×1080、`60/1`、14,236 帧。Chrome 收到 `206` 并解码。显式区间、后缀区间和开放结尾区间返回正确的 `Content-Range` 与字节数；越界返回 `416`。 |
| 播放与定位 | 浏览器实际呈现帧的时间戳与单帧前进目标 #1861、十帧后退目标 #1851 匹配。验证播放／暂停和 J/K/L、切换 30fps 基准、批注打点跳回 #1860。 |
| 画面标注与保存 | 在 `00:00:31:00`（#1860）框选标签，在 `00:01:31:00`（#5460）绘制箭头。验证标点可撤销，保存后得到 2 条 JSON 批注与 2 张 1920×1080 PNG。矩形像素坐标为 `x:132, y:781, w:521, h:65`，与归一化坐标相符。 |
| AI 指令与恢复 | 从系统剪贴板回读验证 Markdown 含原片绝对路径、规格、两个时间码及帧号、像素坐标、意见和两张截图路径。刷新后恢复两条批注，深浅模式可切换。 |
| 页面切换视频 | 通过文件选择载入一段独立的 320×180、30fps 测试视频，核对自动探测并逐帧跨过 `00:00:01:00`。刷新保留当前选择，再通过拖放载入第五期成片并恢复 60fps 基准。 |

[界面截图](demo_screenshot.png) 为 Chrome 直接截取的 1920×1080 审片台，显示第五期 31 秒处的红框与两条批注。测试导出写入独立临时目录，第五期原片目录未写入测试批注。
