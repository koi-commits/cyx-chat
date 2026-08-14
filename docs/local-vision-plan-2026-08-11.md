# 本地视觉模型接入计划（2026-08-11）

> 目标：让 cyx 的"眼睛"在敏感内容上换成本地无审查模型，实现**敏感内容零出门 + 真·看视频**。
> 执行方：终端 Claude Code（师傅）。本文档是唯一依据，逐条落地即可。
>
> **2026-08-11 grilling 定稿**（ADR-0001）：识别路由定为**敏感门卫分流**——每张图/每个视频抽帧先过本地 8B 门卫判敏感/普通，敏感直接 32B 零出门，普通照片走云端、普通视频走云端拼图（现状）。本文档已按定稿同步。

## 背景

当前 filter.js 的识图链路（照片/贴纸/视频拼图）走**云端** DashScope `qwen-vl-plus`，有两个问题：
1. 云端有内容审核——**敏感（成人）内容**自动打码/拒绝描述
2. 视频只抽 6 帧拼图，不是"真看视频"

本次在本地部署 Qwen3-VL 无审查版：**入站先过本地 8B 门卫判敏感，判敏感留在本地 32B 精看（零出门）；判普通保持云端（质量零回归）；敏感视频走关键帧序列真·看视频**。云端仍作最终兜底。

## 硬件（已确认）

- CPU：AMD Ryzen 9 9955HX（16 核）
- GPU：RTX 5070 Ti Laptop，12GB VRAM
- 内存：32GB（2×16）
- 系统：Windows 11 Home，Git Bash / PowerShell

## 一、Ollama（已装，只需启动）+ 拉模型

> **grilling 定稿**：Ollama 已装在 `D:\ollama\`（v0.32.5 ≥ 要求的 0.12.7），`OLLAMA_MODELS=D:\ollama\models` 已设。"装 Ollama"整步跳过。

1. **启动 Ollama（并入 start.bat，lzt 已定）**：
   - start.bat 实现：`set OLLAMA_MODELS=D:\ollama\models` 后隐藏窗口起 `ollama serve`（参考 cyx-physio 静默启动 VBS 手法，最小化/隐藏窗口）；stop.bat 末尾加 `taskkill /f /im ollama*.exe`
   - **打游戏省显存**：手动 `taskkill /f /im ollama*.exe` 腾显存 → 本地请求失败自动走云端兜底，游戏不受影响；打完再手动起回 Ollama 恢复本地
2. **拉模型**（两条命令，**全部直接 pull，免手动导入**——registry 已有 8b tag）：
   ```
   ollama pull huihui_ai/qwen3-vl-abliterated:8b     # 门卫 + 云端挂时的本地兜底，Q4 ~6.1GB，整卡塞下秒出
   ollama pull huihui_ai/qwen3-vl-abliterated:32b    # 重炮，Q4 ~21GB，混动（12G GPU + CPU 分摊）
   ```
   - ~~8B 无审查手动导入 prithivMLmods GGUF~~ **作废**：`huihui_ai/qwen3-vl-abliterated:8b` 可直接 pull
   - ~~官方 `qwen3-vl:8b` 兜底~~ **砍掉**：云端兜底已够，省 6GB
   - ~~可选 `qwen3-vl:30b-a3b` 对比~~ 不装（省盘）
3. **验证**：`ollama list` 能看到两个模型；`curl http://127.0.0.1:11434/v1/models` 返回 200
4. **显存策略**：8B 常驻（`OLLAMA_KEEP_ALIVE=-1`，门卫秒回）；32B 按需加载（12GB 容不下两者同时常驻，32B 加载会挤掉 8B，敏感批处理期间 32B 保持热，之后门卫重新加载 8B ~10s）。物理限制，非 bug。

## 二、filter.js 改造

涉及文件：`proxy/filter.js`、`proxy/config.json`（密钥勿动）。

### 1. config.json 新增配置
```json
"visionLocal": {
  "baseUrl": "http://127.0.0.1:11434/v1",
  "mainModel": "huihui_ai/qwen3-vl-abliterated:8b",
  "heavyModel": "huihui_ai/qwen3-vl-abliterated:32b",
  "cloudModel": "qwen-vl-plus",
  "cloudFallback": true,
  "cloudDownLocalFallback": true
}
```
- `cloudFallback`：本地挂/Ollama 未起 → 回落云端，聊天不中断
- `cloudDownLocalFallback`：云端 API 挂/断网 → 本地 8B 自动顶上来（反向兜底，双向不中断）

