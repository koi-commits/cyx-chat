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
| 1. user_id 守卫 | `user_id === 0` → 直接丢弃；**例外**：`pendingInject` 活跃时改写 `user_id → 主人QQ(2677900455)` 继续送达。**⚠️ cyx 对注入的回复常拆成两条出站**：第一条 💭 开头的分析段（思考泄露）→ 不 resolve、不改写、直接 ack 丢弃（保持 pendingInject 等待关怀段）；第二条关怀段 → 提取文本（`cleanCareText` 剥英文分析前缀 + 状态栏）→ 改写送达 | 防止 cyx 回复系统消息（送达确认）导致 LLOneBot 报错；physio 主动关怀回复例外（切片 10）；2026-08-08 修复"分析段被当回复 resolve"bug **2026-09-19 深夜补**：关怀段若经 `cleanCareText` 后**为空**（整条都是英文分析段、没有中文关怀文本）→ 不投递、resolve `analysis_only`（原先会发一条空/纯英文消息给 lzt）；`cleanCareText` 的单行早退同时收紧为「**单行 + 全 ASCII + 含字母** → 返回空串」（堵"纯英文单行"窄洞，**不动中文单行**） |
| 2. 过滤 | `DROP_PREFIXES` + `BAD_CONTENT` | 丢弃 💭🔧🧾⚠️---📬⏰ 开头或含日志/PowerShell/路径的消息；**💭 思考链丢弃**（issue 03 回滚，2026-08-15） **2026-09-19 深夜新增两道机器文本闸门**（成因/实证见 `docs/cyx-chat-pitfalls.md` 末条）：① **NO_REPLY 哨兵**（`stripNoReplyFromMessage`）—— **剥标记、不整条丢**（依据 cc-connect 契约：标记本应由它剥掉再投递、**标记前若写了推理则剥完仍投递**，直接丢会吃掉正文），只认**单独一行**的标记（行首/串首），**句中出现的 `NO_REPLY` 是正文**；剥完为空才丢。② **机器文本**（`isMachineOutbound`）—— 报错体正则表（`/^API Error:/i`、`Insufficient Balance`、`no subscription quota`、`Connection refused`、`ECONNREFUSED`）**或** 英文旁白判据（**无 CJK + 含字母 + ≥2 英文词 + 不含 CQ/贴纸标记**）；依据是实测——944 条历史出站里无 CJK 的 52 条**逐条都是机器文本**，误伤率 0；`233`/`ok`/`www`/纯 CQ 码因过不了两词下限而被放过。**两道都回 `message_id:0` 丢弃 ⇒ 既不进 lzt、也不进 LLBot 日志**（否则 watch 会把它当 cyx 出站写进 `cyx-conversation-log.md`，污染 distill 原料）。⚠️ **判据必须喂 `messageTextOf()` 抽出的正文，绝不能喂 JSON 序列化后的 `message`** —— 纯图片消息的序列化形态是一串英文词，会被误杀（有测试钉住）。⚠️ **闸门顺序**：哨兵闸门在前（`NO_REPLY` 会被词正则切成 `NO`+`REPLY` 两词，第二道**也**能抓，先走第一道日志语义更准） |
| 3. 清洗 | sanitize.js（`sanitizeOutboundMessage(text, {preserveBrackets})`） | 状态栏、工具调用 JSON **一律剥**；全角括号（动作描写）**默认剥、亲密模式保留**（`isIntimateMode()` → `preserveBrackets=true`，2026-08-15——cyx 出站「（）」动作被全剥导致 lzt 只能收到她"说话"、亲密场景单向描述动作，修复为关键词检测进亲密模式放行括号，冷却 `FILTER_INTIMATE_COOLDOWN_MS` 默认 5min）。`FOOTER_RE` 匹配 `\n*model · out N · in M cw C cr R · ctx P%`（新 statusline 格式，结尾 %，**两行含 cwd 路径**）及旧 `**hash·out N·in M**`——2026-08-08 由旧 `\n\n\*[^*]+\*$` 放宽为 `[\s\S]*` 剥到串尾；`TOOL_JSON_RE` 剥 `{"command":...}` 工具调用 JSON（issue 03 硬规则）。**array 出站**：逐 text 段剥 + 空段移除；净化逻辑抽到 sanitize.js 可独立测试；字符串处理异常向上抛，由 processOutbound 外层 fail-closed 丢弃（P0 #3，宁可丢也不裸奔）；非字符串原样透传 |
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
| `video` | `[视频]` + 创建识别任务 → ffmpeg 抽 6 帧 3x2 拼图 → Qwen-VL 描述（详见下文"视频识别"） |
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

### 视频识别

`video` segment → `[视频]` 占位 + `{type:'video', file, url}` 任务。`recognizeVideo()` 流程（30s 总超时，返回形状与照片一致，超时/失败走 `startAsyncFallback` 异步兜底补发）：

