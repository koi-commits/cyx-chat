# cyx 系统全文件地图 + 备份清单

> 生成于 2026-08-04 · 覆盖环境/管道/记忆/画像卡/日志/配置/备份全链路
> 数据会随代码演进变化，如遇文件位置变动请以本仓库 `CLAUDE.md` 为准

---

## 一、环境与管道（进程）

| 组件 | 位置 | 端口 / 作用 |
|------|------|------------|
| **LLBot** | `D:\LLBot\bin\llbot\llbot.js` | :3001 OneBot / :3080 WebUI，qq-protocol 直连 QQ |
| **filter.js** | `D:\Claude code\cyx-chat\proxy\filter.js` | :3002 → :3001，过滤/清洗/贴纸注入 |
| **cc-connect** | `D:\nodejs\node_modules\cc-connect\run.js` | :3002 → Claude Code，消息桥接 |
| **watch.js** | `D:\Claude code\cyx-chat\memory\watch.js` | 对话监听 + 健康监控 + 自动提炼 |
| **distill.js** | `D:\Claude code\cyx-chat\memory\distill.js` | 记忆提炼器（改进笔记/索引/tech-log） |
| **sticker-collector.js** | `D:\Claude code\cyx-chat\memory\sticker-collector.js` | lzt 贴纸自动收集 |
| **启动/关闭** | `D:\Claude code\cyx-chat\start.bat` / `stop.bat` | 一键拉起/关闭 5 进程 |

## 二、配置

| 配置 | 位置 | 内容 |
|------|------|------|
| cc-connect 主配置 | `C:\Users\ko'i\.cc-connect\config.toml` | 模型 deepseek-v4-flash、ws_url、QQ 平台 |
| cc-connect **会话** | `C:\Users\ko'i\.cc-connect\sessions\cyx-chat_b2fc2b4d.json` | 2.5MB 对话上下文（换 QQ 号须删） |
| LLBot OneBot 配置 | `D:\LLBot\bin\llbot\data\config_3981196346.json` | ob11 端口 3001 |
| LLBot **登录凭证** | `D:\LLBot\bin\llbot\data\auth_token.txt` | sign 服务 auth_token |
| LLBot WebUI 凭证 | `D:\LLBot\bin\llbot\data\webui_token.txt` | WebUI JWT |
| LLBot **登录会话** | `D:\LLBot\bin\llbot\data\qq-session-3981196346.json` | quick-login 免扫码用 |
| filter API key | `D:\Claude code\cyx-chat\proxy\config.json` | DashScope（git 忽略） |
| filter 表情映射 | `D:\Claude code\cyx-chat\proxy\face-map.json` | 212 条 face ID→名称 |
| 项目 settings | `D:\Claude code\cyx-chat\.claude\settings.json` | thinking:false + 权限 |
| 全局 settings/statusline | `C:\Users\ko'i\.claude\settings.json` + `statusline.cjs` | 模型映射 + 状态栏 |

## 三、记忆 / 画像卡 / 日志（全局 memory 目录）

统一在 `C:\Users\ko'i\.claude\projects\D--Claude-code\memory\`（2026-08-06 起按分类子目录组织，并作为 Obsidian 仓库直接打开）：

| 文件 | 写入者 | 用途 |
|------|--------|------|
| **`时间线\cyx-conversation-log.md`** | watch.js 追加 | 对话原文（真相源，~1.2MB） |
| **`我们的记忆\cyx-persona.md`** | 只读 | 核心画像卡（7-24，不得改） |
| **`我们的记忆\cyx-persona-supplements.md`** | distill.js | 长期人设变化 |
| **`我们的记忆\cyx-environment.md`** | 只读 | 时空规则 |
| **`我们的记忆\memory-index.json`** | distill.js | 结构化记忆索引（原子写） |
| **`我们的记忆\memory-index.md`** | distill.js | 人类可读索引 |
| **`技术档案\tech-log.md`** | distill.js 步骤2.5 | 技术操作档案 |
| MEMORY.md / persona-card-immutability.md | 手动 | 索引 / 只读规则 |
| `技术笔记\` | 手动 | 技术笔记（写作技法库 2026-08-06 迁出 → skill `~/.claude/skills/xiaoqiang-写作/`） |

## 四、Obsidian 知识库（记忆目录本身即仓库）

2026-08-06 起：`C:\Users\ko'i\.claude\projects\D--Claude-code\memory\` **直接作为 Obsidian 仓库打开**（obsidian.json 指向该路径），不再有 `D:\knowledge git` 副本，watch.js/distill.js 的 `syncToObsidian()` 复制逻辑已删除。旧 `D:\knowledge git` 仓库保留作历史存档但不再更新。