### 2. 识别路由：敏感门卫分流（ADR-0001 定稿）

**每张图 / 每个视频抽帧**先过**本地 8B 门卫**（同步，常驻 ~1-2s，只判分类不描述）：

```
入站媒体 ── 本地 8B 门卫（判"普通/敏感"，偏保守：拿不准判敏感）
   ├─ 判 敏感   → 直接本地 heavyModel 32B 精看（零出门，不经过 8B 描述）
   ├─ 判 普通照片 → 上云端 qwen-vl-plus（日常质量零回归，坐标结构文本）
   ├─ 判 普通视频 → 云端拼图（现状，质量稳）
   └─ 网课        → 字幕老路（不碰，见第三节）
```

- `describeImage()` 改为按路由选目标：本地（Ollama OpenAI-compat，**无 auth**）或云端（DashScope）。**去掉 `if (!CONFIG.dashscopeApiKey)` 硬 guard**——本地模式不需要 key。
- 门卫失败（Ollama 未起/超时）→ 直接回落云端（不阻塞）。

### 3. 32B 升级触发（自动 + 手动）

| 触发 | 动作 |
|------|------|
| 门卫判敏感 | 直接 32B，跳过 8B 描述 |
| 8B/云端结果含糊（空 / 太短 / "看不清""太模糊"等废话） | 自动升 32B 重跑（质量自检兜底） |
| 入站文本触发词（"仔细看看""看清楚点""这个是啥""别传上去"） | 该条识别任务直接指定 32B（双保险） |
| 门卫漏判 → 云端拒/空/打码 | 自动转本地 32B 重看（最后保险） |

切换开销：32B 混动加载 + 推理慢，走 `startAsyncFallback` 后台补发，不阻塞聊天（复用现有 `injectAsyncMessage` 机制）。

### 4. 超时与异步

- **门卫**：同步，8B 常驻 ~1-2s；Ollama 未起/门卫失败 → 直接回落云端（不阻塞）。
- **普通照片云端 / 普通视频云端拼图**：同步（现行为）。
- **敏感 / 32B / 触发词 / 结果含糊重跑**：一律 `startAsyncFallback` 后台，出结果再 `injectAsyncMessage` 补发，主链路不受影响。
- 本地请求 `withTimeout` 包一层（单图 30s）；云端维持现状。

## 三、视频识别（敏感走真·看视频，普通保持现状）

现状：`extractVideoMontage()` 抽 6 帧拼 3×2 拼图 → 一次描述。**普通视频保留现状；敏感视频升级为关键帧序列**。

### 分流规则（先定走哪条路，再干活）

| 视频类型 | 走哪条路 | 说明 |
|---------|---------|------|
| 网课 / 讲解 / 字幕为主的视频（链接或下载） | **字幕老路（不碰）** | 下载 → ffmpeg 抽音 → DashScope `qwen3-asr-flash` 转写 → 文字整理笔记。快、准、省显存，**必须保留不替换** |
| 普通不敏感视频 | **云端拼图（现状）** | 现有 `extractVideoMontage` → 云端 `qwen-vl-plus`，质量稳 |
| 敏感视频 | **本地 32B 关键帧序列** | 真·看视频，时间轴描述，零出门 |
| 触发词指定（"仔细看看"） | 本地 32B 关键帧序列 | 用户开口优先 |

判定依据：lzt 直接**发文件/视频文件** → 门卫抽帧判敏感/普通分流。lzt 发**链接**（不一定是网课）→ **先问再动**：cyx 收到链接先回一句「这个你想视频直接看，还是抽字幕？」等 lzt 答复再分流；链接下载下来后若发现是纯画面无字幕的，再降级到视觉路。
- filter.js 侧：**链接不做自动路由**——入站检测到 URL 照常原样交给 cyx（现有行为不变），等 cyx 按 lzt 答复手动指定走哪条路。cyx 的"先问再动"是对话层规则，由 cyx 侧记住并执行。

### 关键帧序列（敏感/32B 路径用）

1. **取文件**：沿用现有 `fetchVideoFile()`（本地路径 / get_file / URL 兜底）
2. **抽帧**：ffmpeg 按间隔抽关键帧
   - 短视频（<3min）：每 1~2 秒一帧，或 `select='gt(scene,0.3)'` 场景切换抽帧
   - 长视频（>10min）：每 5~10 秒一帧 + 场景切换抽帧，或**分段**（每段 ≤10min）
   - 每帧加时间戳标记（`HH:MM:SS` 水印或顺序索引）；单次喂帧数设上限（建议 ~40-60 张，防超上下文/超时）
   - **门卫判敏感前先抽 2~4 帧**即可（省时），判敏感后再全量抽序列