1. **取文件** `fetchVideoFile()`：`data.file` 本地绝对路径 → OneBot `/get_file` API 拿本地路径/URL → `data.url` 下载临时文件 → LLBot 数据目录相对路径兜底
2. **抽帧** `extractVideoMontage()`：ffmpeg 探测时长 → `fps=1/interval`（interval=max(1, 时长ms/6000)，最多 ~6 帧）→ `scale=480:-2` + `tile=3x2` 单命令出拼图（`-update 1` 单帧输出），临时目录用完即删
3. **描述**：拼图 base64 → 复用 `describeImage()`（qwen-vl-plus，视频专用 prompt，200-400 字中文）→ `[视频 HH:MM]\n<描述>`

依赖 ffmpeg（PATH 或 `CONFIG.ffmpegPath` 覆盖）。ffmpeg 8.1.2 位于 WinGet 包目录，`-update 1` 消除 image2 序列警告。2026-08-11 本地实测：12s 测试视频 → 1440×540 拼图 → qwen-vl-plus 正确识别"6 帧视频拼图"并描述帧间动态变化。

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

## 主动注入传输（:3003，切片 10）

cyx-physio 服务侧主动关怀的出站通道——core 触发引擎 → 驱动 cyx 实时回应 → 改写送达主人。核心逻辑：

- **对话活跃追踪**：`lastActivityAt` 在真实入站（`ll.on('message')`）与真实出站（`cc.on('message')` 转发点）各更新一次；`isConversationActive() = now - lastActivityAt < 15min`（`FILTER_ACTIVE_WINDOW_MS` 可覆盖，测试用）。**聊天中不插播**——对话活跃时主动消息不单独插播一条，靠 cyx 的 physio-now 快照自然融于回复。
  - ✅ **已修复（切片 12 Bug A，2026-08-09）**：`noteActivity()` 只在真实消息出站（`send_private_msg`/`send_group_msg`）时触发——`cc.on('message')` 处加 `safeParseAction` 门控，非 send 帧（`get_login_info` 探测/心跳/系统帧回应等）**仍原样转发**给 LLBot（query/set API 不能丢）但不再刷新 `lastActivityAt`。修复前：cc-connect 重启后推 `[✔…]`/`⏰` 系统帧 → claude 自动回应 → 非 send 帧经 `processOutbound` line 964 fall-through 返回非 null → `noteActivity()` → 15 分钟假活跃 → 期间 realtime 注入全被 `conversation_active` 抑制且无库兜底。验证：cc-connect 重启 + `get_login_info` 探测 + 会话恢复全窗口内 `/inject/health` 36/36 采样 `active:false`（修复前同场景立刻翻 `active:true`）。
- **pendingInject 调和**：注入后置 `pendingInject = {active, targetUser, resolve, timer}`；cyx 回复到达（user_id:0 出站）→ **跳过 💭 开头的分析段**（不 resolve，保持等待，分析段直接 ack 丢弃）→ 关怀段到达 → `cleanCareText`（剥英文分析前缀 + 状态栏行）→ 改写目标为主人 QQ + resolve，继续走正常出站管道（贴纸/CQ 转换不变）；超时（`FILTER_INJECT_REPLY_TIMEOUT_MS`，默认 20s）→ 清 pending → 迟到回复落到原 user_id:0 drop（无双送）。

### :3003 HTTP 端点

| 端点 | body | 响应 |
|------|------|------|
| `POST /inject` | `{scene, escalation, context, prompt, targetUser=2677900455, safety}` | `{status}`：`delivered{via:'realtime',text}`（cyx 回复已送达）/ `suppressed{reason:'busy'|'conversation_active'}` / `failed{reason:'no_cyx'|'timeout'|'no_prompt'}` |
| `POST /send` | `{text, safety}` | `{status:'delivered'}` 或 `{status:'suppressed',reason:'conversation_active'}`（兜底文案直达，safety 恒发） |
| `POST /replay` | `{text, userId}` | **卡死恢复回投**（watch.js checkStuckSession 用）— 把未回复的 lzt 消息作为真实入站重投给 cyx；cc-connect 未连时缓存 pendingReplay，重连后 15s 补投。**⚠️ userId 传数字串 `'2677900455'` 即可（内部 `Number()` 转换），构造的入站消息 user_id/self_id/message_id 全是 number**——字符串 user_id 会被 cc-connect 当系统消息路由进 default 会话，回复归 user_id:0 被丢（2026-08-10 根因） |
| `GET /inject/health` | — | `{ccAlive, llAlive, active}`（core 每 30s 轮询翻转健康门卫）+ 切片 12 诊断字段 `{lastActivityAt, lastActivityAgeMs, activeWindowMs}`（定位"聊天中不插播"误抑制） |

safety 消息恒注入恒发送（跳过对话活跃检查）——安全级永不抑制。

## PID 文件

启动时写入 `proxy/filter.pid`，start.bat 通过它精准杀旧 filter.js 进程（不伤及其他 node 进程）。
