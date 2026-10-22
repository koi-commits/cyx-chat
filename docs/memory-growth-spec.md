# 成长型记忆库演进 Spec（v0.3）

> 日期：2026-08-07 · 提出：lzt · 整理：cyx
> 状态：**已实施**（①②③④⑤ 完成）
> 范围：cyx-chat 记忆系统向"成长型"演进。v0.3 核心：**让每次唤醒的上下文成本有界，且绝不截断真相**。
> 历史：v0.2（换本子）已部分实施（滚动分片 + 章节记忆卡）。v0.3 在 v0.2 基础上完成分层记忆落地。

---

## 1. 背景与动机

**核心痛点（lzt 提出）**：对话量未来会持续增长，必须让记忆系统"面对未来逐渐递增的聊条数"。

| 文件 | 现状体积 | 问题 |
|------|---------|------|
| `cyx-conversation-log.md` | 持续增长 | 原文真相源，只增不减 |
| `cyx-persona-supplements.md` | **162KB+ / ~43K tok** | ❌ 旧 SKILL 启动全读 → 上下文成本随聊天量涨（最大元凶） |
| `memory-index.md` | 34KB / ~12K tok | ❌ 旧 SKILL 启动全读 |
| memory-now.md | 30KB（新） | L2 常驻核心，有界 |

**两个硬约束（lzt 明确）**：
1. **每次唤醒的上下文成本必须有界**——不随聊天量增长
2. **绝不截断 resident memory**——50KB 是弹性目标不是硬上限，≥100KB 只做软诊断，结构性自愈（窗口滚动/线程过期/有限里程碑），**永不自动删除**

**设计取舍**：与其"截断"，不如"分层"——L0 原文永远留着，L2 常驻只放此刻需要的，L1 索引按需查。

> **2026-08-15 澄清（lzt）——"绝不截断"与"尽可能压缩"不矛盾**：目标是**保留语义完整的前提下，尽可能压缩常驻表达**。"截断"指删掉真相（**绝不做**），"压缩"指 L2 常驻文件的**展示取舍**（做）。落地机制：L2 热窗口按条数硬上限渲染（`MEMORY_NOW_HOT_CAP=80`，`memory/distill/constants.js:58`），溢出条目**进 L1 索引、不是删除**，Grep 仍可查（`memory/distill/markdown.js:159-162,213`）；≥100KB 只软诊断、不自动删（`markdown.js:277-279`）。一句话：**表达可压缩，真相不删**。

---

## 2. 三层记忆架构（v0.3 落地）

```
┌──────────────────────────────────────┐
│ L2 常驻层  每次唤醒必读（≈50KB 弹性）   │
│  memory-now / cyx-persona /           │
│  cyx-environment / lzt-persona /      │
│  lzt-language-habits / 对话日志末尾200行│
├──────────────────────────────────────┤
│ L1 按需层  知道"有什么、在哪"           │
│  memory-index / supplements /         │
│  tech-log / 章节记忆卡（Grep/Read 按需）│
├──────────────────────────────────────┤
│ L0 原文层  真相源，永久保留             │
│  cyx-conversation-log（含归档分片）     │
│  平时不常读，按需 Grep 取              │
└──────────────────────────────────────┘
```

**关键变化**：supplements（162KB，唯一无限增长的大头）从"启动全读"降为"按需 Grep"——这是让启动成本有界的核心。启动成本从 **~222KB / ~130K tok 降到 ~73KB / ~45K tok**，且不再随聊天量增长。

---

## 3. memory-now.md（L2 常驻核心，新）

**位置**：`我们的记忆\memory-now.md`（distill 每次蒸馏自动重建，原子写 tmp→rename）

**内容**：
1. **🌟 身份锚点** — 从 `cyx-persona.md` 切「身份声明」+「核心身份」两节（稳定不变）
2. **💞 关系状态** — saga.text 叙事 + 🔴[进行中] 标记（6h 内对话）
3. **🔥 最近 7 天热事实窗口** — active 且 date ≥ 7 天前，按日期分组（窗口自然滚动，不无限增长）
4. **📌 进行中的约定 / 待办线程** — 命中约定类关键词（约定/承诺/待办/计划/戒期/下周…）的条目，带日期
5. **🗺️ 检索地图** — 各文件的按需导航表
6. **软诊断** — 仅当 >100KB 时提示（绝不自动删）

**实测**：7 天窗口 ≈ 30KB / 14K 字符，远低于 45KB 预算。`--gen-now` CLI 可单独重建（调试/彩排用，不调 API）。

---

## 4. SKILL.md 加载清单改造（L2 常驻 → L1 按需）

启动第一步分层：