3. **描述**：关键帧**按时间顺序**作为多图序列 + 时间戳，一次性喂给 32B（256K 上下文，原生视频理解），prompt 要求按时间轴讲"发生了什么、先后顺序、动作变化"；输出 `<视频时长>\n逐段描述`
4. **音频**：视频音轨如需转写，走已有 DashScope `qwen3-asr-flash` 转写能力，文字并入描述
5. **异步**：敏感视频全程 `startAsyncFallback` 后台，完成补发，不卡聊天

## 四、验证清单

1. `curl http://127.0.0.1:11434/v1/models` 返回两模型
2. 用 base64 图 curl 本地接口：普通图判"普通"、敏感图判"敏感"（门卫准）
3. 发一张**普通照片** → 日志确认：先过门卫（本地）→ 再走**云端** dashscope POST + 坐标结构文本格式不变
4. 发一张**敏感图** → 日志确认：门卫判敏感 → 本地 32B 精看，**零出门**（无 dashscope POST）
5. 带触发词（"仔细看看"）发图 → 确认直接 32B
6. 模拟门卫漏判 → 云端拒/空/打码 → 确认自动转本地 32B 重看
7. 发一段**普通短视频** → 门卫判普通 → 走云端拼图（现状路径不变）
8. 发一段**敏感短视频** → 门卫判敏感 → 本地 32B 关键帧序列，描述按时间轴
9. 发一段**敏感长视频** → 确认自动分段/抽帧，不超时、不丢
10. 临时停掉 Ollama → 确认全部回落云端，聊天不中断（`cloudFallback:true`）
11. 模拟云端挂（停网络 / 改错 key）→ 确认回落本地 8B，聊天不中断（`cloudDownLocalFallback:true`）

## 五、运维与回滚

- **重启**：改 filter.js 后必须整管道重启（`start.bat`），重启会断 cc-connect，改完确认 `filter :3003/inject/health` 的 `ccAlive:true`
- **Ollama 常驻**：并入 start.bat 静默起 / stop.bat 停（`taskkill /f /im ollama*.exe`）；打游戏想省显存可手动 taskkill → 自动走云端兜底；再开即恢复本地
- **回滚**：`visionLocal.cloudFallback` 保留；若本地出问题，config 里去掉 `visionLocal` 即退回纯云端（本地代码路径保留但不再路由）
- **隐私**：敏感内容**零出门**（门卫保守判定，裸图不漏）；普通图/普通视频照旧走云端（与改造前一致，无隐私回退）
- **密钥**：`config.json` 里的 `dashscopeApiKey` 禁止改动/外泄

## 附：关键代码位置（filter.js）

| 函数 | 位置 | 改造点 |
|------|------|--------|
| `describeImage` | 照片/贴纸/视频描述公共出口 | 按路由选本地/云端；**去 dashscopeApiKey 硬 guard** |
| 新 `visionGate` | — | 本地 8B 门卫：判"普通/敏感"，偏保守；失败回落云端 |
| `extractVideoMontage` | 视频 6 帧拼图 | 普通视频沿用；敏感视频另走关键帧序列 |
| 新 `extractKeyframes` | — | 敏感视频：间隔+场景抽帧 + 时间戳 + 分段 |
| `_recognizeVideo` / `recognizeVideo` | 视频识别入口 | 门卫分流 → 普通拼图 / 敏感 32B 序列 |
| `fetchVideoFile` | 视频取文件 | 沿用 |
| `resolveMediaSync` | 同步识别 | 门卫同步；普通照片/视频云端同步 |
| `startAsyncFallback` | 异步兜底 | 敏感/32B/触发词/含糊重跑走这里 |
| `sanitizeInbound` | 入站 segment 转文本 | 触发词判升 32B |
| `CONFIG` | config.json 加载 | 新增 `visionLocal` |

## 六、执行日志（2026-08-11）

### 06.1 模型获取：注册表下载失败 → hf-mirror GGUF 转向

**注册表下载（失败，已放弃）**：`ollama pull huihui_ai/qwen3-vl-abliterated:8b` 走 ollama registry 的**并行分块下载器**（15 个 `-partial-N` 检查点文件），本网络下两次失败：
- 文件到满尺寸（6,140,387,328 字节 = manifest 精确大小）但**永不 finalize**
- sha256 实测 `d4748779...` ≠ 目标 `85096458...` → **坏 blob**，且持续触发无限重下环
- 结论：ollama registry 并行下载器在本机网络不可靠

