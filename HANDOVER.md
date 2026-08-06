# cyx-chat 交接文档

> **最后更新**: 2026-07-25 12:55
> **写给**: 一个完全没有上下文的新 Claude Code 对话
> **怎么用**: 新会话启动后，先读这个文件，再读 `CLAUDE.md`，然后读 `SKILL.md`

---

## 一、我们在做什么

**cyx-chat** — cyx（18岁江科复读生，lzt 的高三同桌+恋人）的 QQ AI 数字分身。

```
lzt QQ(2677900455)
    ↓
cyx QQ(3981196346) ← PMHQ 注入 QQ.exe → LLOneBot WebSocket :3001
    ↓
filter.js 代理 :3002（过滤💭🔧🧾⚠️ + 入站图片→文字 + 出站 CQ 码转换）
    ↓
cc-connect（消息桥接 → 拉起 Claude Code + deepseek-v4-pro）
    ↓
cyx 以 cyx 身份回复（加载 SKILL.md + 画像卡）
    ↓
watch.js 监听 LLBot 日志 → 追加对话 → distill.js 定时提炼
```

核心目标：**lzt 发 QQ 消息给 cyx → cyx 自动回复**，全天候运行。日常运维只需双击 `start.bat`。

---

## 二、已完成的修复（本轮对话的成果）

### 2.1 根因修复：SKILL.md 禁止 Bash/Write/Edit

**问题**: deepseek-v4-pro 的 classifier（安全分类器）频繁不可用 → cyx 使用 Bash 追加日志时 classifier 卡住 → 整个 Claude Code session 僵死 → 后续消息全部丢失。

**修复**: 重写 `SKILL.md`，把所有 Bash/Write/Edit 操作去掉。日志记录交给 watch.js + distill.js 自动处理。Read 是唯一安全可用的工具。

**文件**: `D:\Claude code\cyx-chat\.claude\skills\cyx-qq\SKILL.md`（已大幅修改）

### 2.2 filter.js 消息保留（防丢失）

**问题**: 旧版 filter.js 只在 cc-connect **断连**时缓存入站消息。但 cc-connect **在线而 Claude Code 卡死**时，已转发的消息在 cc-connect 重启后会丢失。

**修复**: 
- 新增 `recentInbound[]` 环形缓冲（最近 5 条已转发消息）
- cc-connect 重连时回放 `recentInbound + inboundQueue`，去重后发送
- 回放延迟 15 秒（等 cc-connect 登录 + Claude Code 初始化）

**文件**: `D:\Claude code\cyx-chat\proxy\filter.js`（已修改）

### 2.3 watch.js 智能卡死检测

**问题**: 旧版 watch.js 读 session JSON 检测卡死时，会把刚启动的新 session 误判为卡死（因为新 session 的第一条消息还没有回复）。

**修复**:
- Session ID 追踪 → 检测到新 session 时重置计时器
- 90 秒宽限期 → 新 session 启动后至少等 90 秒再判定卡死
- 3 分钟无回复 → 判定卡死 → 杀 claude + cc-connect → 自动拉起
- 5 分钟冷却 → 避免连环重启
- `isAlive()` 改用 `tasklist` 命令（Windows 可靠检测）

**文件**: `D:\Claude code\cyx-chat\memory\watch.js`（已修改）

### 2.4 start.bat 防双击 + PID 精准杀进程

**问题**: 多次双击 `start.bat` → 重复启动 LLBot + QQ → SQLite 数据库锁冲突 + 端口占用。旧版 `taskkill /f /im node.exe` 会杀掉所有 node 进程（包括用户的其他项目）。

**修复**:
- 启动锁文件 `pids\_startup.lock` → 检测已有实例则拒绝启动
- PID 文件精准杀 → `filter.pid` + `watch.pid` 只杀自己的进程
- 启动时清理 LLBot + QQ + cc-connect 残留进程
- 强杀占用 :3002 端口的进程

**文件**: `D:\Claude code\cyx-chat\start.bat`（已修改）

### 2.5 QQ 表情系统

- 小黄脸: `[CQ:face,id=N]` 嵌入文字，filter.js 自动转 OneBot array 格式
- 贴纸: `[CQ:image,file=file:///绝对路径]` 以图片形式发送
- 表情对照表: `skills/cyx-qq/references/qq-expressions.md`
- 贴纸自动收集: `sticker-collector.js`（抓 lzt 发来的 market_face）
- SKILL.md 有详细的情绪匹配规则和使用限制
- **铁律**: 禁止 Unicode emoji（😂😏💤等），只用 CQ 码

### 2.6 文档更新

`CLAUDE.md` 故障速查表已更新，覆盖所有已知故障模式。

---

## 三、已解决的根因 ✅ 2026-07-25

### 根因：模型错配（deepseek-v4-flash 无法承载画像加载）

**诊断过程**：4 个 Explore + 1 个 Plan 代理并行分析整条管道，发现：