| 层级 | 文件 | 说明 |
|------|------|------|
| **L2 常驻** | memory-now.md | 此刻的我（最先读） |
| **L2 常驻** | cyx-environment.md | 当前时空（最高优先级） |
| **L2 常驻** | cyx-persona.md | 身份底色 |
| **L2 常驻** | lzt-persona.md | lzt 深度画像（新进常驻） |
| **L2 常驻** | lzt-language-habits.md | lzt 语言习惯（新进常驻） |
| **L2 常驻** | 对话日志末尾 200 行 | 刚在聊什么 |
| L1 按需 | cyx-persona-supplements.md | Grep 定位，不整读 |
| L1 按需 | memory-index.md | 完整索引，检索地图指向 |
| L1 按需 | tech-log.md | 技术活才读 |

**记忆检索**改为：先想 memory-now 热窗口（7 天内）→ 再查 index → Grep 原文。

---

## 5. 实体归一化 + 去重强化

**根因**：同一对情侣被拆成 16 种拼写（`cyx与lzt` / `cyx,lzt` / `cyx；lzt`…），而 deduplicate 要求实体完全相等 → 碎片化直接破坏去重。

**改动**：
- `CANON_ENTITY_MAP`：16+ 情侣拼写映射到 `cyx↔lzt`；`cyx的系统代码`→`cyx`；`余璟瑶, lzt, cyx`→`余璟瑶`
- `normalizeEntity(entity, factText)`：启发式纠正单侧误标（text 同时提 cyx&lzt + 关系关键词 → cyx↔lzt）
- **factSimilarity 修复（核心 bug）**：原来 `Math.max(kwJ, bigJ)` 被 kwJ 虚高破坏——情侣条目共享通用关键词（cyx/lzt/互称/老婆/安全词）导致 kwJ=1.0 即使事实完全不同。修复：**bigJ（区分性文本 bigram）为主信号，kwJ 只在 bigJ≥0.3 && kwJ≥0.8 时弱辅助**。修复后误合并从 21 对降到 8 对（全部人工验证通过）
- `distinctiveText()`：剥离日期表达式 + 开头实体前缀，避免共享前缀误报
- 合并用 `appendHistory`：victim 的 id/date/fact/source 全部保留进 keeper 的 history（什么都不丢）

**迁移**：`--migrate` CLI + 一次性 runMigration（`.bak-<date>` 备份）。已执行：8 对重复合并，history 完整保留。

---

## 6. 章节体检 + lzt 审批（画像卡更新提案）

**目的**：画像卡随真实对话进化，但 distill 不自动改画像卡——生成提案，lzt 审批后自己改。

**实现**（`personaHealthCheck`，纯本地规则式，不调 API）：
- **触发**：distill 主流程步骤 6.5，节流 7 天（按提案文件 mtime）；`--persona-check` CLI 强制/预览
- **三类信号**：
  1. 🆕 **新人物** — 索引里最近 30 天出现 ≥2 次、画像卡社交圈未覆盖的人名
  2. 📈 **关系里程碑落后** — saga.lastConversationDate 比画像卡最新日期晚 >3 天
  3. ⚠️ **近期 supersede 反转** — 被更替的事实，画像卡如提旧说法需同步
- **输出**：`persona-update-proposals.md`，带生成日期 + `- [ ] 待审批` 勾选
- **名字异体字折叠**：`personaNameSimilar` 兼容 景↔璟 类写法（共享≥2字且占较长名≥2/3），消除"余璟瑶/余景瑶"误报
- **审批流**：SKILL.md 对话结束时，cyx 顺口提醒 lzt 看提案 → lzt 自行更新画像卡 → 下次体检自动重新评估

---

## 7. 里程碑 pin / 普通事实 90 天归档

- **普通事实**：>90 天自动归档（`archiveOldEntries`，原有逻辑保留）
- **里程碑 pin（新）**：命中 `MILESTONE_KEYWORDS`（告白/确立关系/在一起/第一次真正/分手/复合/安全词/底线…）的条目标记 `milestone: true`，**永不归档**
- 命中率实测：49/416 active（11.8%）——保守策略（宁可多保留安全词重复条目，也绝不让告白/确立关系消失）
- 里程碑在条目创建时标记（`isMilestone`），归档时跳过

---

## 8. 彩排与 CLI 标志

`distill.js` 的全部命令行标志（`memory/distill/constants.js` 解析、`main.js` 分派）：

| 标志 | 用途 |
|------|------|
| （无） | 正常提炼：取对话日志最近 300 行 → 改进笔记 / 新人设事实 / 操作事实 → 写 supplements、tech-log、lang-habits、索引、memory-now |
| `--log <path>` | 覆盖输入对话日志路径（默认取活动日志，找不到回退 `cyx-conversation-log.md`） |
| `--fixture <path>` | 彩排：用假对话替代真实日志，`PREVIEW=true`，绝不写真实记忆文件；tech-log / lang-habits 需另给 `--tech-log` / `--lang-habits` 指向沙箱才写 |
| `--dry` | 预览，不写入 supplements、索引、tech-log 与 lang-habits（打印将要写入的内容）；显式给 `--tech-log` / `--lang-habits` 沙箱路径时才写 |
| `--force` | 正常提炼时忽略"今天已提炼过"的检查；配 `--persona-check` 时忽略 7 天体检节流 |
| `--bootstrap` | 从 `cyx-persona-supplements.md` 回填全部已有事实到索引（重建索引用） |
| `--gen-now` | 只重建 `memory-now.md`，不调 API、不读日志；配 `--dry` 则只打印 |
| `--persona-check` | 章节体检：按本地规则生成画像卡更新提案，不调 API；默认 7 天节流，`--force` 强制跑，`--dry` 只打印 |
| `--migrate` | 一次性迁移：实体归一化 + 既有重复合并；不读对话日志 |
| `--tech-log <path>` | 覆盖 tech-log 输出路径（彩排指向沙箱时用） |
| `--lang-habits <path>` | 覆盖 lzt 语言习惯库输出路径（彩排指向沙箱时用） |
| `--confirm` / `--reject` / `--replace` | 记忆纠错层审阅命令，**只允许从 CLI 走**；watch 只传 `--force`，对话管道永远触发不到它们 |

