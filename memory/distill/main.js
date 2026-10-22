// distill 拆分（M4.1）— 编排层：main() + CLI 模式分发 + 日志路径解析。
// 依赖：除 constants 外的所有子模块 + api + text（inferRelatedFiles）。
// 本模块只导出 main；require.main === module 守卫与 writePid/releasePid 留在薄壳 distill.js。

const fs = require('fs');
const path = require('path');
const {
  CHECKPOINT, CONV_LOG, LOG_OVERRIDE, FIXTURE, MEMORY_DIR, MEMORY_NOW, SUPPLEMENTS,
  BOOTSTRAP, MIGRATE, DRY, FORCE, PREVIEW, TECH_LOG_OVERRIDE, LANG_HABITS_OVERRIDE, todayCN
} = require('./constants');
const { callClaude } = require('./api');
const { atomicWriteSync } = require('../atomic-write');
const { inferRelatedFiles } = require('./text');
const { filterHealthCheckExchanges } = require('./health-check');
const { classifyFacts } = require('./classify');
const { deduplicateAndMerge } = require('./dedupe');
const { runMigration } = require('./merge');
const { shouldUpdateSaga, generateSaga } = require('./saga');
const { archiveOldEntries, shouldConsolidate, consolidateFragments } = require('./lifecycle');
const { loadIndex, saveIndex } = require('./index');
const { generateMarkdown, generateMemoryNow, writeMarkdown, writeMemoryNow } = require('./markdown');
const { personaHealthCheckIfDue } = require('./persona-check');
const { runBootstrap } = require('./bootstrap');
const { parseOpsBlocks, buildOpsSections, writeOpsToTechLog } = require('./techlog');
const { extractLangHabits, appendLangHabits } = require('./langhabits');
const { writeReviewIfNeeded, runReviewCommand } = require('./review');

// 内容级去重（五流事务收口，2026-08-15）：崩溃重放会重复追加 append 流。追加前把新块里
// "已存在于现有文件"的条目行（- / • 开头，trim 后逐字匹配）过滤掉，消除重放的重复追加。
// 只对条目行去重，小节头/关联标注（非 - 开头）保留。
function filterDuplicateLines(existing, block) {
  const seen = new Set((existing || '').split('\n').map(l => l.trim()).filter(l => /^[-•]\s/.test(l)));
  return (block || '').split('\n').filter(line => {
    const t = line.trim();
    if (/^[-•]\s/.test(t)) return !seen.has(t);
    return true;
  }).join('\n');
}

// === 原料写入的失败隔离（2026-09-19，lzt 批）===
// 只有 index.json 是**提交点**，必须致命；supplements / tech-log / lang-habits 是 append 原料，
// 它们的写失败**不该拖垮索引提交** —— 那正是 EPERM 事故的形状：一份"改进笔记"写不进去，
// 把整轮 distill 连索引一起带走，memory-index.json 冻结 8 天。原料 vs 记忆条目，该保的是后者。
//
// 三个原料写入**都是幂等的**（写前先读现行文件 + 内容级去重：supplements 按条目行、tech-log 按
// "日期 · 任务" 节头、lang-habits 按习惯行 + 同日合并），所以这里存的是**重试闭包而不是内容** ——
// 补写时重新执行、看见的是文件最新态，不会把陈旧快照盖回去。
const DEFERRED = [];
function runOrDefer(label, fn) {
  try {
    fn();
    return true;
  } catch (e) {
    console.log(`[distill] ⚠️ ${label} 写入失败：${e.message}`);
    console.log(`[distill] ⚠️ 降级：不中止本轮，索引照写；${label} 挪到索引提交之后再试一次。`);
    DEFERRED.push({ label, fn });
    return false;
  }
}
// 返回仍失败的个数。调用方据此决定要不要以非零码退出（让 watch 重放同一段日志补齐）。
function flushDeferred() {
  if (DEFERRED.length === 0) return 0;
  console.log(`[distill] 索引阶段已结束，补写 ${DEFERRED.length} 个延后的原料文件...`);
  let failed = 0;
  for (const d of DEFERRED) {
    try {
      d.fn();
      console.log(`[distill] ✓ 补写成功：${d.label}`);
    } catch (e) {
      failed++;
      console.log(`[distill] ✗ 补写仍失败：${d.label} —— ${e.message}`);
    }
  }
  DEFERRED.length = 0;
  return failed;
}

