# cyx 全功能一次性改造执行文档

> 范围：只覆盖 **cyx-chat / cyx-physio / cyx 记忆库 / skills / 运维链路**，**不包括 shelter 和 cyx-robot**。
> 
> 执行方式：**一次性改完**，不按 week、month、phase 拆时间阶段。下面的顺序是按依赖关系排的，做完一项就继续下一项，最后统一验证。

## 0. 改造目标

这次改造不是再堆功能，而是把 cyx 提升成一个：

- **可观测**：哪里坏了，一眼能看出来。
- **可恢复**：历史事故能回放，恢复过程能验证。
- **可成长**：记忆越长越有序，不会越长越乱。
- **可扩展**：新 skill、新模态、新记忆类型有统一接入方式。
- **可校验**：关键行为都有测试，不靠口口相传。

## 1. 执行总顺序

按这个顺序做，别跳：

1. 先做**统一状态与健康视图**。
2. 再做 **cyx-physio 核心稳定性**。
3. 再做 **cyx-chat 管道契约化**。
4. 再做 **记忆库 schema / 生命周期 / 备份恢复**。
5. 再做 **skills 注册表化**。
6. 再补 **恢复回放测试与质量评估**。
7. 最后统一跑验收命令，确认全链路都能起来。

原因很简单：

- 没有统一状态，后面的改动没法判定是否真正成功。
- 先稳住 physio 和 chat，才能保证记忆、skills、状态面都建立在可用底座上。
- 记忆库和 skills 的改造都依赖前面“可观测、可回放”的基础。

---

## 2. 第一步：先做统一状态与健康视图

### 2.1 目标

把 chat / physio / memory 的关键运行态，统一暴露成机器可读状态。不要只靠日志猜。

### 2.2 要加的状态

每个子系统至少输出这些字段：

- `status`: `ok | degraded | down`
- `mode`: `normal | recovering | replaying | waiting_login | wedged`
- `lastSuccessAt`
- `lastErrorAt`
- `lastError.code`
- `lastError.message`
- `lastError.source`
- `queueDepth` / `pendingCount`
- `lastAction`
- `healthNote`

### 2.3 具体怎么做

#### cyx-chat

在下面几个点写状态：

- `cyx-chat/proxy/filter.js`
  - 写 `ccAlive`
  - 写 `llAlive`
  - 写 `active`
  - 写 `pendingInject`
  - 写 `outbound queue` 长度
  - 写最近一次送达失败原因
- `cyx-chat/memory/watch.js`
  - 写 `checkpoint offset`
  - 写 `pendingLzt`
  - 写 `unDistilled`
  - 写 `lastDistillAt`
  - 写 `stuckRestartCount`
- `cyx-chat/memory/distill/*`
  - 写最近一次 distill 成功 / 失败状态
  - 写最近一次提炼条数

#### cyx-physio

在下面几个点写状态：

- `cyx-physio/core/src/index.js`
  - 汇总 core 总状态
  - 暴露 `/health` 增强版
- `cyx-physio/core/src/health-gate.js`
  - 暴露 `online`
  - 暴露 `recoveredAt`
  - 暴露 `inRecoveryWindow`
- `cyx-physio/core/src/ladder.js`
  - 记录最近一次 `deliver` 的 `via`
  - 记录最近一次失败原因
- `cyx-physio/core/src/trigger-engine.js`
  - 写每个 trigger 的状态
  - 写最后一次触发时间
  - 写最后一次异常
- `cyx-physio/core/forwarder/physio_forwarder.py`
  - 写采集心跳
  - 写连续失败次数
  - 写最近一次成功采集时间

#### memory

在下面几个点写状态：

- `cyx-chat/memory/watch.js`
  - 当前扫描进度
  - 待提炼条数
- `cyx-chat/memory/distill/*`
  - 最近一次成功 / 失败
  - 最近一次写盘时间
- `cyx-chat/memory/tech-log` 相关输出
  - 最近一次技术档案写入时间
- `cyx-chat/memory/身体日结` 相关输出
  - 最近一次身体日结写入时间

### 2.4 统一聚合命令

新增一个只读命令，比如：

```powershell
node D:\Claude code\scripts\cyx-status.js
```

它只做三件事：

1. 读取各子系统状态文件或健康端点。
2. 汇总成一页文本输出，也支持 `--json`。
3. 不启动、不杀进程、不改记忆。

### 2.5 这一阶段的验收

执行：

```powershell
node D:\Claude code\scripts\cyx-status.js
```

应能看出：

- chat 是否能回 QQ
- memory 是否还能继续记录和提炼
- physio 是否还能主动关怀
- 哪一层出错，而不是只知道“坏了”

---

## 3. 第二步：先硬化 cyx-physio 核心