## 五、运行日志（`D:\Claude code\cyx-chat\logs\`）

| 日志 | 作用 |
|------|------|
| `watch-stdout.log` | watch 输出（distill 触发记录） |
| `health.log` | 每 1 分钟健康心跳 |
| `filter-stdout.log` | filter 输出 |
| `sticker-stdout.log` / `cc-connect-stdout.log` / `startup.log` | 各组件日志 |
| `watch-checkpoint.json` | **关键**：断点续读 + 待提炼计数 |

LLBot 原始日志：`D:\LLBot\bin\llbot\data\logs\llbot-*.log`（按启动时间切分，watch 扫描的原料）。

## 六、进程管理 / 贴纸 / Skills

| 类型 | 位置 |
|------|------|
| PID 文件 | `memory\watch.pid`、`proxy\filter.pid`、`memory\sticker-collector.pid` |
| 启动锁 | `pids\_startup.lock`、`.cc-connect\.config.toml.lock` |
| 贴纸 | `stickers\favorites\`(48)、`from-lzt\`(3)、`hd\`(48)、`market\`(6)、`sticker-library.json` |
| Skills | `cyx-chat\.claude\skills\cyx-{qq,browser,docs,video,web}\` |
| 交接/构建 | `HANDOVER.md`、`dist2\cyx.exe`（Electron 打包） |

---

# 备份操作全景

## 🅰️ 自动备份（4 层）

| 层 | 机制 | 内容 | 频率/触发 |
|----|------|------|----------|
| **1. obsidian-git 自动备份** | 记忆目录 vault 的 Obsidian `obsidian-git` 插件 | 记忆目录全部文件 → commit `vault backup: 时间戳` → push 到 GitHub `koi-commits/cyx-memory` | 每 ~5-30 分钟自动 |
| **2. watch.js 实时同步** | ~~`syncToObsidian()`~~（2026-08-06 已删除） | 不再复制到 Obsidian（记忆目录即仓库） | — |
| **3. distill.js 写后同步** | ~~`syncToObsidian()`~~（2026-08-06 已删除） | 不再复制到 Obsidian | — |
| **4. 原子写入** | 所有写文件 `tmp → rename` | 防写一半崩溃 | watch/distill 每次写 |

## 🅱️ 手动 / 历史快照

| 备份 | 位置 | 时间 |
|------|------|------|
| 对话日志 .bak ×4 | `memory\备份\` 目录下 `cyx-conversation-log*.bak*` | 08-04 修复期间 |
| 全量快照 | `cyx-chat\memory\backup-20260803\`（code/ + data/） | 08-03 |
| 迁移前快照 | `memory\backup-20260803-pre-migration\data\` | 08-03 |
| 能力扩展备份 | `cyx-chat\.claude\backup-cyx-capabilities-20260803\` | 08-03 |
| **cyx-chat 代码仓库** | 本地 git + GitHub `koi-commits/cyx-chat` | commit 即保存 |

## ⚠️ 不备份的（注意）

- **auth_token / webui_token / qq-session**：在 LLBot data 目录，**不入 git**（敏感凭证）
- **cc-connect session**（`sessions\cyx-chat_*.json`）：不入 git，删了就丢上下文
- **LLBot 原始日志**：本地留存，不备份云端

---

**备份链路总结**：`watch 写主日志` → `watch/distill 同步 Obsidian` → `obsidian-git 自动 commit + push 云端` → 双仓库（代码 cyx-chat + 数据 hiyori-and-sakura）双层保险。