// === 活动日志路径解析（v0.2，spec: docs/memory-growth-spec.md）===
// 优先级: --log 覆盖 > --fixture > checkpoint.activeLogPath > 固定名
// 活动日志刚换本（空且 lastRolledAt 很近）时，回读最近归档，避免提炼丢素材

function getActiveLogPath() {
  try {
    if (fs.existsSync(CHECKPOINT)) {
      const cp = JSON.parse(fs.readFileSync(CHECKPOINT, 'utf8'));
      if (cp.activeLogPath && fs.existsSync(cp.activeLogPath)) return cp.activeLogPath;
    }
  } catch (e) { /* 损坏则回退 */ }
  return CONV_LOG;
}

function resolveLogPath() {
  if (LOG_OVERRIDE) return LOG_OVERRIDE;
  if (FIXTURE) return FIXTURE;
  const active = getActiveLogPath();
  try {
    // 活动日志为空/极小 + 刚换过本（30 分钟内）→ 读最近归档，防止提炼丢素材
    if (fs.existsSync(active) && fs.statSync(active).size < 200) {
      const cp = JSON.parse(fs.readFileSync(CHECKPOINT, 'utf8'));
      if (cp.lastRolledAt && (Date.now() - new Date(cp.lastRolledAt).getTime()) < 30 * 60 * 1000) {
        const timeline = path.join(MEMORY_DIR, '时间线');
        const archives = fs.readdirSync(timeline)
          .filter(f => /^cyx-conversation-log-.*\.md$/.test(f))
          .map(f => ({ p: path.join(timeline, f), mtime: fs.statSync(path.join(timeline, f)).mtimeMs }))
          .sort((a, b) => b.mtime - a.mtime);
        if (archives.length) {
          console.log(`[distill] 活动日志刚换本（空），改读最近归档: ${path.basename(archives[0].p)}`);
          return archives[0].p;
        }
      }
    }
  } catch (e) { /* 忽略，回退活动路径 */ }
  return active || CONV_LOG;
}