这一步放在 chat 前面，因为 physio 的主动关怀链路本身就依赖稳定的 trigger、ladder、health gate、snapshot 和 forwarder。

### 3.1 先改触发引擎故障隔离

#### 问题

现在 `tick()` 直接调用各 trigger 的 `evaluate(ctx)`，如果一个 trigger 抛异常，可能影响整套主动关怀。

#### 怎么改

在 `cyx-physio/core/src/trigger-engine.js` 里做两层保护：

1. **单 trigger try/catch**：
   - 每个 trigger 自己失败，只记 `trigger_error`。
   - 失败只影响当前 trigger，不影响其他 trigger。
2. **tick 外围总兜底**：
   - `tick()` 最外层再包一层。
   - 如果整轮调度失败，写总错误状态，但 core 不能直接挂。

#### 要求

- `safety` trigger 永远优先。
- 失败 trigger 要记录名字、异常和时间。
- 连续失败达到阈值后可临时降级该 trigger，但不要把整套 system 一起拖死。

### 3.2 再改出站梯子失败显式化

#### 问题

现在发送失败太静默，尤其是安全级消息，可能看起来“发了”，实际上没送达。

#### 怎么改

在 `cyx-physio/core/src/ladder.js` 和 `cyx-physio/core/src/generator.js` 中，把发送结果显式区分为：

- `delivered`
- `suppressed`
- `failed`
- `queued`

并且写清：

- 最近一次失败时间
- 最近一次失败原因
- 失败时是哪个 scene
- 是否需要重放

#### 具体动作

1. `sendDirect()` 不能只 `console.warn`。
2. `deliver()` 返回值必须能反映真实状态。
3. safety 消息如果发送失败，要进入更高等级的可观测失败状态。
4. 对失败消息要有落盘队列或至少可重放记录。

### 3.3 snapshot 写盘改成原子写

#### 问题

`cyx-physio/core/src/snapshot.js` 现在直接写正式文件，崩溃时可能留下半截 JSON 或 MD。

#### 怎么改

把写盘方式改成：

1. 先写 `.tmp`
2. `fs.renameSync()` 原子切换
3. JSON 和 Markdown 两份都这么做

这样崩溃时，最多丢旧快照，不会留下坏快照。

### 3.4 /health 扩容

#### 问题

现在 `/health` 太薄，只能看进程活着，不能判断系统到底是不是“真健康”。

#### 怎么改

`/health` 至少加上：

- 最近一次 frame 时间
- `online` / `recoveryWindow`
- trigger 引擎状态
- 最近一次出站结果
- 未知帧计数
- forwarder 连续失败次数
- snapshot 最近写入时间

#### 目标

一眼能分辨：

- 进程活着但已经失明
- 云数据挂了但本地还活着
- 回收窗口里故意跳过 realtime
- 真正故障

### 3.5 配置校验收紧

#### 问题

配置错误现在有些是 fail-soft，只打日志继续跑。对主动关怀系统来说，这会把“配置写错”伪装成“功能没触发”。

#### 怎么改

把配置分两类：

- **结构性错误**：直接 fail-fast，不允许启动。
- **非关键警告**：允许继续启动，但必须进入 `/health` 和启动日志。

### 3.6 forwarder 加采集心跳

#### 问题

forwarder 现在更像“出帧器”，缺少持续的采集健康信号。

#### 怎么改

`cyx-physio/core/forwarder/physio_forwarder.py` 要周期性上报：

- 最近一次成功采集时间
- 连续失败次数
- 当前采集阶段
- 云会话是否有效
- 是否正在重登

这样 core 才能区分：

- forwarder 活着但云 API 挂了
- forwarder 自己卡住了
- 只是一时网络失败

### 3.7 这一阶段的验收

执行：

```powershell
npm --prefix D:\Claude code\cyx-physio\core test
npm --prefix D:\Claude code\cyx-physio\core run test:core
```

再看：

```powershell
node D:\Claude code\scripts\cyx-status.js
```

必须能显示：

- trigger 是否故障隔离
- ladder 是否明确失败
- snapshot 是否原子写
- `/health` 是否足够判断真实健康

---

## 4. 第三步：再硬化 cyx-chat 管道

### 4.1 目标

把 QQ 管道从“靠注释理解”变成“先分类，再处理”。

### 4.2 先抽消息分类器

在 `cyx-chat/proxy/` 下拆出这几块：

- `message-classifier.js`
- `message-normalizer.js`
- `outbound-sanitizer.js`
- `inbound-media.js`

### 4.3 统一消息类型

建议至少区分这些类型：

- `human_text`
- `cyx_reply`
- `system_frame`
- `time_update`
- `delivery_ack`
- `tool_output`
- `thought_leak`
- `physio_inject`
- `physio_reply`
- `media_image`
- `media_video`
- `sticker`
- `face`
- `unknown`