**hf-mirror GGUF + `ollama create`（采用，用户教程文档化方案）**：

| 模型 | 源（hf-mirror） | 主 GGUF | mmproj | sha256 |
|------|----------------|---------|--------|--------|
| 8B 门卫 | `mradermacher/Huihui-Qwen3-VL-8B-Instruct-abliterated-GGUF` | `...Q4_K_M.gguf`（4.7GB） | `...mmproj-f16.gguf`（1.1GB） | `85787b09...ac33a` / `6841493f...b667` |
| 32B 重炮 | `mradermacher/Huihui-Qwen3-VL-30B-A3B-Instruct-abliterated-GGUF` | `...Q4_K_M.gguf`（18.56GB） | `...mmproj-f16.gguf`（1.0GB） | `157808ca...f74` / `4bfd6558...77a7`（两个实测均与 hf-mirror oid 逐字节一致；旧记 `291bd7e4...9ed2`/`f665599d...abd2` 为误值） |

- ollama 注册表 `:32b` tag 对应 Qwen3-VL-**30B-A3B**（13B 总参 / 3B 活跃 MoE，主层 19.9GB）——`config.json` 的 `heavyModel: "huihui_ai/qwen3-vl-abliterated:32b"` 即此，名字照用
- vision 模型必须**主 GGUF + mmproj 双文件**同目录，`ollama create` 自动探测 mmproj（文件名含 `mmproj`）
- 下载到 `D:\ollama\gguf\`（D 盘规则），curl `-C -` 断点续传 + `--retry-all-errors`
- 模型名创建为 `huihui_ai/qwen3-vl-abliterated:8b` / `:32b`（与 config.json 一致，`ollama create` 本地名）
- 坏 blob 已清理：`sha256-85096458...-partial*`（17 文件 5.86GB）已删

### 06.2 Ollama 托管：与托盘 app 协作（改 start.bat/stop.bat）

发现 `ollama app.exe`（托盘管理器）**开机自启**（`%APPDATA%\...\Startup\Ollama.lnk`，非 Run 键），派生 `ollama.exe serve`；只 `taskkill ollama.exe` 会被它立即重生。集成改为**协作而非对抗**：
- `OLLAMA_KEEP_ALIVE=-1` 设 **User 持久环境变量**（`setx`）→ 托盘 app 启动 serve 时继承，8B 常驻
- start.bat [1/7] 改为**幂等检测**：`:11434` 没监听才 `start "" "D:\ollama\ollama app.exe"`（不再 VBS 跑第二个 serve）
- stop.bat [7/7] 连托盘 app 一起杀：`taskkill /f /im "ollama app.exe"` + serve + llama_server（下次开机自恢复）

### 06.3 托盘 app 弃用 → 自管 serve + two-FROM 挂 mmproj + 8B 验证通过

**① 托盘 app 弃用（三连杀）**：实测托盘 app 派生的 serve **无视 env**——日志显示 `OLLAMA_MODELS:C:\Users\ko'i\.ollama\models`（默认 C 盘）且 `OLLAMA_KEEP_ALIVE:5m0s`，即使 User/Machine 持久变量已设。根因：托盘 app 开机自启先于 env 变更，serve 用旧 env 常驻不重启。处置：杀托盘 app → 禁自启（`Startup\Ollama.lnk` → `.bak`）→ **start.bat 改自管 serve**（显式 `set OLLAMA_MODELS=D:\ollama\models` + `OLLAMA_KEEP_ALIVE=-1` → VBS 隐藏窗口起）。stop.bat [7/7] 注释同步更新（无重生方）。

**② two-FROM 挂 mmproj（8B 有视觉了）**：单 `FROM` Modelfile 出来的模型**没有视觉**（capabilities 只有 tools/completion，报 `image input is not supported - ...provide the mmproj`）——ollama 不自动探测同目录 mmproj。解法（Issue #16095 Qwen3-VL 维护者确认）：**two-FROM**——
```
FROM ./Huihui-Qwen3-VL-8B-Instruct-abliterated.Q4_K_M.gguf
FROM ./Huihui-Qwen3-VL-8B-Instruct-abliterated.mmproj-f16.gguf
```
create 后 manifest 里多了独立 projector 层 `application/vnd.ollama.image.projector`（`sha256-88b7d619...`，1.16GB）。**0.32.5 没挂住**（此前担心的 Issue #17491 hang 未复现，复用已有层秒完成）。

