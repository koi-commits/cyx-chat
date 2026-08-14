# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 架构

```
cc-connect → :3002 (filter.js) → :3001 (LLOneBot) → QQ
```

filter.js 是 WebSocket 代理，单文件（~1014 行），仅依赖 `ws`。两端都维护独立的重连逻辑——上游（LLOneBot）断线不影响下游（cc-connect），反之亦然。

## 命令

```bash
# 启动（开发模式）
node filter.js

# 安装依赖
npm install
```

## 出站处理（cc-connect → QQ）

消息从 cc-connect 到达后依次经过 `processOutbound`：

| 层 | 函数/逻辑 | 作用 |
|---|----------|------|
| 1. user_id 守卫 | `user_id === 0` → 直接丢弃 | 防止 cyx 回复系统消息（送达确认）导致 LLOneBot 报错 |
| 2. 过滤 | `BAD_PREFIXES` + `BAD_CONTENT` | 丢弃 💭🔧🧾⚠️📬⏰ 开头或含日志/PowerShell/路径的消息 |
| 3. 清洗 | `BRACKET_RE` + `FOOTER_RE` | 删除全角括号（动作描写）和 `**hash·out N·in M...**` 状态栏 |
| 4. Unicode 安全网 | `convertUnicodeEmoji()` | Unicode emoji → `[CQ:face,id=N]`（38 条映射），容忍模型忽略 CQ 码规则 |
| 5. 贴纸别名 | `STICKER_ALIAS_RE` | `[贴纸:猫恋-晚安]` → 从 `STICKER_ALIAS_MAP` 查 file:/// 路径，从文本中移除标记 |
| 6. 贴纸 NL 匹配 | `matchStickerNL()` | 自然语言匹配——贴纸名完整/子串 + 核心情绪词映射，分数优先+平局随机，不命中才触发 |
| 7. CQ 编码 | `cqToArray()` | 含 `[CQ:face,id=N]` 的消息从 string 转为 OneBot array 格式 |
| 8. 贴纸注入 | 直接 push image segment | 贴纸图片 segment 绕过 CQ_RE 直接注入 `message` 数组（CQ_RE 的括号解析会截断文件路径） |

### 贴纸匹配（matchStickerNL v2）

三层匹配，分数优先，平局随机：

| 层 | 机制 | 分数 | 例子 |
|---|------|------|------|
| 1. 完整名称 | 贴纸名完整出现在文本中 | name长度+10 | "委屈"→猫恋-委屈 |
| 2. 名称子串 | 贴纸名的 ≥2 字子串出现 | 子串长度 | "失落"⊆"奶鼠失落" |
| 3. 核心情绪 | `CORE_EMOTION` 手工映射表 | 词长度 | "爱"→奶鼠表白、"生气"→气气 |

黑名单 `SUBSTR_BLACKLIST` 过滤高误匹配子串（如"好了"来自"啊我好了"）。

### 贴纸文件路径

`STICKER_ALIAS_MAP` 映射 `包名-贴纸名` → `file:///绝对路径`。磁盘实际文件格式：**`(包名) 贴纸名.png`**（圆括号、.png），不是库里记载的 `[包名] 贴纸名.gif`。

## 入站处理（QQ → cc-connect）

### sanitizeInbound — 段落到文本

将非文本 segment 转为文字描述，防止 Claude Code 收到无法渲染的原始 segment 卡死：

| segment type | 转换结果 |
|-------------|---------|
| `image` | `[照片]` + 创建识别任务 → 坐标结构文本（区域分割+坐标边界+物体识别+属性标注，详见下文"照片坐标识别"） |
| `market_face` / `mface` | 查 `STICKER_INDEX` → `[贴纸画面] 包名-名：描述`（有缓存）或 `[贴纸:包名-名]`（有库无水）或 `[贴纸:summary]`（未入库） |
| `face` | 查 `FACE_MAP` → `[表情:名称]`，未知 face 原样保留 |

⚠️ LLOneBot 入站贴纸 segment type 可能是 **`mface`**（不是 `market_face`），两个 type 都要处理。

### 同步媒体识别 + FIFO 队列