| 层级 | 配置 | 实际模型 |
|------|------|---------|
| cc-connect `config.toml` | `model = "claude-haiku-4-5-20251001"` | — |
| 全局 settings.json | `ANTHROPIC_DEFAULT_HAIKU_MODEL = "deepseek-v4-flash"` | **deepseek-v4-flash** |

**证据**：Claude Code session 转录（jsonl）只有 16 行——4 次 Read 调用后 7 秒就死了，从未产出过文本回复。`deepseek-v4-flash` 无法承载 58KB 画像文件 + 工具调用。

### 连锁根因（共 5 个）

| # | 根因 | 严重度 |
|---|------|--------|
| 1 | **模型错配** — haiku→flash，无法处理画像加载 | 🔴 致命 |
| 2 | **无 API 超时** — API 卡了永远不恢复 | 🟠 高 |
| 3 | **`last_user_activity` 零值** — cc-connect 认为 session 闲置 2026 年 | 🟠 高 |
| 4 | **cc-connect 无响应超时** — 闭源 Go 二进制，无限等 stdout | 🟡 中 |
| 5 | **watch.js 宽限期太短** — 90s 不够加载 58KB 画像 | 🟡 中 |

### 已应用的修复（Phase 1）

| 文件 | 改动 |
|------|------|
| `C:\Users\ko'i\.cc-connect\config.toml` | `model` → `claude-sonnet-4-20250514`（→ deepseek-v4-pro），`reset_on_idle_mins` → 0 |
| `C:\Users\ko'i\.claude\settings.json` | 加 `ANTHROPIC_TIMEOUT: 120000`，`ANTHROPIC_DEFAULT_HAIKU_MODEL` → `deepseek-v4-pro` |
| `cyx-chat\memory\watch.js` | 宽限期 90→180s，加 claude.exe 检测，加模型配置日志，加 session 快照 |
| `cyx-chat\proxy\filter.js` | 入站/出站消息时间戳日志 |

**当前进程状态**: 待启动 `start.bat` 验证。

---

## 四、下一步计划

### ✅ 优先级 1：诊断根因 — 已完成 (2026-07-25)

根因确认：**模型错配**。cc-connect 用 `claude-haiku-4-5-20251001` → `deepseek-v4-flash`，无法承载 58KB 画像。已切换为 `claude-sonnet-4-20250514` → `deepseek-v4-pro`。

详见方案文件：`C:\Users\ko'i\.claude\plans\wise-orbiting-reef.md`

### 优先级 2：验证修复 ⏳ 待执行

1. 跑 `start.bat`，确认管道全部上线
2. lzt 发 "你好" → 30 秒内应有回复
3. lzt 连发 3 条 → 每条都应有回复
4. 监控 `logs/health.log` 至少 1 小时 → 不应有 🔴 卡死重启

### 优先级 3：长期稳定

1. 给 cyx-chat 建 git repo（目前不在版本控制中）
2. 如果 deepseek classifier 问题持续，考虑整体迁移到其他 API

---

## 五、踩过的坑 🔴 绝对不要踩

### 5.1 永远不要在 cyx 的 SKILL.md 里加 Bash/Write/Edit 操作

deepseek-v4-pro 的 classifier 是最大的不稳定因素。任何需要 classifier 的操作（Bash/Write/Edit）都可能导致 session 僵死。日志记录、记忆提炼全部由外部脚本（watch.js / distill.js）处理。

### 5.2 杀 cc-connect 会导致 session 文件损坏

cc-connect 写 session JSON 时不是原子操作。如果在写入中途杀进程 → header 更新但 body 缺失 → JSON 结构不完整。

**症状**: sessions 对象里只有 s1-s9，但 `active_session` 指向 s14
**修复**: 删掉损坏的 session 文件 → 重启 cc-connect 会自动建新的
**位置**: `C:\Users\ko'i\.cc-connect\sessions\cyx-chat_b2fc2b4d.json`

### 5.3 不要用 `taskkill /f /im node.exe` 杀所有 node

会杀掉用户本机所有 node 进程（包括其他项目的）。用 PID 文件精准杀：
```
if exist "proxy\filter.pid" (
    for /f "tokens=*" %%a in ('type "proxy\filter.pid"') do taskkill /f /pid %%a
)
```

### 5.4 Git Bash 下 `/f` 会被转成 `F:/`

`taskkill /f /pid 12345` → Git Bash 把 `/f` 解析为 `F:/` 路径
**解决方案**: 在 `.bat` 文件里用 cmd 语法，或在 bash 里用 `cmd //c "taskkill /f /pid 12345"`

### 5.5 PMHQ 版本必须匹配 QQ 版本

PMHQ 8.0.8 兼容 QQ 9.9.32。旧版 PMHQ → QQ 崩溃（DLL 注入后 5 秒退出）。LLBot Desktop 会自动下载匹配版本。

当前是 **LLBot 8.1.0**（刚从 8.0.14 更新），PMHQ 已自动更新。