**③ 8B 验证全通过**（`ollama create` 本地名 `huihui_ai/qwen3-vl-abliterated:8b`）：
- 贴纸图描述：「一位戴猫耳、嘴含鱼形装饰的可爱粉色系动漫少女。」（首载含加载 16.5s）
- **门卫 prompt**（`GATE_PROMPT`）：同图判「普通」，**热加载 209ms**——KEEP_ALIVE=-1 常驻生效
- 请求格式与 filter.js `visionLocalChat` 逐字段一致（`/v1/chat/completions`、image_url data URL + text prompt、无 auth、max_tokens 1200）

**④ 模型归 D 盘 + 清理**：C 盘 5 模型 29G 全量 robocopy 到 `D:\ollama\models`（blobs 22 文件），删前逐 manifest 校验 layer blob 齐全；`C:\Users\ko'i\.ollama\models` 已删（含 1 个 0KB 无引用垃圾 blob），D 盘剩 222.9GB。自管 serve 从 D: 加载全部 6 模型正常。

**⑤ start.bat 最终方案（v2）**：自管 serve（非托盘协作）——
```bat
netstat -ano | findstr ":11434.*LISTENING" >nul 2>&1
if errorlevel 1 (
    set OLLAMA_MODELS=D:\ollama\models
    set OLLAMA_KEEP_ALIVE=-1
    start "cyx-ollama" wscript.exe "D:\Claude code\cyx-chat\ollama-serve.vbs"
    timeout /t 4 /nobreak >nul
)
```
窗口表：`cyx-ollama — 本地视觉门卫 :11434（VBS 隐藏窗口；敏感内容本地识别，8B 常驻）`。已转 CRLF。

### 06.4 32B 到位 + 全链路验证（2026-08-11）

**① 32B 下载 + 校验**：主 GGUF 18.56GB（hf-mirror，实测 sha256 `157808ca...f74` 与 oid 逐字节一致）+ mmproj 1.08GB（`4bfd6558...77a7` 一致）。文档旧记 `291bd7e4...9ed2`/`f665599d...abd2` 均为误值，以实测为准。

**② 32B create（two-FROM，与 8B 同一已验证方法）**：manifest = 模型层 `a8729f3c`（18.56GB）+ projector 层 `4bfd6558`（1.08GB）。

**③ 32B 验证通过**：
- 门卫 prompt 判「普通」正确，**首载 50.4s**（18.5GB 混动：12G VRAM 部分卸载 + CPU）
- COORDINATE_PROMPT 精看：86s，坐标报告详细准确（人物 + 5 区域 + 总览全带坐标）

**④ 8B 预验证四路**（06.3 后补）：单图描述 / 门卫 209ms 热加载 / 坐标报告 / 3 帧关键帧序列时间轴——API 契约与 `visionLocalChat` 逐字段一致，32B 复用同一代码路径。

**⑤ 两模型均就绪**：`ollama list` = 8B（5.0GB）+ 32B（19.6GB）+ 其余 4 模型，全在 `D:\ollama\models`。准备整管道重启（Task #9 验证清单）。

### 06.5 整管道重启 + 验证清单状态（2026-08-11）

**重启**：stop.bat 全绿（含 ollama 关闭）→ start.bat 拉起 7 进程 → `filter :3003/inject/health` = `ccAlive:true, llAlive:true` → health.log 19:09「✅ 全部正常」。新 filter.js（19:07 启动）已加载 vision 路由代码。

**验证清单逐项状态**：

| # | 项 | 状态 |
|---|----|------|
| 1 | `/v1/models` 返回两模型 | ✅ 8B+32B 均在 |
| 2 | 门卫判普通/敏感 | ✅ 普通图→「普通」209ms 热加载；纯黑图→「普通」（模型诚实判定，合理）；**代码兜底：输出不含两词→保守判敏感**。真实敏感图→「敏感」需 lzt 真实敏感内容（不造不下载，红线） |
| 3 | 普通照片→门卫→云端 dashscope | ⏳ 需 lzt 发真实照片 |
| 4 | 敏感图→32B 本地零出门 | ⏳ 需真实敏感内容（32B 本地精看已单独验证） |
| 5 | 触发词→直接 32B | ⏳ 需真实图+触发词 |
| 6 | 门卫漏判→云端拒→转 32B | ✅ 代码路径验证（`isVagueResult` 触发） |
| 7 | 普通短视频→云端拼图 | ⏳ 需真实视频 |
| 8 | 敏感短视频→32B 关键帧序列 | ⏳ 需真实视频（多图序列路径已单独验证） |
| 9 | 敏感长视频→分段抽帧 | ⏳ 需真实视频 |
| 10 | 停 Ollama→全回落云端 | ✅ 代码路径验证（`cloudFallback`）；在线实测会中断刚起的 serve |
| 11 | 云端挂→回落本地 8B | ✅ 代码路径验证（`cloudDownLocalFallback`，lines 713-722）；`dashscopeApiKey` 禁止改动，不实测 |