async function runDistill() {
  // 记忆纠错层 CLI（tier 1+2）：--confirm / --reject / --replace 只走 CLI，绝不进 QQ 管道。
  // watch.js spawn distill 只传 --force，永不传这些标志——审阅命令不可能被对话触发（硬规则）。
  if (process.argv.includes('--confirm') || process.argv.includes('--reject') || process.argv.includes('--replace')) {
    await runReviewCommand();
    return;
  }

  // --bootstrap 模式
  if (BOOTSTRAP) {
    await runBootstrap();
    return;
  }

  // --migrate 模式：一次性迁移（实体归一化 + 既有重复合并），不读对话日志
  if (MIGRATE) {
    await runMigration();
    return;
  }

  // --gen-now 模式：只重建 memory-now.md（不调 API、不读日志），调试/彩排用
  if (process.argv.includes('--gen-now')) {
    const idx = loadIndex();
    const md = generateMemoryNow(idx);
    if (DRY) {
      console.log(md);
    } else {
      atomicWriteSync(MEMORY_NOW, md);
      console.log(`[distill] memory-now.md 已重建 (${(md.length / 1024).toFixed(1)}KB)`);
    }
    return;
  }

  // --persona-check 模式：章节体检（画像卡更新提案），纯本地不调 API
  if (process.argv.includes('--persona-check')) {
    const idx = loadIndex();
    const md = personaHealthCheckIfDue(idx, process.argv.includes('--force'));
    if (DRY && md) console.log(md);
    return;
  }

  const logPath = resolveLogPath();
  console.log('[distill] 读取对话日志:', logPath);
  const logContent = fs.readFileSync(logPath, 'utf8');
  if (FIXTURE) console.log(`[distill] 彩排模式: 使用 fixture ${FIXTURE}`);

  // Keep raw evidence intact, but do not promote marked health-check exchanges into memory.
  const filtered = filterHealthCheckExchanges(logContent);
  if (filtered.excludedExchanges) {
    console.log(`[distill] 已从提炼输入排除 ${filtered.excludedExchanges} 个体检交换（原文保留）`);
  }

  // 取最近 300 行；体检标记先按完整交换剔除，原始日志不改写
  const lines = filtered.extraction.split('\n');
  const recentLines = lines.slice(-300).join('\n');

  // 检查是否已提炼过
  const today = todayCN();
  if (!FORCE && !FIXTURE && logContent.includes(`### 形象改进笔记 · ${today}`)) {
    console.log('[distill] 今日已提炼过，跳过。用 --force 强制重新提炼。');
    return;
  }

  // === 步骤 1: 生成改进笔记 ===
  console.log('[distill] 调用 API 生成改进笔记...');
  const notesPrompt = `你是 cyx（18岁女生，lzt的高三同桌和恋人，在江科复读）的形象管理师。

以下是最新的 lzt 与 cyx 的 QQ 对话记录。请观察 cyx 的回复，写 3-6 条"形象改进笔记"。

每条笔记格式：
- {观察}：{具体原文证据}

关注：
- 新的性格表现
- 语言习惯变化（新口头禅、表达方式）
- 对 lzt 的态度变化
- 社交圈更新
- 人生状态新表述

===== 对话记录 =====
${recentLines}
===== 结束 =====

只输出改进笔记（3-6条），不要其他内容。`;

  const notes = await callClaude(notesPrompt);
  console.log(`[distill] 改进笔记:\n${notes}`);

  // === 步骤 2: 提取新事实 ===
  console.log('[distill] 提取新事实...');
  const factsPrompt = `你是 cyx 的档案管理员。从以下对话中提取关于 cyx 的**新客观事实**。

新事实标准：
- 关于 cyx 的客观信息（新同学、新事件、生活细节）
- 关于 cyx-lzt 关系的新发展
- 社交圈新成员或变化
- 具有长期记录价值的个人信息

**不提取**（这些属于技术档案，不是人设事实）：
- 技术协作类能力描述（如"cyx 会配代理""cyx 能修电脑""cyx 精通网络配置"）
- 具体操作任务细节（命令、路径、配置参数、账号信息）
- 纯技术任务的完成情况

但保留关系层面的发展，例如"lzt 信任 cyx，把手机交给她全权操作"这类体现两人关系的事实。

===== 对话记录 =====
${recentLines}
===== 结束 =====

如果没有任何值得记录的新事实，回复"无新事实"。
如果有，用短句列出（每行一条，以 - 开头），不要其他内容。`;

  const facts = await callClaude(factsPrompt);
  console.log(`[distill] 新事实:\n${facts}`);

  // === 步骤 3: 写入 supplements ===
  if (PREVIEW) {
    console.log('\n[distill] ' + (FIXTURE ? '彩排模式' : '--dry 模式') + '，不写入 supplements。');
    if (notes && notes.trim() && notes.trim() !== '无') {
      console.log('[distill] [预览] 将追加改进笔记:');
      console.log(notes);
    } else {
      console.log('[distill] 无改进笔记。');
    }
    if (facts && facts.trim() && facts.trim() !== '无新事实') {
      console.log('[distill] [预览] 将追加新事实:');
      console.log(facts);
    } else {
      console.log('[distill] 无新事实，supplements 不变（未被污染）');
    }
  } else {
    const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });

    // 改进笔记 + 新事实 —— **合并成一次原子写**（2026-09-19 EPERM 事故）。
    // 原先对同一个文件连写两次（先 notes 再 facts，两次各自 tmp→rename）。实测两次生产事故里
    // **第 1 次必成功、第 2 次必 EPERM**（Windows 把 MoveFileEx 失败映射成 EPERM/EBUSY/EACCES）。
    // 谁占的句柄未取证（候选见 ../atomic-write.js 头注）。而 rename 抛出会**中止整个 distill**
    // ⇒ 后面的分类/去重/saga/写索引全不执行 ⇒ 09-12 起「改进笔记」天天写进去、「自动提取」
    // 天天 0，memory-index.json 冻结 8 天。
    //
    // 合并后落盘内容**逐字节不变**（仍是两个 `---` 小节、同一个时间戳），但只剩一次 rename
    // ⇒ 没有"第 2 次"可撞。同时它是**全有或全无**：再不会出现"笔记进了一半、事实全丢"的分裂。
    // 仍走 atomicWriteSync（撞锁退避重试），覆盖其他写入点的同类竞态。
    let suppBase = '';
    try { suppBase = fs.readFileSync(SUPPLEMENTS, 'utf8'); } catch (e) { /* 文件不存在 */ }
    let acc = suppBase;
    let related = [];

    if (notes && notes.trim() && notes.trim() !== '无') {
      const deduped = filterDuplicateLines(suppBase, notes);
      if (!deduped.trim()) {
        console.log('[distill] 改进笔记全部重复，跳过。');
      } else {
        acc += `\n---\n形象改进笔记 · ${now}\n${deduped}\n`;
        console.log('[distill] 改进笔记待写入。');
      }
    } else {
      console.log('[distill] 无改进笔记。');
    }

    if (facts && facts.trim() && facts.trim() !== '无新事实') {
      // 去重基线是"含改进笔记的中间态"，与原实现（写 2 前重新 readFileSync）语义一致
      const deduped = filterDuplicateLines(acc, facts);
      if (!deduped.trim()) {
        console.log('[distill] 新事实全部重复，跳过。');
      } else {
        acc += `\n---\n自动提取 · ${now}\n${deduped}\n`;

        // 自动挂关联：新事实涉及关键实体时，追加关联标注，让记忆网自动生长
        related = inferRelatedFiles(deduped);
        if (related.length > 0) {
          acc += `\n> 🔗 相关记忆：${related.join(' · ')}\n`;
        }
        console.log('[distill] 新事实待写入。');
      }
    } else {
      console.log('[distill] 无新事实，跳过。');
    }

    if (acc === suppBase) {
      console.log('[distill] supplements 无新增内容，未写入。');
    } else if (runOrDefer('supplements', () => atomicWriteSync(SUPPLEMENTS, acc))) {
      console.log(`[distill] supplements 已写入（一次原子写）→ ${SUPPLEMENTS}${related.length > 0 ? `（关联: ${related.join(', ')}）` : ''}`);
    }
  }

  // === 步骤 2.5: 提取操作事实 → tech-log ===
  // 必须在下方"无新人设事实 return"之前执行，保证纯技术对话也成文（Q11）
  console.log('[distill] 提取操作事实...');
  const opsPrompt = `你是 cyx 的技术档案管理员。从以下对话中提取 lzt 委托 cyx 完成的"技术协作任务"（网络/电脑/手机/配置/账号等实操）。

提取标准（同时满足）：
- lzt 请 cyx 帮忙做的一件具体技术活
- 对话里出现了 任务 / 关键配置 / 命令·路径 / 结果 中至少 2 项
- 纯闲聊、纯感情表达、日常问候 一律不提取

===== 对话记录 =====
${recentLines}
===== 结束 =====

如果没有任何技术协作，只回复一个字："无"。
如果有，每件任务按以下格式（每件一个块，以 - 开头）：

- 任务：{一句话任务名}
  关键配置：{配置细节，没有写"无"}
  命令·路径：{用到的命令或路径，没有写"无"}
  结果：{最终结果}
  日期：{对话发生的日期 YYYY-MM-DD，没有写"无"}

只输出上面的内容，不要其他任何文字。`;

  const opsFacts = await callClaude(opsPrompt);
  console.log(`[distill] 操作事实:\n${opsFacts}`);

  if (opsFacts && opsFacts.trim() && opsFacts.trim() !== '无') {
    const opsBlocks = parseOpsBlocks(opsFacts);
    if (opsBlocks.length > 0) {
      if (PREVIEW && !TECH_LOG_OVERRIDE) {
        // --dry / 彩排且没给 --tech-log → 只预览不写
        console.log(`[distill] [${FIXTURE ? '彩排' : '--dry'}] tech-log 将追加（预览）:`);
        console.log(buildOpsSections(opsBlocks, today));
      } else {
        // 真实运行 或 显式指向沙箱路径 → 写入（原子写 + 重建速查表）
        runOrDefer('tech-log', () => writeOpsToTechLog(opsBlocks, today));
      }
    } else {
      console.log('[distill] 操作事实解析失败，跳过 tech-log 写入');
    }
  } else {
    console.log('[distill] 无操作事实，tech-log 不变');
  }

  // === 步骤 2.7: 提取 lzt 语言习惯 → 语言习惯库 ===
  // 必须在下方"无新人设事实 return"之前执行，纯聊天也成文（D3）
  console.log('[distill] 提取 lzt 语言习惯...');
  const langHabits = await extractLangHabits(recentLines);
  console.log(`[distill] 语言习惯:\n${langHabits}`);

  if (langHabits && langHabits.trim() && langHabits.trim() !== '无') {
    if (PREVIEW && !LANG_HABITS_OVERRIDE) {
      // 彩排/--dry 且没给 --lang-habits → 只预览不写
      console.log('[distill] [预览] 语言习惯将追加（不写入）:');
      console.log(langHabits);
    } else {
      runOrDefer('语言习惯库', () => appendLangHabits(langHabits));
    }
  } else {
    console.log('[distill] 无新语言习惯，语言习惯库不变');
  }

  // === 以下为索引更新（--dry 也预览但不写入）===

  // 跳过无新事实的情况
  if (!facts || facts.trim() === '无新事实' || facts.trim() === '无') {
    console.log('[distill] 无新事实，跳过索引更新');
    return;
  }

  // === 步骤 4: 分类 ===
  console.log('[distill] 分类新事实...');
  const classifiedFacts = await classifyFacts(facts);
  if (classifiedFacts.length === 0) {
    console.log('[distill] 无可分类事实，跳过索引更新');
    return;
  }

  // === 步骤 5: 加载索引 + 去重 ===
  console.log('[distill] 加载索引...');
  const index = loadIndex();

  // tier 1+2：带来源（log 文件名）去重；返回 { accepted, promoted, superseded }
  const result = await deduplicateAndMerge(index, classifiedFacts, { log: path.basename(logPath) });
  const accepted = result.accepted;
  console.log(`[distill] 新条目: ${accepted.length}/${classifiedFacts.length}（候选 ${accepted.filter(e => e.status === 'candidate').length} · 自动晋升 ${result.promoted.length} · 冲突替代 ${result.superseded.length}）`);

  // 记忆审阅页：仅当"有候选 或 本次有晋升/冲突"时更新 memory-review.md（绝不把审阅命令暴露给 QQ 管道）
  writeReviewIfNeeded(index, {
    promoted: result.promoted,
    superseded: result.superseded
  });

  if (accepted.length === 0 && result.promoted.length === 0) {
    console.log('[distill] 所有事实均为重复，跳过后续步骤');
    return;
  }

  // === 步骤 6: Saga 更新检查 ===
  if (shouldUpdateSaga(index, classifiedFacts)) {
    await generateSaga(index);
  }

  // === 步骤 6.5: 章节体检（画像卡更新提案，节流 7 天） ===
  personaHealthCheckIfDue(index, false);

  // === 步骤 7: 生命周期 ===
  archiveOldEntries(index);

  // === 步骤 8: 碎片合并 ===
  if (shouldConsolidate(index)) {
    console.log(`[distill] 触发周期性碎片合并 (第 ${index.runCount} 次运行)`);
    await consolidateFragments(index);
  }

  // === 步骤 9: 写入 ===
  index.runCount = (index.runCount || 0) + 1;

  if (PREVIEW) {
    console.log('\n[distill] ' + (FIXTURE ? '彩排模式' : '--dry 模式') + '，不写入索引。');
    console.log('[distill] 预览:');
    console.log(JSON.stringify(accepted, null, 2));
    console.log('\n=== Markdown 预览 ===');
    console.log(generateMarkdown(index));
    console.log('\n=== memory-now 预览 ===');
    console.log(generateMemoryNow(index));
  } else {
    saveIndex(index);
    writeMarkdown(index);
    writeMemoryNow(index);
  }

  console.log(`[distill] 完成。runCount=${index.runCount}, 总条目=${Object.keys(index.entries).length}`);
}