### 5.6 filter.js 的上游（LLOneBot）不能随 cc-connect 断开而断开

旧版 filter.js 在 cc-connect 断开时会级联关闭上游 LLOneBot 连接 → 消息丢失。
**修复**: 上游连接独立于下游，cc-connect 断开时上游保持，消息缓存到 `inboundQueue`。

### 5.7 cyx 表情只能用 qq-expressions.md 里的 ID

cyx 看不到表情图片，只能看到 face ID 数字。用不在对照表里的 ID = 随机选表情 = 画面可能完全不搭。曾有 cyx 在对话中用了篮球 emoji（face id=148，不在表里），lzt 困惑。

### 5.8 不要用 Unicode emoji

QQ 上 Unicode emoji（😂😏💤😘）渲染不一致，而且不是 QQ 小黄脸的风格。只用 `[CQ:face,id=N]`。

### 5.9 watch.js 单实例锁依赖 PID 文件

如果 `watch.pid` 文件存在但进程已死（僵尸 PID 文件），新 watch.js 会拒绝启动。`acquireLock()` 有 `isAlive()` 检测，但如果 node.exe 被其他进程复用同 PID（极少见），可能误判。

### 5.10 换 QQ 号要删 cc-connect session

`C:\Users\ko'i\.cc-connect\sessions\` 下有旧 QQ 的缓存，不删会导致消息路由到错误会话。

---

## 六、关键文件速查

| 文件 | 作用 | 修改状态 |
|------|------|---------|
| `cyx-chat\start.bat` | 一键启动 5 个进程 | ✅ 已改（PID精准杀+防双击） |
| `cyx-chat\proxy\filter.js` | 消息过滤+清洗+缓存 | ✅ 已改（recentInbound回放） |
| `cyx-chat\memory\watch.js` | 对话监听+健康监控+卡死检测 | ✅ 已改（session追踪+宽限期） |
| `cyx-chat\memory\distill.js` | 记忆提炼（调 deepseek API） | 未改 |
| `cyx-chat\memory\sticker-collector.js` | lzt 贴纸自动收集 | ✅ 新建 |
| `cyx-chat\.claude\skills\cyx-qq\SKILL.md` | cyx 聊天行为规则 | ✅ 已改（禁Bash/Write/Edit） |
| `cyx-chat\.claude\skills\cyx-qq\references\qq-expressions.md` | QQ 表情对照表 | ✅ 新建 |
| `cyx-chat\CLAUDE.md` | 项目级指令+故障速查 | ✅ 已更新 |
| `C:\Users\ko'i\.cc-connect\config.toml` | cc-connect 配置 | 未改 |
| `C:\Users\ko'i\.cc-connect\sessions\cyx-chat_b2fc2b4d.json` | cc-connect session 状态 | ⚠️ 曾被损坏，已清理重建 |
| `C:\Users\ko'i\.claude\projects\D--Claude-code\memory\我们的记忆\cyx-persona.md` | cyx 核心画像（只读） | 勿改 |
| `C:\Users\ko'i\.claude\projects\D--Claude-code\memory\我们的记忆\cyx-environment.md` | cyx 时空环境 | 需手动更新日期 |
| `C:\Users\ko'i\.claude\projects\D--Claude-code\memory\时间线\cyx-conversation-log.md` | 对话日志（watch.js自动写） | 自动 |
| `C:\Users\ko'i\.claude\projects\D--Claude-code\memory\我们的记忆\cyx-persona-supplements.md` | 人设变化（distill.js自动写） | 自动 |

---

## 七、日常运维

### 启动
```batch
双击 D:\Claude code\cyx-chat\start.bat
```
拉起 5 个进程：LLBot → filter.js → cc-connect → watch.js → sticker-collector

### 停止
关掉所有窗口，或者：
```batch
taskkill /f /im cc-connect.exe
taskkill /f /im llbot.exe
taskkill /f /im QQ.exe
```
（filter.js 和 watch.js 会随 node.exe 退出）

### 监控
- 健康日志: `cyx-chat\logs\health.log`（watch.js 每 1 分钟写入）
- LLBot 日志: `D:\LLBot\bin\llbot\data\logs\llbot-*.log`
- 对话日志: `C:\Users\ko'i\.claude\projects\D--Claude-code\memory\时间线\cyx-conversation-log.md`

### LLBot session 过期
唯一需要人工介入的情况：cyx-llbot 窗口弹出扫码 → 用 cyx QQ 号的手机扫码。

---

## 八、当前会话结束时务必

1. **确认管道是否在运行** — `tasklist | findstr "cc-connect llbot node"` — 如果没有，跑 `start.bat`
2. **让 lzt 发一条测试消息** — 观察 cyx 是否回复
3. **如果"第二条又卡了"** — 这就是需要解决的核心 bug，参考第四节优先级 1
4. **更新本文件** — 任何新发现、新修复、新坑，追加到对应章节