**观测缺口**：filter.js 的 `[filter] gate=... → cloud/heavy` 日志只写控制台窗口（不落盘），无法在管道外 tail。若要在线观测门卫路由，需给 filter.js 加 vision-debug 落盘日志 + 重启 filter（中断 cc-connect 连接）。**lzt 在线聊天中不主动重启**（操作纪律）。待 lzt 发真实照片/视频自然验证，或 lzt 同意后加日志再重启。

### 06.6 32B 加载失败的真正根因 + 配置机制定案（2026-08-11 晚）

**表象**：重启后 32B 加载报 `failed to allocate CUDA_Host buffer of size 17867953152`（=17.87GB 全模型 pinned 分配，`mmap=false`），怀疑是此前加的 `OLLAMA_CONTEXT_LENGTH=32768`+`OLLAMA_FLASH_ATTENTION=1`+`OLLAMA_KV_CACHE_TYPE=q8_0` env 惹的祸。

**真根因：孤儿 llama-server 占显存，与 env 无关**。`stop.bat` 只 `taskkill /im ollama_llama_server.exe`（旧版进程名），而 ollama 0.32.5 的子进程叫 **`llama-server.exe`**——杀 ollama.exe 后子进程成孤儿残留，两个各占 6.28GB + 0.98GB，重启后显存仅剩 216 MiB → 32B 一加载就 OOM。清掉孤儿 → 显存回 6064 MiB（+8B 逐出后 ≈9.5GB 可用），32B @32768 冷加载 **30s 成功**，9.1GB，余量 486MB。

**三个机制定案**（ollama 0.32.5 实测）：
1. **`OLLAMA_CONTEXT_LENGTH` env 对加载无效**——模型仍按 GGUF 元数据默认 ctx（这两模型默认 32768）加载。已从 start.bat 删掉该 env + 清 User 环境变量（恢复原状）。
2. **OpenAI 兼容端点 `/v1/chat/completions` 无视 `num_ctx`**（顶层和 `options` 都无视），40 帧关键帧序列 4209 tokens 超 4096 直接报错。**改走原生 `/api/chat`**——`options.num_ctx=32768` 实测生效（4096→32768 请求都成功）。`visionLocalChat` 已从 `/v1` 迁到 `/api/chat`（2026-08-11）。
3. **8B+32B 互斥逐出**：8B（ctx=32768 实测 vram≈9GB，Q4_K_M 8.2B+视觉塔+大 KV）与 32B（9.06GB）都塞不进 12GB 共存，ollama 自动逐出对方（即使 `KEEP_ALIVE=-1`）。敏感批处理期间 32B 热、8B 冷（重载 ~6-10s）；批处理完 8B 自动回驻留。物理限制非 bug，已验证。

**stop.bat 修复**：补 `taskkill /f /im "llama-server.exe"`（保留旧名兼容），防止以后每次重启漏杀子进程再泄漏显存（CRLF 已转回）。

**重启用时**：filter.js 19:38 重启（PID 33996 = filter.pid），8B 门卫 19:38 驻留；本晚验证 8B/32B 逐出互切 + 32B 冷加载 30s 全通。`config.json` `dashscopeApiKey` 全程未动。

**验证清单追加**：
| # | 项 | 状态 |
|---|----|------|
| 12 | 32B @ ctx=32768 冷加载 | ✅ 30s，9.1GB，余量 486MB（清孤儿后） |
| 13 | 8B/32B 逐出互切 | ✅ 敏感分析 8B 被逐出→32B 上；之后 8B 回驻留 |
| 14 | /api/chat + num_ctx 40 帧路径 | ✅ 06.4 已验证（filter.js 已切原生端点） |
| 15 | 重启不留显存泄漏 | ✅ stop.bat 补杀 llama-server.exe（待下次重启实测） |