// 薄壳：runDistill 的每个出口（含中途那几处 `return`）都要补写延后的原料文件。
// flushDeferred 放在 finally ⇒ 正常返回、提前 return、抛错三条路径都会走到。
// runner 可注入：CLI 走默认值，测试用它把真实的 runDistill 换成受控的桩，
// 从而**原样**测到这个薄壳的语义（真正跑 runDistill 需要能沙箱化 memoryDir，而 identity.json 不可覆盖）。
async function main(runner = runDistill) {
  let runErr = null;
  try {
    await runner();
  } catch (e) {
    runErr = e;
    throw e;
  } finally {
    const failed = flushDeferred();
    // 只有 runDistill 本身没抛错时才用这个错覆盖退出码：真错误优先，别被补写失败盖掉。
    // 非零退出是有意为之 —— watch 只在 code===0 时归零 unDistilled，于是下一轮会**重放同一段日志**，
    // 而原料写入都是内容级去重的幂等 append ⇒ 重放正好把丢掉的那份补回来（这正是设计里的重放路径）。
    // 索引**已经提交**，重放只是再走一遍去重，不会写重。
    if (failed > 0 && !runErr) {
      throw new Error(
        `有 ${failed} 个原料文件延后补写仍失败（index.json 已提交，记忆条目不受影响）。` +
        `以非零码退出，交给 watch 重放同一段日志补齐。`
      );
    }
  }
}

module.exports = { main, runOrDefer, flushDeferred };