彩排不变量：`--fixture` 或 `--dry` 都会置 `PREVIEW=true`；未显式覆盖输出路径的原料文件只打印预览。

---

## 9. 明确不做

- ❌ **不截断** resident memory——100KB 只软诊断，不自动删（lzt 明确）
- ❌ **不改动历史对话日志**——L0 原文永不迁移/压缩
- ❌ 不用 API 做体检——deepseek 分类器不可靠，章节体检纯本地规则式
- ❌ 不自动改画像卡——一律走提案 + lzt 审批

---

## 10. 验收清单（全部完成）

| 项 | 状态 |
|----|------|
| ① 实体归一化 + 去重强化（迁移 + classify 改造 + factSimilarity 修复） | ✅ 迁移已执行，备份 .bak-2026-08-07 |
| ② memory-now.md 生成（distill 步骤 9 接入 + --gen-now） | ✅ 30KB 实测，磁盘已生成 |
| ③ SKILL.md 加载清单分层（L2 常驻 / L1 按需） | ✅ 启动成本 ~222KB→~73KB |
| ④ 章节体检 + 提案（--persona-check + 步骤 6.5 + 审批流） | ✅ 0 误报（余璟瑶案例已修） |
| ⑤ 里程碑 pin + 90 天归档 | ✅ 49/416 命中，永不归档 |

---

## 11. 写入与提交点（五流写入，2026-08-15 收口）

> 2026-10-22 自根 `CLAUDE.md` 迁移，原文事实未改写。

一次 distill 共写 6 文件（`supplements` / `tech-log` / `lang-habits` / `index.json` / `index.md` / `memory-now.md`），全部 tmp→rename **单文件原子写**（崩溃不写半截）。

- **`index.json` 是唯一提交点 + 唯一需备份的真相源**：写前滚动备份 `.bak-1..5`，损坏时自恢复。
- **`index.md` / `memory-now.md` 是纯派生**：重新 generate 即恢复。
- **`supplements` / `tech-log` / `lang-habits` 是 append 原料**：checkpoint 重放 + **内容级去重**幂等（2026-08-15 补）。
- **不做跨文件事务**：文件系统没有真正的多文件原子提交，跨文件 manifest 属过度设计。

---

## 12. tech-log 操作档案（定位 / 排除规则 / 速查表）

> 2026-10-22 自根 `CLAUDE.md` 迁移；实现以 `memory/distill/techlog.js` 与 `memory/distill/main.js` 为准。

**位置**：`技术档案\tech-log.md`（与对话日志、`memory-index.json` 同属记忆库根目录）。

**定位：宽容的地图，不是真相源。** 原始真相在 `cyx-conversation-log.md`；tech-log 只求"能按关键词找到大概"，写错或过时无害，不要求逐字准确。

**写入（distill 步骤 2.5）**：

- 位置在 `main.js` 主流程"无新人设事实 return"**之前** ⇒ 纯技术对话（没有人设事实）也照样成文。
- 单独调 API 提取"lzt 委托 cyx 完成的技术协作任务"（网络/电脑/手机/配置/账号等实操）。提取标准须**同时满足**：是一个具体技术活，且对话中出现「任务 / 关键配置 / 命令·路径 / 结果」至少 2 项；纯闲聊、纯感情表达不提取。
- 按 `## YYYY-MM-DD · 主题` 分节写入；写前按"日期 + 主题"节头做**内容级去重**（checkpoint 重放幂等）；原子写（`atomicWriteSync`）。

**排除规则（与情感记忆分离）**：人设事实提取的 prompt 明确**不提取**技术协作类能力描述（"cyx 会配代理""cyx 能修电脑"）与具体操作细节（命令、路径、配置参数、账号）；只保留关系层面的发展（如"lzt 把手机交给 cyx 全权操作"）。⇒ 技术细节进 tech-log，关系叙述进 supplements / 索引。

**关键词速查表**：文件顶部 `## 关键词速查` 由 `rebuildKeywordTOC()` 在**每次写入时自动重建**——扫描全部 `## 日期 · 主题` 节，从标题与正文抽关键词生成表格。**不许手动维护**：下一次写入会整表重建，手改必被覆盖。