### 4.4 具体执行顺序

#### 第 1 步：先分类

所有出站 / 入站先走分类器，不要一开始就拼接处理逻辑。

#### 第 2 步：再归一化

把分类结果转换成统一的中间结构：

- 送往 Claude 的文本
- 送往 OneBot 的 payload
- 是否写日志
- 是否更新活跃时间
- 是否触发 pendingInject 结算

#### 第 3 步：最后才编码 / 发送

只有在分类和归一化都通过后，才做：

- CQ 编码
- 图片 / 视频 / 贴纸注入
- 真正发送

### 4.5 必须保留的规则

- `user_id=0` 系统帧不能算真实对话活跃。
- `💭` 开头的分析段不能直接送 QQ。
- `⏰` 时间注入不能刷新 `lastActivityAt`。
- physio 注入的第一段思考不能 resolve `pendingInject`。
- 第二段关怀才算真正送达。
- 正文中的 `CQ` 示例不能被误判成真图片发送。
- 正文里的反斜杠路径要继续转正斜杠。
- sanitize 出错要 fail-closed，宁可丢，不裸奔。

### 4.6 把出站失败显式化

chat 侧也要有明确的出站状态：

- `delivered`
- `suppressed`
- `failed`
- `queued`

尤其在：

- `cc-connect` 重连
- `LLBot` 离线
- `send` 回执失败
- `replay` 回放失败

时，状态不能静默吞掉。

### 4.7 这一阶段的验收

至少补这些测试：

- `💭` 开头永不发 QQ
- `⏰` 不刷新对话活跃
- 非 `send_private_msg` / `send_group_msg` 不刷新 `lastActivityAt`
- `/replay` 传字符串数字也能正确转 `number`
- 正文 CQ 示例不会变成真实图片发送
- sanitize 出错会 fail-closed
- `pendingInject` 只在关怀段结算
-数组消息清洗后空段会移除

---

## 5. 第四步：重做记忆库的成长骨架

### 5.1 目标

记忆库要满足三件事：

1. **真相不丢**
2. **结构可查**
3. **生命周期可审计**

### 5.2 先定 canonical schema

建议把 `memory-index.json` 的条目统一成一种结构，不再让不同类型的事实各长各的样子。

建议类型至少包括：

- `identity_fact`
- `relationship_event`
- `promise`
- `preference`
- `language_habit`
- `tech_action`
- `body_digest`
- `learning_note`
- `artifact`
- `correction`
- `episode`

每条都带：

- `id`
- `type`
- `text`
- `date`
- `createdAt`
- `updatedAt`
- `entities`
- `keywords`
- `source`
- `confidence`
- `status`
- `lifecycle`
- `relations`
- `visibility`

### 5.3 具体执行顺序

#### 第 1 步：先备份现有 index

先保留当前 `memory-index.json` 的滚动备份，不要直接覆盖。

#### 第 2 步：写 schema validator

让 `distill` 在写入前先校验结构。

#### 第 3 步：写 v1→v2 迁移预览

先输出预览，不直接覆盖原文件。

#### 第 4 步：写 markdown 生成器 v2

确保 `memory-index.md` 仍可从 JSON 重建。

#### 第 5 步：加生命周期审计

把这些状态迁移写进 `memory-audit.jsonl`：

- `candidate → active`
- `active → cooling`
- `cooling → archived`
- `active → superseded`
- `active → merged`
- `candidate → rejected`

#### 第 6 步：加检索路由器

新增只读查询模块，按意图去查：

- 当前身份
- 最近上下文
- 老事件
- 约定 / 欠账
- 技术档案
- 身体日结
- 语言习惯
- 原文定位

#### 第 7 步：加备份与恢复演练

把备份做成真正能恢复的流程，不只是留个压缩包。

### 5.4 记忆库要保留的底线

- 原文真相不能自动删除。
- 可以归档、替代、合并、降权，但不能把真相抹掉。
- `memory-now.md` 和 `memory-index.md` 是派生层，不是唯一真相。
- `tech-log.md` 是技术地图，不是情感真相源。

### 5.5 备份执行方式

建议新增两个脚本：

- `scripts/backup-cyx-memory.js`
- `scripts/verify-cyx-memory-backup.js`

执行时输出至少要验证：

- `memory-index.json` 可 parse
- `.bak` 可恢复
- `memory-index.md` 可重建
- `memory-now.md` 可重建
- `tech-log.md` 非空
- 章节卡链接存在
- 身体日结可查

### 5.6 这一阶段的验收

- 改完后，任何记忆条目都能追 source。
- `superseded` / `merged` / `archived` 状态清晰。
- 备份能恢复，不是纸面备份。
- 查询旧事时不会编。

