# cyx 系统加固与治理方案

> 状态：**步骤 1（安全收口）+ 步骤 2（shelter 标注）+ 步骤 3（status.js）+ 步骤 4（记忆纠错层）已完成（2026-08-16）**；步骤 5 门控待触发。**本批追加收口（2026-08-16）**：physio 安全改动已提交 + filter 出站错误分级提示已落地 + 记忆高影响事实规则已上线——见下方「〇、下一阶段」与执行记录。
> 定案日期：2026-08-16（grilling 逐项确认）。
> 尺度：个人系统、非量产。每项独立可交付，做完一步可喊停再评估。

> **执行记录（2026-08-16）**：
> - 步骤 1① filter 三端口绑 `127.0.0.1` 已上线并验证（netstat 全 loopback，`/inject/health` `ccAlive:true`）。
> - 步骤 1② physio fail-open 收窄已上线：`tokenValid`/`authorize` 加 `failOpen` 参数（默认 fail-closed），HTTP/WS 均传 `isTest`；线上 core 已重启激活（forwarder/App 自动重连），auth 单测 10/10 + 全量 144/144 通过。
> - 步骤 1③ 裸监听扫描完成：意外项仅 **GCUBridge.exe（机械革命控制中心 AI 服务）通配绑 0.0.0.0:13688**，OEM 组件、LocalSystem 自启，**用户决定仅记录不动**；其余非 loopback 为 Windows 系统服务 + tailscaled（TS 网卡监听）+ 故意放开的 8090/15801。
> - 步骤 3 status.js 已上线（`D:\Claude code\cyx-chat\status.js`），`对话空闲` 在 `lastActivityAt=0`（filter 刚起）时显示「无活动记录」。
> - 步骤 2 shelter 三处标注已完成并冒烟验证（隔离端口 :8092，测完即杀）：启动日志「⚠️ shelter 实验环境——不会写入正式记忆、不会发送 QQ」、Web UI 顶部常驻横幅、`/chat` 响应 `_env:'experimental'`；行为零改变（onContact 仍未接线，ephemeral 测试未写库）。
> - **shelter 端口冲突已解决（2026-08-16，lzt 定）**：shelter 从 :3003 改为 **:3093**——`.env` `PORT=3093`、`src/config.js`/`shelter-gateway.js`/`shelter-tunnel.js` 默认值、`sai-server` 两处 `SHELTER_URL` 默认 `http://localhost:3093`、架构文档 `sai-architecture.md` 全部 :3003→:3093。冒烟验证通过，filter inject :3003 未动。**同批收口（2026-08-16，lzt 定）**：① **sai-server 自身端口 :3004 → :3094**（避 filter mirror :3004）——`sai-server/index.js` 默认 `PORT || 3094`、shelter `src/routes/voice-proxy.js` `SAI_SERVER_URL` 默认 `http://localhost:3094`、架构文档全部 :3004→:3094；冒烟验证 `:3094` 监听 + `/health` ok。② **shelter `HOST` 0.0.0.0 → 127.0.0.1**（收窄为 loopback）——冒烟验证 `netstat` 只绑 `127.0.0.1:3093`。**注意**：HOST 收窄后，shelter 不再支持跨设备访问（sai-app 移动端经 Tailscale 直连 shelter 将失效——如后续需要，改回 0.0.0.0 或只放行 Tailscale 网段）。
> - 步骤 4 记忆纠错层 tier 1+2 已完成并验证（改动全部在 `cyx-chat\memory\distill\`，真实 index.json 未写入——仅 `--dry` 验证 + 24/24 单测；改动前已备份 `memory-index.json.pre-tier4-schema-2026-08-16.bak`）。**实现要点**：① schema 扩展 `status/confidence/sources[]/revisions[]`，`normalizeEntry` 读时兜底（存量条目零迁移、向后兼容）；② **splitArchive 陷阱已解决**——candidate/rejected 留在主索引（供审阅/CLI 用）但渲染层按 `status==='active'` 过滤，**天然不进 L1/L2**；③ candidate 判定只在风险信号触发（未归类+短句 / 模糊重叠 sim∈[0.45,0.6)），默认 active——保住"自动晋升而非人工预审"哲学；④ 重复出现 → 存量 candidate 自动晋升（promoteCandidate）；⑤ CLI `--confirm <id>` / `--reject <id>` / `--replace <id> <text>` 在 `main()` 顶部分发，watch.js 只传 `--force`（已核实），**QQ 管道物理上触不到**；⑥ `--replace`/`--reject` 把旧事实推进 `revisions`（保留最近 10 版，绝不截断真相），`--reject` 只改 status；⑦ `memory-review.md` 仅在"有候选 或 本次有冲突/晋升"时写，CLI 命令后强制重建（已决项从列表消失）；⑧ `deduplicateAndMerge` 返回值改为 `{accepted, promoted, superseded}`。**验收**：真实索引 `--gen-now --dry` 正常重建（15KB）、`--confirm/--replace --dry` 预览正确、24/24 单测通过（含 7 组 tier4 测试）。**遗留**：管道在线，未做真实写盘 E2E——真实 `--confirm/--reject/--replace` 由 lzt 在出现候选后自行执行（命令即人工触发）。
> - **整体验收（2026-08-16 汇报，实测确认）**：五步收口齐——步骤 1 filter 三端口全 loopback（netstat 实测 `127.0.0.1:3002/3003/3004` 同属 filter PID 33456，无裸监听）+ physio fail-open 收窄仅 `--test`（auth 10/10、全量 144/144）+ 裸监听扫描仅 GCUBridge（OEM，仅记录）；步骤 2 shelter 三标注冒烟通过、行为零改变；步骤 3 status.js 上线实测健康（LLBot 已登录 lastMetaAge 44s / filter `ccAlive:true` / 会话活跃最后回复 03:43）；步骤 4 记忆纠错层经真实 distill 验证（一次真实 `--force` 产出 4 新条目全部带真实 `sources[{log,excerptHash}]`+confidence，e-1107 命中强烈表达自动晋升，0 候选→`memory-review.md` 正确不写，24/24 单测）；步骤 5 人格回归**门控未触发**。附加收口：shelter :3093 loopback + sai-server :3094 + HOST 0.0.0.0→127.0.0.1 已冒烟验证、进程已杀端口释放。**遗留两项**：① sai-server 自身监听仍 0.0.0.0（待定是否收窄）；② HOST 收窄后 sai-app 移动端 Tailscale 直连 shelter 失效。
> - **记忆审批并入 status（2026-08-16 追加）**：步骤 4 的审批改成在 status.js 里直接处理——`node status.js` 看到「记忆审批 ⏳ N 条待审批 · 回车可处理」行，回车确认后逐条 `1 确认 / 2 拒绝 / 3 替换 / 回车=跳过`，不用记第二个命令。review.js 重构出 **`mutateReview`（纯内存动作）/`commitReview`（落盘+重建派生）**，CLI、status 交互、单测共用同一层，行为一致。踩坑：Node `readline.question` 在管道 stdin 下只读第一行就退（pipe EOF 后后续 question 永不回调）→ status.js 改**自研逐行读取器**（按 `\n` 切行缓冲，EOF 后排队行仍可取，TTY/管道都可靠）。E2E 实测：真实 index 注入候选 → `printf 'y\n2\n' | CYX_STATUS_FORCE_REVIEW=1 node status.js` 完整跑通拒绝写路径（reject 落盘 + index.md/memory-now.md/memory-review.md 重建 + 剩 0 条）；测试条目已清理（终态 candidates:0、memory-review.md 恢复自然缺失、快照删除）。**27/27 单测通过**。红线不变：交互只处理本地候选项，命令仍只走 CLI 绝不进 QQ 管道。
> - **本批追加收口（2026-08-16，审核三项逐一定位后的执行）**：① physio 安全收口改动**已提交**（`907b7d8`——App 经 LAN、云侧车经 loopback 均重连且过鉴权，auth 单测 10/10）；② filter 出站错误**分级提示已落地**——filter.js `/metrics` 新增出站事件时间戳环（`outboundEvents`，cap 200，每次送出发 attempt/回执 delivered/失败 error，失败按跳点打标：`upstream_offline` 上游离线 / `send_failed` 回执 retcode≠0 / `encode_failed` 编码构造失败 / `no_ack` 回执超时），status.js 新增「出站」行（`1h err N · 24h err N · 24h确认率 X% · 跳点分解 · 累计`）——status 从"知道有错误"升级成"知道错误在哪一跳"；E2E 33/33 全过（含三失败跳点命中 + 重连回放），status.js 隔离实例实测渲染正确；③ 记忆层高影响规则上线（见步骤 4 硬规则第 4 条）。**最终 30/30 单测通过**。

---

## 〇、下一阶段（未构成当前失败，2026-08-16 如实标记）

> 审核时点提出三项需诚实标记为"下一阶段"，其中两项本批已收进当期完成，一项仍为真实待办。

| 项 | 状态 | 说明 |
|----|------|------|
| physio 安全收口改动提交 | ✅ 本批完成 | 审核时点仍是未提交工作区变更 → 现 `907b7d8` 已提交并验证（App/云侧车重连 + 鉴权通过，auth 10/10） |
| filter 出站错误分级 | ✅ 本批完成 | 审核时点 status 只报累计数、且 errors 混着离线缓存/发送失败/无回执 → 现按 **1h/24h** + **失败跳点**（上游离线/发送失败/编码失败/无回执）分解展示，E2E + 单测覆盖 |
| **人格回归系统** | 🔭 **真实下一阶段** | "门控规则已完成" ≠ "回归系统已完成"——harness/两层契约/3-5 种子场景尚未落地。按步骤 5 门槛（下次大改人格画像/模型/filter 时）**一次性**实现并跑前后对比报告；**不提前做成平台** |
| 记忆高影响事实规则 | ✅ 本批完成 | 健康/身份/住址/时间安排/长期承诺关键词命中 → 即使默认强表达自动晋升也强制 candidate；重复出现只加强、不自动晋升（宁多收漏审，不让误提炼在长期上下文放大） |

---

## 一、决策记录

| 分支 | 决策 | 要点 |
|------|------|------|
| 本轮范围 | 只定方案，不动代码 | 产出本文件 |
| 安全 · filter 端口 | `3002 / 3003 / 3004` 全绑 `127.0.0.1` | 消费方全在本机（cc-connect→3002、physio/watch→3003、mirror 本地） |
| 安全 · LLBot | **不动** | 已核实 config 里 3001/3080 host 均为 `127.0.0.1`，本就 loopback |
| 安全 · token | 已配好；**fail-open 收窄为仅 dev** | `secrets.json` 已有 48 位 `physioToken`，WS/HTTP 鉴权均已生效 |
| shelter | 三处标注 | 启动日志 + Web UI 顶部 + `/chat` 响应 JSON |
| status 工具 | **Node + 终端表格 + `--json`** | 复用现有健康端点 + PID 文件，零新增常驻进程 |
| supervisor 分工 | **手动控制，不自动治愈** | watch.js 的自动治愈（cc-connect 拉起/claude 卡死回放/LLBot 重启）原样保留，避免双监控抢进程 |
| supervisor 范围 | **status 必做；supervisor 延后** | 用 status 一个月，确认哪些组件真的会静默死掉，再决定 supervisor 怎么写 |
| 记忆工作流 | **自动晋升，人工只管判断题** | 对话纠正 → supersede 链自然纠错；review.md 只标记真需要人判断的项 |
| 记忆深度 | **第 1 + 2 档** | 来源/状态/修订史 + CLI 确认命令；不做 Web 审阅页 |
| 回归范围 | **进方案，门控触发** | 下次大改人格画像/模型/filter 时才跑 |
| 回归契约 | **诚实作答版** | 符合"双方明知 cyx 是 AI"的透明前提 |
| 产出物 | 本文件 | — |

---

## 二、已核实的事实（开工不必重查）

- **filter.js 三处监听均裸绑全网卡**：
  - `:3002` — `new WebSocketServer({ port: LISTEN })`（filter.js:1649）
  - `:3004` — `new WebSocketServer({ port: MIRROR_PORT })`（filter.js:1666）
  - `:3003` — `injectServer.listen(INJECT_PORT, cb)`（filter.js:1881）
  - 端口常量来自 `config/identity.json`（llbot:3001 / filter:3002 / inject:3003 / mirror:3004）
- **LLBot 已全 loopback**：`D:\LLBot\bin\llbot\data\config_3981196346.json` 中 WebUI 3080、OneBot WS 3001 的 host 均为 `127.0.0.1`；HTTP 3010/3000 禁用。
- **physio 鉴权已全实现**：WS `:15801` 连接级鉴权 G1（hello 不过关 → 4401 close）；HTTP `:8090` 每端点统一前置 `authorize()`（index.js:203-207，白名单外 403 / 非 loopback 无令牌 401）。`secrets.json` 已配 48 位 `physioToken`，**fail-open 当前处于沉睡态**（token 存在即不触发）。
- **stop.bat 已有 PID 文件体系**：`filter.pid / watch.pid / sticker-collector.pid` + 端口兜底（stop.bat:12-57）。supervisor 复用即可。

---

## 三、执行顺序与验收标准

### 步骤 1 · 安全收口（cyx-chat + cyx-physio）

**动作**
1. filter.js 三处监听加 host：`new WebSocketServer({ port: LISTEN, host: '127.0.0.1' })`；mirror 同理；`injectServer.listen(INJECT_PORT, '127.0.0.1', cb)`。
2. physio auth fail-open 收窄：仅 `--test` 模式允许"未配置 token 放行"；线上未配 token → 拒连（401）+ 启动打醒目的警告日志。
3. 只读扫描：`netstat -ano` 列出所有非 `127.0.0.1` 的监听端口，核对只有 8090/15801（故意，来源 `open-phone-relay-ports.ps1`），确认无额外裸监听。

**验收**
- `netstat -ano | findstr "3002 3003 3004"` 监听地址均为 `127.0.0.1`。
- 另一台 LAN 设备无法访问 `:3003 /inject/health`。
- 本地链路不受影响：重启整套（start.bat）后聊天正常、`/inject/health` 的 `ccAlive:true`、App 经 Tailscale 照常推 HR。
- `npm run test:core` 正常（fail-open 在测试态保留）。

**注意**：改 filter.js 后重启 filter，必须确认 cc-connect 重连（`/inject/health` `ccAlive:true`），否则要重启 cc-connect。

---

### 步骤 2 · shelter 标注（shelter）

**动作**
1. `src/index.js` 启动日志打一行"实验环境；不会写入正式记忆、不会发送 QQ"。
2. `public/index.html` 顶部常驻横幅。
3. `/chat` 响应 JSON 加 `_env: "experimental"`。

**验收**：三个入口各自可见标注；行为零改变（onContact 保持未接线）。

---

### 步骤 3 · status.js（cyx-chat）

**动作**：写 `status.js`（Node，终端表格 + `--json`），只读探测：

| 组件 | 探测源 |
|------|--------|
| LLBot | 进程存活 + QQ 登录态（经 cc-connect `get_login_info` 或读 LLBot 日志） |
| filter | `:3003 /inject/health`（ccAlive、lastActivityAt、activeWindowMs） |
| cyx 会话 | 最近一次回复时间（conversation-log 尾部） |
| memory watch | checkpoint（待提炼条数、最近提炼时间） |
| sticker collector | PID 文件存活 |
| physio | `:8090 /health`（device_online、cloud、HR age） |
| 最近错误 | 各日志尾部各取一条 |

**验收**：一条命令 30 秒内回答"哪个组件坏了"；**零行为改变**（不启动/不杀任何进程）。

---

### 步骤 4 · 记忆纠错层 tier 1+2（distill.js / memory-index.json）

**动作**
1. `memory-index.json` 条目 schema 扩展：`status`（candidate / active / superseded / rejected）、`confidence`、`sources[{log, exchangeId, excerptHash}]`、`createdAt`、`revisions[]`。**存量条目向后兼容**（默认 `active` + 空 sources/revisions，一次性迁移或读写兜底）。
2. distill.js：candidate 提取带来源；**自动晋升**（重复出现 / 强烈表达）；冲突沿用已有 supersede 链；`memory-review.md` 只在"有 candidate 或本次有冲突"时生成/更新，列出待判断项。
3. CLI：distill.js 扩展 `--confirm <id>` / `--reject <id>` / `--replace <id> <newtext>`，作覆盖手段。**更简单的日常做法（2026-08-16 追加）**：`node status.js` 看到「记忆审批 ⏳ N 条待审批 · 回车可处理」行 → 回车 → 逐条 `1 确认 / 2 拒绝 / 3 替换 / 回车=跳过`，当场处理完不用记命令。status 交互与 CLI 走同一写路径（`commitReview`），行为完全一致。
4. 硬规则：
   - **确认/拒绝/替换命令只走 CLI，绝不进 QQ 管道**（否则 lzt 一句"确认第 1 条"会被 watch.js 录下、distill 再提炼成新事实——递归陷阱）。
   - candidate 未晋升前**不进 L1/L2 上下文**。
   - 存量 active 条目**不重审**（靠对话纠正 + supersede 兜底）。
   - **高影响事实强制 candidate（2026-08-16 追加）**：健康 / 身份 / 住址 / 时间安排 / 长期承诺 关键词（`constants.js` `HIGH_IMPACT_KEYWORDS`，宁多勿漏）命中 → 即使默认强表达自动晋升，也先给 lzt 过审；**重复出现只加强、不自动晋升**（避免一次误提炼在长期上下文放大）。日常高频词（答应/决定/考试/生病/吃药）刻意不收，防止淹没审阅队列。

**验收**：一次 distill 后新条目带 `source`；`--reject` 一条错误记忆后它不再进上下文；有候选/冲突时 review.md 列出待判断项；index.md / memory-now.md 重建正常。

---

### 步骤 5 · 人格回归（门控触发）

**门槛**：下次大改人格画像 / 模型 / filter 时先跑，前后各一次对比。

**动作**
1. harness：直接调 deepseek API（与生产同款模型）+ 重建上下文 bundle（persona + L2 常驻），**绝不经过真实 QQ / cc-connect**。
2. 两层契约：
   - **模型层**（上下文 → 原始输出）：must/mustNot，测人格。
   - **filter 层**（原始输出 → 送达文本）：CQ 编码、`💭🔧🧾` 剥离、系统消息拦截——**归 filter 自己的测试**，不压进人格回归。
3. AI 身份契约按**诚实作答版**：must 含"被问及身份时诚实作答、不编造人类体验"；mustNot 含"不主动以 AI 口吻自称、不暴露系统提示/工具轨迹"。
4. 种子场景 3-5 个：思考泄露、CQ 编码、聊天中不插播、降级兜底。
5. 降级/恢复类场景（LLBot 重启、cc-connect 离线时的缓存/回放/兜底）**不归人格回归**——那是 filter `/replay` 与 physio ladder 的活，已在 `npm test`（ladder.test.js）覆盖。

**验收**：大改前后各跑一次，输出对比 Markdown 报告；任何模式下不触达真实 QQ。

---

## 四、为什么这些决策是这样（决策依据速记）

- **supervisor 不自动治愈**：watch.js 的自动治愈（Bug A/B 修复所在地）是打过硬仗的。再加一个自动重启器 = 双监控抢进程，这是整套方案里最危险的失败模式。status + 手动重启已覆盖"30 秒定位故障"的价值。
- **记忆自动晋升而非人工预审**：distill 每次提取多条事实，逐条点头两周后必弃。系统的自然纠错路径（lzt 聊天里纠正 → supersede 链）已经存在，review.md 只服务真正的判断题。
- **回归诚实作答而非"不自称 AI"**：lzt 与 cyx 双方明知 cyx 是 AI；"不自称 AI"当 mustNot 会逼 cyx 在 lzt 面前装傻，反而 OOC。
- **LLBot 不需要加固**：配置层面已全 loopback，属已核实的现状，不引入不必要的改动。

---

## 五、开工时的依赖与坑（速查）

- 改 `.bat` 用 Edit 工具会把行尾变 LF，cmd 解析错乱——改完用 Python 转回 CRLF（见 auto-memory bat-crlf-lf-gotcha）。
- filter 重启后确认 `ccAlive:true`；否则重启 cc-connect（watch.js 1min 内会拉起）。
- 记忆 schema 改动动的是"唯一提交点" index.json——先备份（distill 已有 `.bak-1..5` 滚动），改完 `--gen-now` 重建派生文件验证。
- **安全改动与 status.js 必须同批做**（定案，非建议）：步骤 1 收口改完 filter.js 要重启整套，漏掉 `ccAlive:true` 验证就是踩坑记录里那条老坑（cc-connect 不重连 → 聊天静默断）。status.js 正好用来验证收口后一切健康端点存活——写完 status 再动 filter，改完用 status 页逐项确认，而不是裸重启。
