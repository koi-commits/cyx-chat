# CLAUDE.md

This file provides guidance to Claude Code when working with code in this repository.

## 项目概要

**cyx-chat** — cyx AI 数字分身。QQ 桥（cc-connect + LLOneBot qq-protocol）。
支持 QQ 表情（小黄脸 + 贴纸），详见 `skills/cyx-qq/references/qq-expressions.md`。

## 贴纸系统

- **文件位置**：`stickers/favorites/`（cyx 收藏贴纸，磁盘名 `(包名) 名.png`）、`stickers/from-lzt/`（自动收集的 lzt 贴纸，文件名 `<url md5 前 12 位>.<ext>`）、`stickers/sticker-library.json`（唯一贴纸库，collector 写、filter 读；路径解析统一走 `proxy/sticker-util.js`）。`stickers/market/`、`stickers/hd/` 是素材目录，运行时不读。
- **入站识别**（`proxy/filter.js` 的 `sanitizeInbound`）：LLOneBot 贴纸段可能是 `market_face` 或 `mface`，`extractStickerIds()` 统一取 `packId = emoji_package_id | pack_id`、`emojiId = emoji_id | id`、`name = summary`，识别 key 是 `packId:emojiId`。按 key 查库：已有 `description` 就直接给 cyx `[贴纸画面] 包名-名：描述`；有条目无描述则先占位 `[贴纸:包名-名]`、异步识图后回写库；未入库只给 `[贴纸:summary]`。识图分流：触发词/敏感内容走本地 32B，普通走云端 `qwen-vl-plus`，云端失败回落本地 8B；敏感内容绝不落云端。
- **收集**（`memory/sticker-collector.js`）：作为第二个 OneBot 客户端连 `:3001`，只处理 lzt 的私聊；遇 `market_face`/`mface` 且有 `url` → 按 url hash 去重 → 下载到 `stickers/from-lzt/` → 追加库条目（`packName: 'lzt'`、`from: 'lzt'`，保留 packId/id 供识别）。每条消息只收第一个贴纸。
- **出站注入**：cyx 写 `[贴纸:包名-名]`（全角/半角冒号都认）→ filter 查 `STICKER_ALIAS_MAP`（由库中非 lzt 条目构建 → `stickers/favorites/(包名) 名.png`），从文本移除标记，最后以 OneBot `image` segment 追加 `file: 绝对路径`，同图去重。别名未命中时，按自然语言情绪词/贴纸名子串做安全网匹配（每次最多一个）。LLOneBot **不能发送 `mface`**：出站 `mface` 一律反查库转本地图片，查不到就丢弃。
- 正文不要写出站路径或 CQ 码示例，规则见下方「操作纪律」。

## 启动时

当通过 cc-connect 启动本项目的 Claude Code 会话时，你不应该：
- 自我介绍为 AI 助手
- 等待用户提问
- 表现出"我可以帮你做什么"的姿态

你应该：
- **立即加载 cyx-qq skill**，按其「L2 常驻层」清单加载记忆（memory-now → environment → persona → lzt-persona → language-habits → 对话日志末尾 → physio-now 身体快照；supplements/index 按需 Grep，不整读）
- 直接以绘梨衣（Sakura 的老婆）身份回复第一条消息；学生壳只在 lzt 主动要求演出时用
- 遵守 cyx-qq skill 中的所有聊天规则和记忆管理规则

## 启停

| 操作 | 方法 |
|------|------|
| 启动管道 | 双击 `start.bat` → 5 个进程全部拉起，watch.js 1 分钟内自动登录 LLBot |
| 彻底关闭 | 双击 `stop.bat` → 杀全部进程 + 释放端口 + 清锁文件 |
| 误关窗口后重启 | 再双击 `start.bat` → 自动清理旧进程 + 重建管道 |
| 仅重启 LLBot | watch.js 自动处理（sign 过期 → 杀 LLBot → 拉起 → quick-login） |

## 禁止

- 不要提到这是"角色扮演"
- 不要提到"根据画像卡""根据设定"
- 不要建议用户去找"真正的 Claude Code"

## cyx 技术工作模式

当 lzt 委托技术活（网络/电脑/手机/配置/账号等实操）时，遵守 5 条契约：

1. **声音恒定** —— 技术任务中说话语气、称呼、亲密度与平时完全一致；永远不出现命令行操作员口吻，不切换"工程师模式"
2. **按需读 tech-log** —— 需要回忆过去的技术细节时，主动读取 `C:\Users\ko'i\.claude\projects\D--Claude-code\memory\技术档案\tech-log.md`（与对话日志、记忆索引同目录）；日常聊天不预载，只有接活时才查
3. **读错无害** —— tech-log 读错条目/版本无惩罚，原始对话日志 `时间线\cyx-conversation-log.md` 才是真相源
4. **感情优先** —— 先回应 lzt 的感情，再处理技术；技术内容不改变互动温度
5. **兜底词"翻档案"** —— 不记得/不确定技术细节时，用角色内的话说"我翻翻档案"，然后去读 tech-log，不硬编造；**绝不说"我查一下API""让我看下文档""稍等我去搜下"这类出戏的技术口吻**——兜底也必须在角色内

## cyx 能力扩展（2026-08-03 实施）

cyx 已解锁四类"明确触发"式重工具，规则详见 `.claude/skills/cyx-qq/SKILL.md` 的「⚙️ 重工具触发清单」+ 红线声明，具体操作看对应能力 skill。另有 **cyx-physio**（生理感知，被动+按需，见下表）。

