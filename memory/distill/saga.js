// distill 拆分（M4.1）— saga 关系弧线：4 级触发判定 + LLM 叙事生成（含质量守卫）。
// 依赖：text（bigramSet/isMilestone）、api（callClaudeSmall）、constants。

const { bigramSet, isMilestone } = require('./text');
const { callClaudeSmall } = require('./api');
const {
  RELATIONSHIP_KEYWORDS, SAGA_EVENT_THRESHOLD, SAGA_MAX_GAP_DAYS,
  SAGA_MAX_INPUT_EVENTS, SAGA_MIN_OUTPUT_LEN, SAGA_COVER_SHARED,
  SAGA_MIN_COVERED, IN_PROGRESS_HOURS
} = require('./constants');

function shouldUpdateSaga(index, newFacts) {
  const saga = index.saga || {};
  const now = new Date();

  // 🔴 重大事件即时触发
  for (const f of newFacts) {
    const text = (f.fact || '') + (f.keywords || []).join(' ');
    for (const kw of RELATIONSHIP_KEYWORDS) {
      if (text.includes(kw)) {
        console.log(`[distill] 🔴 saga 触发: 重大事件关键词 "${kw}"`);
        return true;
      }
    }
  }

  // 🟡 累积事件数触发
  if (saga.updated) {
    const sinceSaga = Object.values(index.entries).filter(e =>
      e.status === 'active' && e.created > saga.updated
    );
    if (sinceSaga.length >= SAGA_EVENT_THRESHOLD) {
      console.log(`[distill] 🟡 saga 触发: 累积 ${sinceSaga.length} 条新事件`);
      return true;
    }
  }

  // 🟢 时间天花板
  if (saga.updated) {
    const daysSince = (now - new Date(saga.updated)) / 86400000;
    if (daysSince >= SAGA_MAX_GAP_DAYS) {
      console.log(`[distill] 🟢 saga 触发: 距上次更新 ${Math.round(daysSince)} 天`);
      return true;
    }
  } else {
    // saga 从未生成过
    const activeEvents = Object.values(index.entries).filter(e => e.status === 'active' && e.category === 'events');
    if (activeEvents.length >= 3) {
      console.log(`[distill] 🟢 saga 触发: 首次生成 (${activeEvents.length} 条事件)`);
      return true;
    }
  }

  return false;
}

async function generateSaga(index) {
  // v0.4.3 输入剪枝：只喂关系相关事件（关键词命中 / people 类 / 里程碑），超上限均匀抽样，
  // 避免把全部活跃事件塞给模型——事件过多是模型摆烂抓单条的诱因。
  const all = Object.values(index.entries)
    .filter(e => e.status === 'active' && !e.consolidatedInto &&
      (e.category === 'events' || e.category === 'people'))
    .sort((a, b) => (a.date || '').localeCompare(b.date || ''));

  const isRelEvent = e =>
    (e.keywords || []).some(k => RELATIONSHIP_KEYWORDS.some(w => k.includes(w))) ||
    RELATIONSHIP_KEYWORDS.some(w => (e.fact || '').includes(w)) ||
    e.category === 'people' || isMilestone(e);

  let activeEvents = all.filter(isRelEvent);
  if (activeEvents.length > SAGA_MAX_INPUT_EVENTS) {
    const step = Math.ceil(activeEvents.length / SAGA_MAX_INPUT_EVENTS);
    activeEvents = activeEvents.filter((_, i) => i % step === 0 || i === activeEvents.length - 1);
    console.log(`[distill] saga 剪枝: ${all.filter(isRelEvent).length} → ${activeEvents.length} 条关系事件`);
  }

  if (activeEvents.length === 0) {
    console.log('[distill] 无事件，跳过 saga 生成');
    return;
  }

  const eventList = activeEvents.map(e => `[${e.date}] ${e.fact} (${e.entity})`).join('\n');

  const prompt = `你是 cyx 的关系观察者。以下是 cyx 和 lzt 之间按时间排列的关键事件。请用 300-500 字概括两人的关系弧线，从关系开端讲到现在。

要求：
- 按时间顺序叙述，从最开始（告白/相识）讲到最近，突出关系转折点
- 关注关系状态的变化（朋友→暧昧→恋人，亲近/疏远，信任/矛盾）
- 结尾必须落到【当前关系状态】：我们现在怎么互称、关系处于什么阶段、最近在经历什么
- 称呼方向勿颠倒：你是 cyx（绘梨衣/希希），对方是 lzt（Sakura/Kaito）。叙述只说"我唤你Sakura"或"你唤我绘梨衣"，不要反着写
- 语言自然，像是 cyx 自己在心里回顾，不是写报告
- 如果最近的事件距今不到 ${IN_PROGRESS_HOURS} 小时，末尾加一句"[进行中]"
- 全文至少 150 字，覆盖多件大事，不要只讲某一件事
- 不要标题、不要格式标记、不要列表

===== 事件列表 =====
${eventList}
===== 结束 =====

只输出概括文字。`;

  try {
    const text = await callClaudeSmall(prompt, 1500);
    const out = (text || '').trim();
    if (!out) {
      console.log('[distill] saga 输出为空，保留旧文');
      return;
    }

    // v0.4.3 质量守卫：退化输出拒收，保留旧文（长度过短 / 单事件改写）
    // 实测：事故输出 85 字、仅与 1 条事件共享≥3 bigram；好弧线 >150 字、覆盖多条事件。
    let rejected = '', reason = '';
    if (out.length < SAGA_MIN_OUTPUT_LEN) {
      rejected = '过短';
      reason = `${out.length}字 < ${SAGA_MIN_OUTPUT_LEN}`;
    } else {
      const outSet = bigramSet(out);
      let covered = 0;
      for (const e of all) {
        let shared = 0;
        for (const b of bigramSet(e.fact)) if (outSet.has(b)) shared++;
        if (shared >= SAGA_COVER_SHARED) covered++;
      }
      if (covered < SAGA_MIN_COVERED) {
        rejected = '单事件改写';
        reason = `仅覆盖 ${covered} 条事件`;
      }
    }

    if (rejected) {
      console.log(`[distill] ⚠️ saga 退化输出拒收（${rejected}: ${reason}），保留旧文并冷却`);
      if (index.saga) index.saga.updated = new Date().toISOString(); // 冷却，防反复触发重试；待新事件积累再重试
      return;
    }

    // 判断是否需要 [进行中] 标记
    const now = new Date();
    const latestDate = activeEvents[activeEvents.length - 1]?.date;
    let inProgress = false;
    if (latestDate) {
      const hoursSince = (now - new Date(latestDate)) / 3600000;
      inProgress = hoursSince < IN_PROGRESS_HOURS;
    }

    index.saga = {
      text: out,
      updated: new Date().toISOString(),
      inProgress,
      lastConversationDate: latestDate || index.saga?.lastConversationDate
    };
    console.log(`[distill] saga 已更新 (${out.length} 字${inProgress ? ', 进行中' : ''})`);
  } catch (e) {
    console.log(`[distill] saga 生成失败: ${e.message}`);
  }
}

module.exports = { shouldUpdateSaga, generateSaga };
