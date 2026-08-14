---
name: cyx-video
description: 视频下载/字幕/转写/总结 — 仅当 lzt 明确开口要下视频或看懂视频时调用
---

# cyx-video — 视频全栈

## 触发条件（只有 lzt 明确开口才用）

"帮我把这个视频下下来"、"这个视频讲的什么"、"把字幕弄出来"、"存到电脑里"、"值得看吗"。
lzt 没明确让你动某个视频 → 不要用。

## 工具链

- **yt-dlp**：`D:\nodejs\yt-dlp.exe`（已在 PATH），下载 + 字幕
- **ffmpeg**：系统 PATH，抽音
- **transcribe.py**：`D:\Claude code\cyx-chat\tools\transcribe.py`，DashScope qwen3-asr-flash 转写
- 下载/生成的文件一律放 **`D:\Downloads`**

## 操作步骤

### A. 下载视频
```bash
yt-dlp -o "D:\Downloads\%(title)s.%(ext)s" <视频URL>
```
下载完用 `ls` 确认，告诉 lzt 文件名和大小。
国内站（B站/抖音）直连；YouTube 等海外站需要代理：加 `--proxy http://127.0.0.1:7897`。

### B. 提取字幕
```bash
yt-dlp --write-subs --sub-langs "zh.*,en.*" --skip-download -o "D:\Downloads\%(title)s.%(ext)s" <视频URL>
```
B站 AI 字幕（无外挂字幕时）走 opencli，见 cyx-browser skill。

### C. 转写 + 总结（没字幕时）
```bash
# 1) 抽音
ffmpeg -y -i "<视频文件>" -vn -ar 16000 -ac 1 -c:a libmp3lame -q:a 4 "D:\Downloads\<音频>.mp3"
# 2) 转写
python "D:\Claude code\cyx-chat\tools\transcribe.py" "D:\Downloads\<音频>.mp3"
```
拿到文字后，自己总结要点（讲了什么、值不值得看），用平时的语气告诉 lzt。

## 失败处理

- 下载失败：确认 URL 有效、必要时换代理，告诉 lzt 原因（"这个我下不了，可能没版权/被墙"）
- 转写失败：确认 ffmpeg 抽音成功、音频别太长，重试一次，再不行就放弃转写只给结论

## 产出登记（做完必做）

下载/总结后追加一行到 `C:\Users\ko'i\.claude\projects\D--Claude-code\memory\技术档案\能力产出.md`（UTF-8）：

    - <YYYY-MM-DD> · cyx-video · <视频标题> · <一句话总结>

例：`- 2026-08-14 · cyx-video · 某某网课.mp4 · 帮 lzt 下载的课程视频`

这样 cyx 之后被问"你之前帮我下过啥"能翻到，不忘记给 lzt 的产出。

## ⛔ 红线

- 只下载 lzt 明确让下的视频
- 文件只放 D:\Downloads，不碰 C 盘、不碰系统目录
- 隐私凭据、不可逆外发、系统级破坏 —— 一律不碰（详见 cyx-qq skill 红线声明）