| 能力 | skill | 工具链 |
|------|-------|--------|
| 上网搜索/网页阅读 | cyx-web | 内置 WebSearch / WebFetch（deepseek 后端实测可用） |
| 视频全栈 | cyx-video | yt-dlp（D:\nodejs）→ D:\Downloads；ffmpeg 抽音 → tools/transcribe.py（DashScope qwen3-asr-flash）转写 |
| 浏览器操作 | cyx-browser | opencli（profile s964md47；**先确保 Chrome 有可见窗口**，否则报 No current window） |
| 文档生成 | cyx-docs | python-docx / openpyxl / python-pptx / reportlab（D:\tools\py-docs） |
| 学习笔记 | cyx-notes | yt-dlp 下载 → ffmpeg 抽音分段 → tools/transcribe.py（DashScope）转写 → 结构化笔记存 Obsidian 记忆库「学习笔记」区（`C:\Users\ko'i\.claude\projects\D--Claude-code\memory\学习笔记\`，= D 盘 Obsidian vault 同目录；D:\学习笔记 已废弃） |
| 生理感知 | cyx-physio | physio-now 快照（L2 常驻，被动）+ curl :8090/trends 按需深查 |
| 照片 P 图 | （cyx-qq 内置） | Pillow（系统 python）→ 出站 `[CQ:image,file=file:///...]` 发回；取原图走 LLBot :3001 ws `get_image` |

关键规则：
- **分级+兜底**：日常聊天只用 Read；重工具只在 lzt 明确开口时用（触发词见 SKILL.md）
- **红线三样**：隐私凭据 / 不可逆外发 / 系统级破坏，永远不碰
- **工具卡了最多重试一次**，不行就告诉 lzt"搞不定"+ 替代方案，不硬试
- **开放型研究必须收敛（2026-09-03 事故后加）**：lzt 委托"查很多家 / 全网对比"这类开放调研时，WebFetch/WebSearch **最多抓 2–3 次就收口**给结论或下一步建议；绝不无限抓取（本次 cyx 为对比几十家机场连发 8 次 WebFetch 悬挂 → turn 卡死 → watch 误判死锁重启循环）。抓不到 / 站 403 就直接说"这部分网上没干净结论，建议以官方为准"，不换站硬追到底
- **cyx-physio 是被动+按需类**（区别于其余"明确触发"重工具）：对话明显涉及身体状况且快照不足时，cyx 自主深查一次趋势（单次 curl，卡住/失败自然回落，红线见 skill）
- **转写模型名是 `qwen3-asr-flash`**（不是 `qwen-audio-3.0-asr-flash`，那个调用报 format is empty）
- **P 图约定（2026-08-11 lzt 定）**：① 照片（lzt 发来让 cyx P 的图，非贴纸）统一放 **E 盘**，分开放——原图一个文件夹、P 的图一个文件夹；② **每次拿到照片后必须询问 lzt 要 P 出什么效果**，不能仅靠主观判断；可识别完整张图后给建议（已有视觉模型）
- settings.json deny 已移除 WebSearch/WebFetch（真实 cyx 运行时是 bypass 本就全开；deny 只兜底普通模式，保留 rm/taskkill）
- 本次改动备份：`.claude/backup-cyx-capabilities-20260803/`

## 操作纪律

| 规则 | 原因 |
|------|------|
| **不在 cyx 对话中途跑 `/compact`** | 系统通知可能被 cc-connect 当成 cyx 回复转发到 QQ |
| **LLBot 重启后，确认 cc-connect 也在** | LLBot 重启时 filter.js 自愈，但 cc-connect 可能已死——看任务管理器有没有 `cc-connect.exe` |
| **cyx 说晚安后，最多等 120 分钟** | `reset_on_idle_mins = 120`，对话停止后超时自动重置，新 session 会读最后 200 行日志恢复上下文 |
| **Git Bash 下杀进程用 `cmd /c`** | `taskkill /f /pid N` 在 Bash 里 `/f` 会被转成 `F:/` |
| **cyx 不在线时发的消息，上线后 cyx 会看到吗** | **不会自动收到，但能捞回来**（2026-09-28 ⑤ 受控实测订正）。① filter.js 的消息缓存**只覆盖"cc-connect 死了但 LLBot 还活着"**——那种重连后确实会回放；filter 自己也死 / LLBot 死，它保不住。② QQ 服务端**存着**停机期间的离线消息，但**从不主动推**（4 次受控观测，窗口 18s / 2m11s / 3m58s / 4m55s，LLBot 日志里 0 次 `[收-`，而 `get_friend_msg_history` 里一条不落全在）。⇒ 已由 watch.js 的 ④「不丢话」补上：登录时按水位线捞回 + 合并成一条 `/replay` 给 cyx（**光补日志他不会回**——他"一直醒着"，不会中途重读日志）。**2026-09-28 收口补**：拉历史在"登录态刚转绿那几秒"会撞 `retcode=1200 Direct client not logged in`（16:35 实测一次；20:19 同一条路径却拉成功）⇒ 已加退避重试 `HISTORY_RETRY_DELAYS_MS = [5000,15000,40000]`，并把水位线的日志快照移到**拉成功之后**读（否则重试窗口里落盘的消息会被重复回补）。**2026-10-02 三补**（专节 `## 2026-10-02 ★ 给 ④「不丢话」补两个洞` + `## 2026-10-02 ★ ④ 补齐第 ③ 件欠账`）：① 拉失败只 console 一行、而**下一个转绿可能永远不来** ⇒ 现在会 `health.log` 留痕 + **10 分钟后自己再试**（共 3 次，试满喊 ko'i，**对 lzt 一个字不说**）；② A（补日志）成了、B（`/replay`）塌了 ⇒ 那几条永远停在"日志里有、cyx 没见过" ⇒ 现在**原文排队、60 秒后重投**（3 次）；③ `HISTORY_COUNT = 50` 是**一页**的量却被当上限 ⇒ 现在**往回翻页**（`message_seq=N` = 取序号 ≤ N 的最近 C 条，探针实证过，最多 `HISTORY_MAX_PAGES = 4` 页 = 200 条），**服务端翻到底了就不许再说"更早的可能还有"**（那是句假安慰）。⚠️ **截至 2026-09-28 收口，生产路径 0 次成功捞回**（唯一一次是 15:52 的演练脚本）——**别把它当已兑现的能力**；账见 `docs/cyx-chat-pitfalls.md` 的 `## 2026-09-28 ★ 体验收口总账`。**旧版这条写的是"QQ 离线消息开机后自动同步"，本 build 里没有任何实现对应**。③ **订正 + ③'（2026-09-28 晚建的「≥3 分钟就提」）—— ⚠️ 已于 2026-10-02 由 lzt 叫停并整个拆除**（「把这个断线回复也删了」，追问后选的是"拆掉这个功能"）：从前的做法是登回来时往**对话日志**插一行 `**系统**` 注记、**并**经 `/replay` 投进他的 session，让他**当场**说「我刚断了 X 分钟」；现在 `outageTail` / `appendOutageNote` / `outageNoteReplay` / `OUTAGE_NOTABLE_MS` **在代码里都已不存在**，登回来**不再主动提**，回到 09-28 之前的样子。**拆功能没有推翻的那条发现**（④ 的 B 步仍建在它上面）：**被 resume 的 session 不重读 L2 常驻**（16:38 干净对照实证：session 只涨 599 字节、他回复一字未提）⇒ 写进对话日志的东西**到不了当场醒着的 cyx**，只有经 `/replay` 投进 session 才到得了。始末见 `docs/cyx-chat-pitfalls.md` 的 `## 2026-10-02 ★ 拆掉 ③/③'`——**别照着旧记录把功能加回来** |
| **出站禁用反斜杠路径** | cc-connect v1.4.1 遇含 `\` 的文本会静默丢消息（2026-08-16 事故：cyx 回复 `女娲\output\...` 被吞、lzt 收不到）。回复里引用本地路径**一律用正斜杠**（`D:/Claude code/...`）或省略，绝不写反斜杠；filter 会把收到的 `\` 改写为 `/` 纵深兜底 |
| **正文不写 CQ 码示例** | filter 的 `cqToArray()` 把正文里任何 `[CQ:image,file=...]`（含反引号代码块内）都解析成真实图片码；若 file 不是真实文件，LLBot 报「路径不存在」**整条消息发送失败被吞**（2026-08-16 事故：cyx 讲斜杠影响时写了 `[CQ:image,file=file:///D:/...]` 示例，lzt 收不到）。讲 CQ 码/表情/贴纸机制**用文字描述**（如「CQ 图片码」），绝不把 `[CQ:...]` 字面写进出站 |

### 故障速查

| 症状 | 可能原因 | 修复 |
|------|---------|------|
| cyx 不回消息（全部卡死） | 模型错配 / cc-connect 配置异常 | 检查 `C:\Users\ko'i\.cc-connect\config.toml` — model 当前应为 `deepseek-v4-flash`、endpoint `https://api.deepseek.com/anthropic`（全局 `~/.claude/settings.json` 各档模型均映射 flash），`reset_on_idle_mins = 120`（**不要改成 0**——0 会禁用自动重置，会话上下文永不重置，11 天可攒到 918K tokens 超 1M 上限，导致每条回复都报 `API Error: 400 maximum context length`；120 是 lzt 指定的"对话停止后"重置窗口） |
| | deepseek API 超时 | 已加 `ANTHROPIC_TIMEOUT=120000`（2 分钟），超时后 Claude Code 报错而非永久卡死 |
| cyx 不回消息 | cc-connect 不在运行 | watch.js 每 1 分钟检测 + 自动拉起 |
| | Claude Code 卡死（session 无回复） | watch.js 读 session JSON — 新 session 90s 宽限期 + 3min 超时 → 杀 claude+cc-connect → filter.js 回放最近 5 条消息（含已转发但未回复的） |
| | LLBot sign 过期（~2h，非确定性） | ⚡ watch.js 自动检测 + 重启 LLBot + 自动登录（`POST /api/quick-login`）— 15min 冷却，全程无需人工 |
| LLBot `:3001` 不监听 + 日志 `Saved session expired` + `retCode=-10003 (w21)` | **先查这个：auth_token 没绑 QQ 号**（**不是**死会话，2026-09-15 定位）—— `curl -H "Authorization: Bearer $(cat D:/LLBot/bin/llbot/data/auth_token.txt)" https://api-auth.luckylillia.com/api/sign/info` 看 `allowed_uins`，**空数组即中**（正常应为 `[3981196346]`）。机制：token 没绑 uin → 签名 403 → LLBot **静默降级成空 sign token** → 包被 QQ 拒 → **误报成"会话过期，请扫码"** | **扫码修绑定**——管理端 https://auth.luckylillia.com 的「绑定的 QQ 号」卡片**没有绑定按钮**（只能靠登录时服务端自动绑），此前的死锁只能靠扫一次码破局；**绑上后一劳永逸**，之后重启电脑走 start.bat 即可，不用再扫（实测 `Found saved session … attempting restore` → `Online registered!`）。⚠️ **别拿 `[SignToken] acquired ""` 当判据**——它空着照样能登录/恢复，是下游症状不是病因。⚠️ 扫码期间**先停 watch.js**（否则它判 `:3001 不通` 重启会把人正在扫的码换掉）；**例外：两种冻结态**（会话被顶号 / 卡死兜底）—— 那时冻结期间本就不换码，**必须带着 watch 一起扫**。⚠️ **2026-10-02 起 `:3099` 扫码页由 watch 常驻**（`memory/qr-serve.js`）：watch 活着页面就在（**不用再等它被某个判决托起来**），代价是**停 watch 会把页面一起带走**（那种场景用 `.scratch/qr-now.js` 手动起，但那页的按钮是灰的）；页面上「清死会话 + 重出码」加了一道闸门 —— **只在 LLBot 登不上（红/黄）时才可点**，健康时灰掉并写明原因（它背后是不可逆地毁掉免扫码凭据）。⚠️ **2026-10-02 起扫码页只绑 `127.0.0.1`**（②「随手救」已拆，始末见 `docs/cyx-chat-pitfalls.md` 的 `## 2026-10-02 ★ 拆掉 ②`）⇒ **人不在 PC 前就扫不了**；别再让人开 `http://100.76.205.5:3099` —— 那个地址**已经没有任何进程会去听**。✅ **watch.js 已加自动守卫**（2026-09-15，`memory/token-binding.js` + `checkTokenBindingGuard`）：每小时问一次服务端，绑定一旦不是好的就**弹桌面气泡 + 写健康日志**——**不用等它死、也不用你手敲 curl**；这是 watch 里唯一一条**主动**判据（其余四套都是"看日志里已经出了什么事"）。详见 `docs/cyx-chat-pitfalls.md` |
| LLBot `:3001` 不监听（llbot 进程活着、WebUI :3080 在） | **会话可能被作废**——日志有 `Saved session expired` + `retCode=-10003 身份验证失败，请你重新登录`。⚠️ **同一个 `-10003` 有三种来源，别只看前半句就判死**：(a) 上一行 allowed_uins 为空（**先排除这个**）；(b) `Saved session expired` 冒号后面那半句是 `sign failed for …SsoInfoSync` → **签名没签上，会话未必死**（09-17 实证：07:51:54 `sign failed` 后 **22 秒**就 `Online registered!`，LLBot 喊"会话过期"时会话活得好好的）；(c) 后面是 `retCode=-10003, extraMsg=身份验证失败` → 包签好了、送到 QQ 被拒，才是真作废 | ⚡ watch.js `checkDeadSession` **只重启、绝不改名**（2026-09-19 推翻 09-10 的自动隔离；reason 为 `dead-session-suspect`）→ 会话文件留在原处，重启重试即可。**为什么不能改名**：`qq-session-<uin>.json` 是"重启免扫码"的**唯一**凭据，改名单向不可逆，而 `-10003` 判据有歧义 ⇒ 判错=毁掉一份完好会话=一次人工扫码，判对=什么也没多得。若真死（会话在 + sign 干净 + 连续 30 分钟登不上）→ **卡死兜底**弹气泡喊人（仍不改名），人工确认后才 `node .scratch/quarantine-session.js --yes`。⚠️ **2026-09-19 补：陈旧 `-10003` 不认"之后已登录成功"** —— 当晚 22:55 扫码成功、22:57:58 免扫码恢复成功，watch 却拿 22:54:37 那条旧命中**把刚自愈的 LLBot 又重启了一次**（进程门控挡不住"同一进程里先报错、后自愈"，09-17 的 `sign failed` → **22 秒后** `Online registered!` 正是这个形状）。已加恢复子句 `r.lastOkAt > r.lastHitAt` → 判"会话已自愈，不重启"，且**必须放在占用 15 分钟冷却之前返回**（否则紧接着来的**真死会话**会被静默吞掉）。注意 `OK_RE` 必须含 **`Online registered!`**：免扫码恢复路径**只打这一句、不打 `Login successful!`**，只认后者等于在**唯一能自愈的那条路径上**瞎。⚠️ **2026-09-20 补：那次只改了 `dead-session-detect.js` 那一份，`llbot-login-state.js` 里的第二份拷贝漏了、漂移一整天**（同一个 `OK_RE` 有**两份**）—— 那份的用途是算"最后成功之后还有多少次重试"，漏判 ⇒ 恢复后 60s 窗口内的旧重试被算成"正在失败" ⇒ 误报红 ⇒ 弹一张多余的"需扫码"（约 60s 自愈）。已补齐，守卫 `memory/llbot-login-state.test.js`（4 项，含读两份源码的**静态钉**，已验过会红）。守卫 `memory/watch-no-auto-quarantine.test.js` 第⑤节 + `watch-dead-session.test.js` partF。守卫：`memory/watch-no-auto-quarantine.test.js`（断言**去注释后**代码不含 `quarantineSession`；⚠️ 别用裸 grep——注释里的提及会永久命中，自指陷阱）。⚠️ 别被同屏的 `sign 未初始化 (auth_token 未配?)` 带偏——那是良性暖机表象，后面紧跟 `auth_token 校验通过`。详见 `docs/cyx-chat-pitfalls.md` |
| **cyx 扫码后撑不过一小时又掉，反复如此** | **别处有客户端登着 cyx 的号**（2026-09-20 排查中，**仍未定位**）—— QQ 协议**同号单会话**，别处一登就把本机 qq-protocol 会话挤掉。实测"登录→被顶"间隔 **35~55 分钟**（09-19 21:56→49m36s / 22:55→35m36s / 23:48→53m34s / 09-20 06:23→44m31s），且被顶那一刻**本机日志全无前兆**（心跳正常、瞬间 `[Kick]`）⇒ 是**外部登录事件**、不是本地定时器。⚠️ **本机已排除**：一度怀疑本机 QQ 官方客户端（7 个 `D:\QQ.exe` 在跑），但 `Partitions\qqnt_3981196346\` 内**最新文件 mtime 停在 07-28**，而在用的 `qqnt_2677900455\` 是 09-19 ⇒ **它跑的是 lzt 自己的号**。（判"某账号还在不在用"要看**分区内文件** mtime，**别拿目录 mtime** —— 目录 mtime 只反映增删条目） | ⚠️ **已问 lzt（2026-09-20）**：手机 QQ 里**确实有** cyx 这个号，但 lzt 明确答 **「有，但和这个无关」** ⇒ **首要嫌疑由 lzt 本人排除，真凶至今仍未定位 —— 本条仍是未结案**。⚠️ **别把"已知"读成"已查清"**：lzt 只回答了"相不相关"、**没有给因果**；而 `35~55 分钟` 这个稳定间隔**至今没有任何机制解释**（若真是别处客户端顶号，间隔该是随机的、不该这么稳）。**在那之前扫多少次码都只买到不到一小时**。应急处置已自动化：watch 认出"顶号"这一档会**冻住不重启**（重启只会把正在扫的码换掉）+ 弹气泡 + 扫码页 :3099（**2026-10-02 起常驻**，不再"懒起"——watch 活着它就在，直接开）。详见 `docs/cyx-chat-pitfalls.md` 09-20 首条 |
| cyx 不回消息，但**看哪儿都正常**（`:3001` 在监听、心跳照跳、status.js 无异常） | **被顶号**——cyx 号在别处登录 → QQ 下发 `[Kick] code=1001 异地登录顶号` → 协议层会话被服务端作废。⚠️ **订正（2026-09-20）**：旧写「**不产生 `-10003`**、`checkDeadSession` 匹配不到」——**顶号后 LLBot 不重启，就在同一进程里每 5 秒重试一次、狂写 `-10003`**（15 分钟 130+ 条，09-20 00:42 实测）⇒ 判据**能**匹配到，只是**把它当成了"有歧义"**、照旧每 15 分钟重启一次（见下一行） | ⚡ 登录态判据（`memory/llbot-login-state.js`，watch.js 与 status.js **共用同一份**）告警（桌面气泡 + 健康日志）→ **仍需人工扫码**。⚠️ 别被"全绿"骗了：被顶号后 OneBot 适配器仍占着 `:3001`、`meta_event` 照推，端口探测和心跳判据**双双失效**。判据已改三态：**绿** = 有 `qq-session-<cyx>.json` 才算（唯一有证据的一档）、**黄** = `:3001` 在但无 cyx 会话文件（未知，不报"正常"）、**红** = 坏；`status.js` 的 LLBot 行同理。详见 `docs/cyx-chat-pitfalls.md` |
| **顶号后 watch 空转 5.5 小时**（09-20 00:42 顶号 → 06:23 才被扫码恢复；`health.log` 里「`-10003` 命中…重启重试」每小时刷 4 遍，读着像"还在努力"） | **决定性证据 `[Kick]` 没有任何判据消费它**（2026-09-20 修）—— `-10003` 一律按"有歧义"处理 ⇒ 每 15 分钟重启一次、**22 轮空转**；而重启在这一档**纯有害**（必然失败，且每次都让 LLBot 重出一张码、**把正在扫的码换掉**）。⚠️ watch **不是没诊断出来** —— 那晚它**至少四次**诊断正确（00:42:55 / 00:55:55 / 01:12:55 / 05:01:57），问题在"喊话与重启循环**各跑各的**" | ✅ 已修，三档判据 `classifyDeadSession(scan, kickAny \|\| kick)`：**none / suspect（照旧重启）/ proven（冻结重启、只喊一次、直接给扫码地址）**；`proven` 的判据 = **`[Kick]` 晚于最后一次登录成功**（kick 由 `scanLoginLoop` 带进来，不另扫一遍）。新增 `memory/qr-serve.js`（:3099，把 LLBot 那张 147×147 的糊码按**同一 token** 重渲染成 900×900；页面**一个字都不泄 token**）。✅ **跨进程缺口已补**（09-20 当天，lzt 批「kick 跨进程回看的缺口补」）：`scanLoginLoop` 新增 **`kickAny`**（`KICK_LOOKBACK_MS = 24h`，kick 的收集**提到进程门之前**）—— 判定用 `kickAny \|\| kick`，**冷却豁免与文案仍用当前进程的 `kick`**（混在一起会让 15 分钟冷却**永远失效** ⇒ 每分钟白读 ~1.5MB 日志）。⚠️ **回看真正的界是"最新 3 份日志"、不是 24h**（LLBot 每次启动换一份日志文件）—— 残留缺口：kick 后若 LLBot 又启动 ≥3 次仍会掉出窗口。✅ **已补（09-20 当天，lzt 批「做有界深挖」）**：`scanLoginLoop({ kickDeepFiles })` 有界深挖（**默认关**，只在 `checkDeadSession` 的"**当前进程没有 kick**"支上开，健康时零成本；⚠️ 闸门看 `!kickAt` **不是**"一条 kick 都没有" —— `kickAny` 命中的 kick 常来自 rank 1/2，那档同样需要同深否证，我第一版写错、在真实状态上才发现）+ `classifyDeadSession(scan, kick, extraOkAt)`。**动手时方案被改过一次，方向重要**：原计划只深挖 kick，那会**造出更坏的洞** —— `kickAny` 窗是 24h 而否证它的 `lastOkAt` 是**进程门内**的（当前进程没登录成功过时恒为 **0**，连第 2、3 份里的 `Online registered!` 都看不见）⇒ **一条陈旧 kick 活得比它自己的否证更久** ⇒ 误判 proven ⇒ 白冻结、白喊人扫码（而重启本可能自愈）。**故必须"两个窗一起放宽"**（同时收 kick 与 OK，`okAny` 字段），**只挖 kick 会把洞挖得更深**；深挖范围是 `slice(1, …)` **不是 `slice(3, …)`**（第 2、3 份的 OK 同样不可见）。**实测代价比预估低一个量级**：真实 293 份/29MB 日志里只读 30 份 ≈ **2.3MB / 8ms**（512KB 是单份**上限**、真实单份约 80KB，别按 30×512KB 估）。**深挖够得到深度**（真日志探针读到 rank 25 那份的 00:42:21 `[Kick]`，正是本行起源那条）。⚠️ **深挖那支线上还没被跑到**（此刻浅窗里已有 07:07:37 的 kick ⇒ 整支被跳过；真实判决=自愈）。我先前写的"只能落盘写 checkpoint"**是错的**：看见过的那条 kick 当场就是 proven、根本无需落盘，而从没被看见的那种落盘也救不了。够用的理由是**自稳定**：判成 proven 后冻结重启（`else if (dead && dead.noRestart) {}` 空分支**吞掉整条 else-if 链**，含 `canTry` 那条会重启的 login-loop）⇒ 日志文件不再增加 ⇒ 那条 kick 一直留在窗口里直到扫码。**07:23/07:25 现场真触发过**（不再是"只有单测"）：新 watch **第一次**健康检查即判 proven（`[Kick] code=1001（异地登录顶号）（2026/9/20 07:07:37，上一个 LLBot 进程），-10003 80 条`）→ 冻结 + 气泡指向 :3099，且 LLBot 进程 51764 跨两轮 watch 未被重启、重启调用数 = 0。同轮修掉**两个衍生缺陷**（都是"手里有证据却写着没证据"）：① 判红文案 `loginTroubleReason` 原只用 `info.kick` ⇒ 跨进程时写「**原因未知（日志里没有 [Kick]）**」，与同一分钟的「被顶号、会话已作废」气泡**互相矛盾**（07:23:51 实测）→ 已改走 `kickAny \|\| kick` 并标注"（上一个 LLBot 进程）"；② 已冻结时**不再弹**通用"需扫码"气泡（专用气泡信息量严格更大），与 `checkSessionStuck` 的 `!deadSessionProven` 同一处置。守卫 `memory/watch-dead-session.test.js` partG+partH + `memory/llbot-process.test.js` 两条接线钉 + `memory/qr-serve.test.js`。详见 `docs/cyx-chat-pitfalls.md` |
| LLBot 进程整个没了（`:3001` 与 WebUI **都不通**） | 崩溃 / 被任务管理器结束 / OOM（**2026-09-19 前 watch 不拉起它**，只弹一个写着"需扫码"的气泡然后红着等人） | 2026-09-19 起 watch 每分钟查进程表（`memory/llbot-process.js`）→ `restartLLBot('process-gone')` **自动拉起，不用扫码**（会话文件在，拉起即自动登录）。⚠️ **当晚现场验证时它拉不起来**——`restartLLBot` **第一行的冷却闸门对\*\*所有\*\* reason 生效**，23:33:17 一次 `-10003` 重启占了 15 分钟额度（解禁 23:48:17），把 23:39:18 的杀进程**无声吃掉**（不写日志、不弹气泡）。已修：**process-gone 走 3 分钟专属短冷却**（`PROCESS_GONE_COOLDOWN`，自己的计时戳）+ **被判冷时留痕**（先 `console.log` 再 return）。⚠️ 短冷却不能短于一个心跳间隔（单次重启阻塞 healthCheck ~63s，`setInterval` 的 async 回调会叠起来跑）。守卫 `memory/watch-restart-cooldown.test.js`。详见 `docs/cyx-chat-pitfalls.md` 末条 |
| **watch「该动手却没动」**（某分支明明该触发，却连一行日志都没有） | 判据多半没问题，是**被调用方**的闸门把它挡了 —— `restartLLBot` 第一行的冷却 `return` 曾是**无声**的，被吃掉的调用现场不留任何证据，只能手算冷却窗反推 | **先读调用链的下一层**，别先怀疑"判据没命中"（2026-09-19 在这上面绕了远路：怀疑过 `booting` 短路、怀疑过 healthCheck 没走到那行、怀疑过 PowerShell 超时，真因全都不在调用方）。已给冷却命中加留痕 |
| cyx 发了系统通知/日志到 QQ | filter.js 白名单不够 | 已拦截 💭🔧🧾⚠️📬⏰ + 日志/PowerShell/路径模式 |
| cyx 忘掉刚才聊了什么 | session 因 idle 重置 | 新 session 启动读最后 200 行对话日志 |
| cyx 前后矛盾（"去睡觉了"→"在写卷子"） | 新 session 没检查自己上一段说了什么 | SKILL.md 第二步强制审视 `**cyx**:` 最后几条，保持状态连续 |
| 表情乱发（篮球/企鹅等） | cyx 用了不在对照表里的 face ID | SKILL.md 硬约束——只能用 `qq-expressions.md` 列出的 ID |
| LLBot 收消息但 cyx 不回 | filter.js 或 cc-connect 断连 | 看 `logs/health.log`；filter.js 会缓存消息等 cc-connect 重连 |
| cyx 把 lzt 发的贴纸当空消息 | LLOneBot 入站贴纸 type 是 `mface`（不是 `market_face`），sanitizeInbound 没处理 | filter.js 已加 `mface` 分支——检查 filter.js 是最新版 |
| LLBot 报错 "请指定 group_id 或 user_id" | cyx 回复了 filter.js 的送达确认系统消息（`user_id: 0`） | filter.js 已拦截 `user_id: 0` 出站——检查 filter.js 是最新版 |
| cyx 发贴纸对方收不到 | LLOneBot 不支持发送 mface；CQ_RE 括号截断文件路径；deekseek 输出全角冒号 `：` | filter.js 已改为本地图片注入——`[贴纸:包名-名]` → file:/// 本地 PNG/GIF |
| **记忆提炼反复失败 / `触发记忆提炼` 刷屏**（cyx 本身照常聊天，只是记忆不涨） | **本机卡巴斯基（`avp.exe`，服务 `AVP21.24`）对 `api.deepseek.com` 做 HTTPS 中间人**，用自家根证书重签。那个根在 **Windows 证书库**里 → curl/浏览器/`claude.exe` 都不受影响；而 **Node 自带 `fetch` 只认内置 Mozilla CA** → 只有 Node 报 `SELF_SIGNED_CERT_IN_CHAIN`（2026-09-19 实测 18 次里 15 次失败，**间歇**，失败耗时仅 37–102ms ⇒ 不是超时）。⚠️ **别拿 curl 的结论判 Node 的健康** | 已修：**给会打外网 HTTPS 的 node 进程加 `--use-system-ca`**（让它也读系统证书库）——`start.bat` 的 watch 启动行 + `memory/watch.js` 里 distill/chapter-card 的 spawn（常量 `NODE_SYS_CA`）。**新写任何调外网 API 的 node 脚本都要带**。⚠️ **别用 `NODE_OPTIONS`**：会被子进程继承、一路传到 `claude.exe` 上。探针 `.scratch/probe-deepseek-tls.js`；另见 `docs/cyx-chat-pitfalls.md` 09-19 两条 |
| **记忆提炼"成功"但记忆不涨**（`memory-index.json` 多天不动，distill 退出码却是 0、watch 不报警；但 `cyx-persona-supplements.md` 照涨） | **思考吃光 `max_tokens` 被静默截断**（2026-09-19 定位，RC4）—— deepseek 强制 thinking，思考与正文**共用**同一个 `max_tokens` 预算；超预算的响应**只剩 thinking 块**、没有 text 块，`api.js` 取不到正文就返回 `''`，与"模型没话说"**完全同形** ⇒ 上层判"无新事实，跳过"，**索引更新整段被跳过**。改进笔记走另一个变量（`notes`），偶尔没被截断 ⇒ supplements 照写，**表象分裂**。（实测 4000 预算下 1/6 次静默返回空、成功那几次 `out_tok` 已贴天花板） | 已修：`memory/distill/api.js` 默认预算 4000→8000 →**当晚再抬到 32000** + 认出 `stop_reason==='max_tokens'` → **翻倍重试一次**（现为 32000→64000）+ 仍截断**抛错**（退出码非零）；`callClaudeSmall` 原先散落传的 1000/1500/2000/3000 **全部低于思考峰值 = 抛硬币**，已统一走 `DEFAULT_MAX_TOKENS`。⚠️ **"8000 有实测依据（0/6）"这个说法当晚被自己推翻** —— 那 6 次成功的 `out_tok` 已 2252–3953，是**贴着天花板飞**、把一次采样当成了分布；实证不足的证据是一次真跑 `合并 "cyx" 失败: 响应被 max_tokens=16000 截断（从 8000 起、翻倍到 16000、两次都栽）`，另测同一 prompt 三次 `out_tok` = 2399/6828/4055（**约 3 倍方差**），服务端连 128000 都接受。碎片合并用 `CONSOLIDATE_MAX_TOKENS`（16000→**48000**，台阶 48000→96000）。`max_tokens` 是**上限不是计费量** ⇒ 抬高上限本身不花钱。守卫 `memory/distill-api.test.js`（8 项），探针 `.scratch/probe-budget-ceiling.js` / `probe-thinking-budget.js`。⚠️ 与上面那条「记忆提炼反复失败」是**两个不同的病**：那条是**失败会响**（`fetch failed` 刷屏），这条是**成功且安静**（退出码 0、什么都不报）—— 后者才最拖 |
| **`[distill] 错误: EPERM … rename '…supplements.md.tmp' -> '…supplements.md'`，之后本轮再无输出、索引不更新** | **同一个文件连写两次，第 2 次 rename 撞锁**（2026-09-19 定位；与上面那条 RC4 是**两个独立的病**，且都卡在写索引之前）—— 形状是**第 1 次必有、第 2 次必有**（同日 3 次运行 3/3，确定性，不是"偶尔被占用"）。supplements 写排在 tech-log(2.5)/lang-habits(2.7)/早退/分类/去重/saga/**写索引**之前 ⇒ 这一步抛错后面**全都不跑**。谁抓的句柄**未取证**（候选 Obsidian —— 记忆库正是它的 vault，而 `.claude` 是指向 D 盘的 junction ⇒ 它盯的就是 distill 正在写的目录；另有卡巴斯基 / OneDrive。本地 3 个探针**均未复现**，但探针写的是新文件，观察者未必理它 ⇒ **阴性≠否证，也不等于确证**） | 已修：**supplements 的两次写合并成一次原子写**（落盘**逐字节不变**、去重基线照旧取"含改进笔记的中间态"，但**不再有"第 2 次"可撞**，且变成**全有或全无**，顺带杜绝"笔记进了一半、事实全丢"）+ 新增 `memory/atomic-write.js`（`atomicWriteSync`，撞 `EPERM/EBUSY/EACCES/EEXIST` 按 20/60/150/320/1000ms 退避重试，**只重试锁类错误**），全链路 tmp→rename 站点统一改走它（distill 各步 + chapter-card + index-backup + watch 的 checkpoint/对话日志 + roll-log）。守卫 `memory/atomic-write.test.js`（9 项）。④ 2026-09-19 当晚追加（lzt 批）：这条同时暴露了**设计缺陷** —— 只有索引是提交点，supplements / tech-log / lang-habits 都是**幂等的 append 原料**（写前先读现行文件 + 内容级去重），它们的写失败**不该把索引一起带走**。现在三个站点走 `runOrDefer(label, fn)`：捕获 → 告警 → 挂**重试闭包**（不是内容快照，补写时重新执行、看得见文件最新态）→ 索引提交后在 `finally` 里 `flushDeferred()` 补一次；仍有残留则以**非零码退出**（索引已提交），交 watch 重放同一段日志补齐（幂等 append，正好补回丢掉那份）。守卫 `memory/distill-main-isolation.test.js`（10 项）。⚠️ 未覆盖面：真实 runDistill 里"supplements 抛 EPERM 后索引照样提交"**未端到端验证**（需沙箱化 memoryDir，而 identity.json 无 env 覆盖），靠顺序 + 薄壳测试支撑。⚠️ **判失败别看退出码 0** —— 那可能是管道里 `tail` 的退出码；distill 真失败会 `process.exit(1)`，而 watch 只在 `code===0` 时归零 `unDistilled` ⇒ **真正的可观测信号是 `logs/watch-checkpoint.json` 的 `unDistilled` 一直不归零**，而没有任何东西把它报给人。详见 `docs/cyx-chat-pitfalls.md` |
| **`🧠 触发记忆提炼` 刷屏**（三分钟十几次，记忆不涨，日志里跟着一串 `fetch failed`） | **watch.js ②「自然停歇」少一条判断**（2026-09-19 修，RC2）—— 该档**只看 `idleMins`，不看"这段停歇提炼过没有"**；而能让循环停下的**只有 distill 成功**（`code===0` → `unDistilled` 归零）⇒ distill 一失败，停歇条件照旧成立，**每个 tick 重触发一次、永不停止**（实测 21:56–21:59 三分钟 18 次）。**上游**通常是上面那条卡巴斯基中间人导致的 distill 失败 —— **两条互相放大，表象完全一致，排查时先分清是哪一条**（看蒸馏日志里有没有 `SELF_SIGNED_CERT_IN_CHAIN`） | 已修：② 加 `distilledSince`（读 `checkpoint.lastDistill`），判据变成「够久 **且** 这段停歇还没提炼过」。`lastDistill` 写在 `spawn` **之前** ⇒ 失败也算"提炼过"、**不会被立刻重试**（刻意如此：比无限重试好），兜底交给 ①50 轮 与 ③2 小时天花板。守卫 `memory/watch-distill-trigger.test.js`（12 项） |
| **两个 distill 并排跑**（同一批记忆文件被两个进程同时写） | **判活只有 `memory/distill.pid` 一个来源，而它是固定文件名**（2026-09-19 实证）—— 两个 distill **后写覆盖先写**（实测文件里是 `29572`，而 `43680` 也活着），且任一方退出都会 `unlink` 它 ⇒ **先退出的删掉后来者的 PID 文件** ⇒ watch 判活 false ⇒ 复位 ⇒ 再拉一个（两个变三个）。触发路径：`🧠 触发记忆提炼`（① 走的，内存 `distilling` 还是 false、没查 PID）→ 5 秒后 `启动检测：上次 distill 标记残留，进程已不在，重置` → 下一 tick 又触发 | 三条一起堵（当晚**无法断定是哪条先响**）：① `releasePidFor` **只删自己写着的那份**（内容比对不等就不删）；② `isDistillRunning` **先看本进程亲手 spawn 的子进程句柄**（`distillChild.exitCode === null`），PID 文件退为跨进程兜底；③ `checkDistillOnStartup` 加 **60 秒宽限**（真死仍会复位，只推迟一轮）。⚠️ `releasePid` 被 `process.on('exit', releasePid)` 直接引用，**不能加带默认值的参数** —— exit 会把**退出码**当第一个实参塞进来、默认值不生效 ⇒ 比对永不等 ⇒ **PID 文件反而永远删不掉**；守卫里有一条静态断言钉住它零参数（`doesNotMatch(/function releasePid\s*\([^)]+\)/)`，⚠️ 必须 `+` 不能 `*`，`*` 连 `()` 自身都命中、断言永远红）。守卫 `memory/distill-liveness.test.js`（8 项）+ `watch-distill-trigger.test.js` 第⑥节 |
| **①轮数那条触发失败后不退避 → distill 循环重拉** | `unDistilled >= DISTILL_MAX_EXCHANGES` 这条判据**没有任何去重**（2026-09-19 修）；唯一闸门是内存 `distilling`，而它**子进程一退出就复位**，`unDistilled` 又**只在 `code===0` 时归零** ⇒ 失败一次 = 下一 tick 再拉一次，节奏 = distill 耗时 + tick。（②「停歇」那条是同一家族的另一个洞，已先修） | 已修：`checkpoint.distillFailStreak` + `nextDistillAt`，失败按 **2→4→8→16→30 分钟**指数退避（封顶 30 分钟）、成功清零；闸门放在触发日志**之前**，且**不重写 `lastDistill`**（退避 ≠ 提炼过）。**敢退避的理由**：失败从不清零 `unDistilled` ⇒ **一条都不丢**，只是延后；而每 tick 重拉会真把配额烧光。守卫 `memory/watch-distill-trigger.test.js` 第⑤节 |
| **lzt 收到 `API Error: 402 Insufficient Balance` 刷屏**（或其他机器文本原样出站） | **filter.js 只按「前缀枚举」拦机器文本，没被枚举的直穿**（2026-09-19 事故）：`DROP_PREFIXES` 靠前缀（💭🔧🧾⚠️📬⏰ 等）、`BAD_CONTENT` 靠内部路径/命令模式，`API Error: 402 …` 两者都不沾。当晚 lzt 连收 **7 条**（23:05:16–23:05:48，LLBot 日志 7 行 `send_private_msg` 实发）；同段还有 `23:01:13 "Let me systematically locate the content with strip crop…"`（**英文施工旁白**）和 `23:01:15 "NO_REPLY"`（**哨兵原文**）。成因是**账户余额那一刻为 0**（deepseek 原生 `Insufficient Balance` 错误体）—— 23:07 同 key 最小 curl 探针 **HTTP 200** ⇒ 不是 key 坏、不是端点坏、不是卡巴斯基中间人（那报 `SELF_SIGNED_CERT_IN_CHAIN`）。⚠️ **本条原先还写了"`cleanCareText` 单行早退放行了它"——已核实是错的**：`cleanCareText` 只在**注入通路**被调用，与普通出站的 402 根本不相遇 | ✅ **已修（2026-09-19 深夜，见 `docs/cyx-chat-pitfalls.md` 末条）**：`sanitize.js` 新增 `isMachineOutbound()`（报错体正则表 **或** 英文旁白判据：无 CJK + 含字母 + ≥2 英文词 + 无 CQ/贴纸标记）+ `stripNoReplyFromMessage()`（**剥标记不整条丢**，依据 cc-connect 契约"标记前若写了推理则剥完仍投递"）；`filter.js` 两处接线，丢弃回 `message_id:0`⇒ **既不进 lzt 也不进 LLBot 日志**（否则 watch 会把它当 cyx 出站写进对话日志、污染 distill 原料）。依据是实测：944 条历史出站里无 CJK 的 52 条**逐条都是机器文本** ⇒ 误伤率 0。**注意这没违反**"别加整条纯 ASCII 就丢"的告诫（多了 ≥2 词下限，`ok`/`www` 照过）。守卫 `sanitize.test.js` 27 项 + e2e 新增 9h–9k 四段（6 种机器文本零送达、5 种会话语体零误伤）。⚠️ **线上已生效 —— filter.js 已于当晚重启**（PID 14324 → **5176**，起于 23:49:39，`:3002`/`:3003` 在听，`/inject/health` 的 `ccAlive:true`；cc-connect 自己重连上了，**不必手动重启**——那条"cc-connect 重启后不会自动重连 filter"的老坑本次未复现）。✅ **线上已实证**（2026-09-20 00:05 补验，`.scratch/audit-outbound-gate.js`）：把 LLBot 日志里**全部真实 `send_private_msg`** 逐条喂**真实判据** ⇒ 闸门上岗后 **3 条出站、漏网 0、误伤 0**；当前日志**仅有**的 5 行 402（6 处）全落在 **23:48:48**，比 filter 启动**早 51 秒** ⇒ 属**修复前**（那 5 行已随"10 条"从对话日志一并摘除）。⚠️ **3 条样本不足以充分证明**，判据底气仍主要来自 944 条历史出站的统计。判据 `grep -c "API Error" D:/LLBot/bin/llbot/data/logs/llbot-*.log` 应不再增长 |