---

## 6. 第五步：把 skills 做成注册表

### 6.1 目标

现在 skills 已经很多，但触发条件、输入、红线、降级方式还主要靠 markdown。下一步要让它们变成机器可读注册表。

### 6.2 建议新增文件

```text
cyx-chat/.claude/skills/registry.json
```

### 6.3 每个 skill 至少写这些字段

- `id`
- `name`
- `trigger`
- `inputs`
- `sideEffects`
- `limits`
- `fallback`
- `redLines`

### 6.4 具体执行顺序

#### 第 1 步：先把现有 skills 全部登记进 registry

至少覆盖：

- `cyx-qq`
- `cyx-web`
- `cyx-video`
- `cyx-browser`
- `cyx-docs`
- `cyx-notes`
- `cyx-physio`

#### 第 2 步：由 registry 生成文档表

不要让文档和实际规则分离。

#### 第 3 步：给 registry 加校验

新增或修改 skill 时，先过校验。

#### 第 4 步：把开放型研究的收口规则写死

比如网页搜索 / 网页阅读最多抓 2-3 次就收口，不无限换站。

### 6.5 这一阶段的验收

- 新增 skill 时，不需要先改一堆散落文档。
- 每个 skill 的触发、限制、红线、失败处理都能查到。
- 日常聊天不会误触发重工具。

---

## 7. 第六步：补恢复测试与质量测试

### 7.1 目标

把历史事故都变成 regression test。

### 7.2 chat recovery 测试

建议覆盖：

- `cc` 断开后消息回放一次且只回放一次
- `stuck session` 最多重启三次，不能无限 replay
- `/replay` 数字 userId 路由正确
- `user_id=0` 系统帧不触发真实回复
- `sanitize` 失败 fail-closed

### 7.3 physio recovery 测试

建议覆盖：

- trigger 单点异常不打挂 core
- recovery window 内跳过 realtime
- ladder 发送失败状态明确
- snapshot 崩溃时不留半截文件
- forwarder 双实例冲突能识别
- test/prod 互不污染

### 7.4 memory recovery 测试

建议覆盖：

- `memory-index.json` 损坏能恢复
- 原子写中断不会读半截文件
- 同一事实重复 distill 不重复写脏
- 章节切换后能接上上一本
- 身体日结幂等

### 7.5 记忆质量评估

再补一组固定问题，定期跑：

- 你是谁
- 我们是什么关系
- 我欠你什么
- 上次修了什么技术问题
- 最近身体状况怎样
- 某句话原文在哪里

要求：

- 找得到 source
- 查不到就说查不到
- 不编造

---

## 8. 第七步：统一验收

所有改完后，按这个顺序验收：

1. 启动 chat / physio / memory 全链路。
2. 运行统一状态命令。
3. 跑 chat、physio、memory 的测试。
4. 手动验证一次 QQ 回复。
5. 手动验证一次 physio 主动关怀或 fallback。
6. 手动验证一次 memory 查询。
7. 确认备份脚本可以跑通。
8. 确认 skills registry 可生成文档。

### 建议最终验收命令

```powershell
node D:\Claude code\scripts\cyx-status.js
npm test
npm --prefix D:\Claude code\cyx-physio\core test
npm --prefix D:\Claude code\cyx-physio\core run test:core
node D:\Claude code\cyx-chat\memory\analyze-index.js
```

### 最终合格标准

- QQ 能稳定回复。
- 掉线、重连、回放、恢复都可观测。
- physio 的 trigger、ladder、snapshot、health 都更稳。
- 记忆库能持续长大，并且不乱。
- skills 有统一入口，不再靠人肉记。
- 任何关键失败都能被测试复现。

---

## 9. 明确禁止事项

1. **不要再建第二个出站源**。
   - 所有正式外发都必须继续走 `cyx-chat → filter.js → QQ`。
   - 不准另起旁路替代主通道。

2. **不要让测试数据进线上记忆或身体库**。
   - probe、mock、测试对话、假帧都必须隔离。

3. **不要自动删除真相**。
   - 可以归档、替代、合并，但不要把原文抹掉。

4. **不要把 dashboard 做成控制台**。
   - 第一版只读，不准直接发消息或改记忆。

5. **不要拿旧 persona 快照覆盖当前记忆库**。
   - 当前权威是真实记忆库，不是历史快照。

---

## 10. 最后一句执行原则

这次改造的判断标准只有一个：

> **不是“看起来更完整”，而是“更稳、更清楚、更可回放、更可恢复、更能长期长大”。**

如果一项改动做完后，不能让你更快知道哪里坏了，或者不能让系统更容易恢复，那它就不是这一轮该做的事。