每条入站消息按 sender `user_id` 进入独立的 FIFO Promise 链（`senderChains` Map），确保同一发送者的消息严格按序处理。

识别流程：
1. `resolveMediaSync()` 同步识别所有媒体任务（15s 总超时，`withTimeout` 包装）
2. 成功 → 用识别结果替换占位 segment
3. 超时/失败 → `startAsyncFallback()` 后台继续 + 完成时通过 `injectAsyncMessage()` 补发系统消息

识别依赖：
- **Qwen-VL**（DashScope）：照片 → 坐标结构文本（区域分割+物体识别+属性标注+OCR）；不做情绪/评价/推断，只报告客观视觉事实
- **贴纸**：Qwen-VL 识别画面 → 自然语言描述缓存（贴纸画面简单，坐标格式无收益）
- **本地贴纸文件**：贴纸画面描述（首次识别后缓存到 `sticker-library.json` 的 `description` 字段）

### 照片坐标识别

照片（`image` segment）识别从自然语言改为**坐标结构文本**。设计原则：**Qwen-VL 只报告"看见什么、在哪、什么属性"，不做任何推断**。

输出结构（`describeImage` prompt 定义）：
```
场景: [自拍/他拍/食物/风景/截屏/文字·文档/其他]

## 人物N (x:x1-x2, y:y1-y2)
  脸(x:x1-x2, y:y1-y2): 眉形·眼形·鼻形·嘴形
  头发: 色·长度·样式
  衣着: 色·款式·可见细节
  手势(x:x1-x2, y:y1-y2): 动作描述
  肤色: 色调·明暗

## 区域N (x:x1-x2, y:y1-y2)
  物体: 名称
  颜色: 主色·辅色
  纹理: 平滑/粗糙/斑点/条纹/文字
  光照: 亮度·光源方向
  文字: "内容"(x:x1-x2, y:y1-y2)

## 总览
  占比: 主体≈% · 背景≈% · 前景≈%
  色调: 暖/冷/中性 · 对比: 高/中/低
```

坐标归一化 0.0-1.0，精度 0.01。区域按视觉连续体划分（非固定网格）。输出长度自适应（300-800 字）。

参数：`max_tokens: 1200`，HTTP 超时 30s，`withTimeout` 20s。

## 贴纸库

`stickers/sticker-library.json` — 48 个 cyx 收藏贴纸。字段：

| 字段 | 用途 |
|------|------|
| `packId` / `id` | 入站识别 key（`packId:id`） |
| `packName` / `name` | 出站别名 key（`packName-name`）+ NL 匹配 |
| `from` | 来源标记（issue 07）：`lzt` = lzt 发的贴纸（collector 入库，`packName` 恒为 `lzt`），缺省/其他 = cyx favorites |
| `description` | Qwen-VL 缓存画面描述 |
| `path` | 磁盘相对路径，两义（issue 07）：favorites 是旧格式 `[包] 名.gif`（已 broken，`resolveStickerFile` 忽略它按 `(包) 名.png` 重算）；lzt 是真实文件 `stickers/from-lzt/<hash>.<ext>` |
| `keywords` | 文档用，NL 匹配不再依赖 |

## 双端独立重连 + 消息缓存

- **上游**（LLOneBot）：指数退避重连（1/2/4/8/16/30s），断线时 `outboundQueue` 缓存出站消息，重连后回放
- **下游**（cc-connect）：不自动重连（由 start.bat 或 watch.js 拉起），断线时 `inboundQueue` 缓存入站消息 + `recentInbound` 保留最近 5 条已转发消息
- cc-connect 重连后延迟 15 秒回放（等登录 + Claude Code 启动 + 画像卡加载），自动去重
- 系统时间注入（`⏰ 现在时间：...`）每 30 分钟通过 `sendTimeUpdate()` 发送，`user_id: 0`

## 调试镜像（:3004）

shelter-gateway 被动监听 cyx 发出的真实回复。`processOutbound` 处理完毕后广播到所有连接的 mirror 客户端。

## PID 文件

启动时写入 `proxy/filter.pid`，start.bat 通过它精准杀旧 filter.js 进程（不伤及其他 node 进程）。
