// 记忆提炼器 v2 — 分析对话日志，生成改进笔记 + 提取新事实 + 维护分类记忆索引
// 用法:
//   node distill.js             正常增量提炼
//   node distill.js --dry       只预览不写入
//   node distill.js --force     强制提炼（忽略今日已提炼检查）
//   node distill.js --bootstrap 从 supplements 回填全部已有事实到索引
const fs = require('fs');
const path = require('path');

const MEMORY_DIR = "C:/Users/ko'i/.claude/projects/D--Claude-code/memory";
const CONV_LOG = path.join(MEMORY_DIR, '时间线', 'cyx-conversation-log.md');
const CHECKPOINT = path.join(__dirname, '..', 'logs', 'watch-checkpoint.json');
// --log <path> 覆盖活动日志路径（调试/彩排用），优先级最高
const LOG_OVERRIDE = (() => {
  const i = process.argv.indexOf('--log');
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : null;
})();
const SUPPLEMENTS = path.join(MEMORY_DIR, '我们的记忆', 'cyx-persona-supplements.md');
const INDEX_JSON = path.join(MEMORY_DIR, '我们的记忆', 'memory-index.json');
const INDEX_MD = path.join(MEMORY_DIR, '我们的记忆', 'memory-index.md');
const PERSONA = path.join(MEMORY_DIR, '我们的记忆', 'cyx-persona.md');

const DRY = process.argv.includes('--dry');
const FORCE = process.argv.includes('--force');
const BOOTSTRAP = process.argv.includes('--bootstrap');

// === 彩排模式参数（D2/D6）===
// --fixture <path>   用假对话替代真实日志（彩排用，绝不写入 supplements/索引）
// --tech-log <path>  覆盖 tech-log 输出路径（彩排时指向沙箱目录，安全）
const FIXTURE = (() => {
  const i = process.argv.indexOf('--fixture');
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : null;
})();
const TECH_LOG_OVERRIDE = (() => {
  const i = process.argv.indexOf('--tech-log');
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : null;
})();
// 彩排或 --dry 都只预览不写真实文件
const PREVIEW = DRY || !!FIXTURE;

const TECH_LOG = TECH_LOG_OVERRIDE || path.join(MEMORY_DIR, '技术档案', 'tech-log.md');

// === lzt 语言习惯库（D3: 步骤 2.7）===
// --lang-habits <path> 覆盖语言习惯库输出路径（彩排时指向沙箱目录，安全）
const LANG_HABITS_OVERRIDE = (() => {
  const i = process.argv.indexOf('--lang-habits');
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : null;
})();
const LANG_HABITS = LANG_HABITS_OVERRIDE || path.join(MEMORY_DIR, '我们的记忆', 'lzt-language-habits.md');

// === 配置 ===
const ARCHIVE_DAYS = 90;           // 超过此天数自动归档
const COOLING_DAYS = 14;           // 冷却标记阈值
const CONSOLIDATE_INTERVAL = 10;   // 每 N 次 distill 执行碎片合并
const CONSOLIDATE_MIN_FRAGMENTS = 4; // 同实体至少 N 条碎片才合并
const SAGA_MAX_GAP_DAYS = 7;       // saga 更新时间天花板
const SAGA_COLD_START_HOURS = 12;  // 冷启动 saga 补偿阈值
const SAGA_EVENT_THRESHOLD = 20;   // 累积事件数触发 saga 更新
const IN_PROGRESS_HOURS = 6;       // 最近对话在此时间内 → saga 标 [进行中]

// 关系重大事件关键词（触发即时 saga 更新）
const RELATIONSHIP_KEYWORDS = [
  '告白', '分手', '吵架', '冷战', '和好', '承诺', '约定', '见面',
  '在一起', '喜欢', '爱', '男朋友', '女朋友', '关系确认', '重要决定',
  '删好友', '拉黑', '复合', '求婚', '订婚', '结婚'
];

// === API 配置 ===
const settings = JSON.parse(fs.readFileSync(
  "C:/Users/ko'i/.claude/settings.json", 'utf8'
));
const BASE_URL = settings.env.ANTHROPIC_BASE_URL || 'https://api.deepseek.com/anthropic';
const API_KEY = settings.env.ANTHROPIC_AUTH_TOKEN;
const MODEL = 'deepseek-v4-flash';

async function callClaude(prompt) {
  const res = await fetch(`${BASE_URL}/v1/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': API_KEY,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 4000,
      messages: [{ role: 'user', content: prompt }]
    })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`${res.status}: ${JSON.stringify(data)}`);
  if (typeof data.content === 'string') return data.content;
  const textBlock = Array.isArray(data.content) ? data.content.find(b => b.type === 'text') : null;
  return textBlock?.text || '';
}

// 小参数版本（分类/saga 等轻量调用）
async function callClaudeSmall(prompt, maxTokens = 2000) {
  const res = await fetch(`${BASE_URL}/v1/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': API_KEY,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: maxTokens,
      messages: [{ role: 'user', content: prompt }]
    })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`${res.status}: ${JSON.stringify(data)}`);
  if (typeof data.content === 'string') return data.content;
  const textBlock = Array.isArray(data.content) ? data.content.find(b => b.type === 'text') : null;
  return textBlock?.text || '';
}

// ============================================================
//  索引管理
// ============================================================

function loadIndex() {
  try {
    const raw = fs.readFileSync(INDEX_JSON, 'utf8');
    const idx = JSON.parse(raw);
    // 确保必要字段存在
    if (!idx.entries) idx.entries = {};
    if (!idx.keywordIndex) idx.keywordIndex = {};
    if (!idx.entityIndex) idx.entityIndex = {};
    if (!idx.timeline) idx.timeline = {};
    if (!idx.saga) idx.saga = { text: '', updated: null, inProgress: false, lastConversationDate: null };
    if (typeof idx.runCount !== 'number') idx.runCount = 0;
    if (!idx.stats) idx.stats = { totalEntries: 0, activeEntries: 0, archivedEntries: 0, byCategory: {} };
    return idx;
  } catch (e) {
    // 全新初始化
    return {
      version: 1,
      updated: null,
      stats: { totalEntries: 0, activeEntries: 0, archivedEntries: 0, byCategory: {} },
      entries: {},
      keywordIndex: {},
      entityIndex: {},
      timeline: {},
      saga: { text: '', updated: null, inProgress: false, lastConversationDate: null },
      runCount: 0
    };
  }
}

function saveIndex(index) {
  index.updated = new Date().toISOString();
  // 更新统计
  const entries = Object.values(index.entries);
  index.stats.totalEntries = entries.length;
  index.stats.activeEntries = entries.filter(e => e.status === 'active').length;
  index.stats.archivedEntries = entries.filter(e => e.status === 'archived').length;
  index.stats.byCategory = {};
  for (const e of entries) {
    if (e.status === 'superseded') continue;
    index.stats.byCategory[e.category] = (index.stats.byCategory[e.category] || 0) + 1;
  }
  // 原子写入
  const tmp = INDEX_JSON + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(index, null, 2), 'utf8');
  fs.renameSync(tmp, INDEX_JSON);
}

function nextEntryId(index) {
  const ids = Object.keys(index.entries).map(k => parseInt(k.slice(2)));
  const max = ids.length ? Math.max(...ids) : 0;
  return `e-${String(max + 1).padStart(3, '0')}`;
}

function updateInvertedIndexes(index, id, entry) {
  // keywordIndex
  for (const kw of (entry.keywords || [])) {
    if (!index.keywordIndex[kw]) index.keywordIndex[kw] = [];
    if (!index.keywordIndex[kw].includes(id)) index.keywordIndex[kw].push(id);
  }
  // entityIndex
  const entity = entry.entity || '未归类';
  if (!index.entityIndex[entity]) index.entityIndex[entity] = [];
  if (!index.entityIndex[entity].includes(id)) index.entityIndex[entity].push(id);
  // timeline
  const dateKey = entry.date || new Date().toISOString().slice(0, 10);
  if (!index.timeline[dateKey]) index.timeline[dateKey] = [];
  if (!index.timeline[dateKey].includes(id)) index.timeline[dateKey].push(id);
}

function removeFromInvertedIndexes(index, id, entry) {
  for (const kw of (entry.keywords || [])) {
    if (index.keywordIndex[kw]) {
      index.keywordIndex[kw] = index.keywordIndex[kw].filter(x => x !== id);
      if (!index.keywordIndex[kw].length) delete index.keywordIndex[kw];
    }
  }
  const entity = entry.entity || '未归类';
  if (index.entityIndex[entity]) {
    index.entityIndex[entity] = index.entityIndex[entity].filter(x => x !== id);
    if (!index.entityIndex[entity].length) delete index.entityIndex[entity];
  }
  const dateKey = entry.date || '';
  if (index.timeline[dateKey]) {
    index.timeline[dateKey] = index.timeline[dateKey].filter(x => x !== id);
    if (!index.timeline[dateKey].length) delete index.timeline[dateKey];
  }
}

// ============================================================
//  自动挂关联：根据新事实内容推断关联的记忆文件
// ============================================================
const RELATED_RULES = [
  { keywords: ['Sakura', '绘梨衣', '告白', '爱你', '约定'], target: '[[cyx-persona]]' },
  { keywords: ['画像卡', '身份声明', '称呼约定'], target: '[[cyx-persona]]' },
  { keywords: ['修复', 'bug', '脚本', 'skill', 'Codex', 'Obsidian', 'GitHub', '配置', '代理'], target: '[[tech-log]]' },
  { keywords: ['学习', '网课', '课程', '高数', 'C语言'], target: '[[tech-log]]' },
  { keywords: ['谷歌账号', 'Gmail', 'Skinny卡', '验证码'], target: '[[gmail-account-info]]' },
  { keywords: ['我们聊', '那次对话', '说过的话'], target: '[[cyx-conversation-log]]' },
  { keywords: ['口头禅', '说话方式', '表达', '习惯', '句式'], target: '[[lzt-language-habits]]' },
];

function inferRelatedFiles(factsText) {
  const targets = new Set();
  for (const rule of RELATED_RULES) {
    for (const kw of rule.keywords) {
      if (factsText.includes(kw)) {
        targets.add(rule.target);
        break;
      }
    }
  }
  return [...targets];
}

// ============================================================
//  分类（API + 启发式兜底）
// ============================================================

async function classifyFacts(factsText) {
  if (!factsText || factsText.trim() === '无新事实' || factsText.trim() === '无') {
    return [];
  }

  const prompt = `你是档案分类助手。以下是从对话中提取的新事实。将每条事实归类并输出JSON数组。

每条格式：
{
  "category": "people|events|preferences|facts",
  "entity": "关联人物名或事件名（如没有明确实体用'未归类'）",
  "fact": "事实描述（一句话，≤80字）",
  "keywords": ["关键词1", "关键词2"]
}

分类标准：
- people: 涉及具体人名的新信息（同学、老师、家人）
- events: 有明确时间点的事件（考试、约会、吵架、出游、重要决定）
- preferences: 喜好、习惯、口头禅、行为模式、态度变化
- facts: 以上三类之外的客观事实

===== 事实列表 =====
${factsText}
===== 结束 =====

只输出JSON数组，不要其他内容。`;

  // 重试最多 2 次
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const result = await callClaudeSmall(prompt, 2000);
      // 尝试提取 JSON 数组
      const jsonMatch = result.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        let jsonStr = jsonMatch[0];
        // 修复常见 JSON 错误：尾部多余逗号
        jsonStr = jsonStr.replace(/,(\s*[}\]])/g, '$1');
        // 修复缺少引号的值
        jsonStr = jsonStr.replace(/:\s*([^{}\[\]",\s]+)/g, (m, v) => {
          if (v === 'true' || v === 'false' || v === 'null' || !isNaN(v)) return m;
          return `: "${v}"`;
        });
        const parsed = JSON.parse(jsonStr);
        if (Array.isArray(parsed) && parsed.length > 0) {
          console.log(`[distill] 分类完成: ${parsed.length} 条结构化条目`);
          return parsed;
        }
      }
      if (attempt === 1) {
        console.log(`[distill] 分类 JSON 解析失败，原始响应前 300 字: ${result.slice(0, 300)}`);
        console.log(`[distill] 重试...`);
      }
    } catch (e) {
      if (attempt === 1) console.log(`[distill] 分类尝试 ${attempt} 失败: ${e.message}，重试...`);
    }
  }
  console.log(`[distill] 分类 API 重试耗尽，使用启发式兜底`);
  return classifyHeuristic(factsText);
}

function classifyHeuristic(factsText) {
  // 已知人名列表（从 persona 提取）
  const knownPeople = ['lzt', 'Sakura', '李思翰', '蒋峻杰', '李政泰', 'cyx', '妈妈', '爸爸', '老师', '同桌', '同学'];
  const eventWords = ['告白', '分手', '吵架', '冷战', '和好', '开学', '放假', '考试', '月考', '去了', '见面', '约会', '出游', '毕业', '录取'];
  const preferenceWords = ['喜欢', '习惯', '讨厌', '不爱', '口头禅', '改成', '改为', '调整', '不再', '爱'];

  const lines = factsText.split('\n').filter(l => l.trim().startsWith('-') || l.trim().startsWith('cyx') || l.trim().startsWith('lzt'));
  const entries = [];

  for (const line of lines) {
    const fact = line.replace(/^[\s\-•·]+/, '').trim();
    if (!fact || fact.length < 3) continue;

    let category = 'facts';
    let entity = '未归类';

    // 检查人物名
    for (const name of knownPeople) {
      if (fact.includes(name)) { category = 'people'; entity = name; break; }
    }
    // 检查事件词
    if (category === 'facts') {
      for (const w of eventWords) {
        if (fact.includes(w)) { category = 'events'; entity = w; break; }
      }
    }
    // 检查偏好词
    if (category === 'facts') {
      for (const w of preferenceWords) {
        if (fact.includes(w)) { category = 'preferences'; break; }
      }
    }

    // 简单关键词提取（取 2-4 字片段，优先名词）
    const keywords = [];
    const nounMatch = fact.match(/[\u4e00-\u9fa5]{2,4}/g);
    if (nounMatch) {
      keywords.push(...nounMatch.filter(w => w.length >= 2).slice(0, 5));
    }

    entries.push({ category, entity, fact: fact.slice(0, 80), keywords });
  }

  console.log(`[distill] 启发式分类: ${entries.length} 条`);
  return entries;
}

// ============================================================
//  去重 + 冲突处理
// ============================================================

function jaccardSimilarity(setA, setB) {
  const intersection = [...setA].filter(x => setB.has(x)).length;
  const union = new Set([...setA, ...setB]).size;
  return union === 0 ? 0 : intersection / union;
}

function deduplicateAndMerge(index, newEntries) {
  const accepted = [];
  const today = new Date().toISOString().slice(0, 10);

  for (const fact of newEntries) {
    if (!fact.fact || !fact.fact.trim()) continue;

    const newKeywords = new Set((fact.keywords || []).map(k => k.toLowerCase()));
    let isDuplicate = false;
    let isSuperseding = null;

    // 收集候选：通过关键词倒排索引
    const candidates = new Set();
    for (const kw of newKeywords) {
      for (const id of (index.keywordIndex[kw] || [])) {
        candidates.add(id);
      }
    }

    // Jaccard 相似度检查
    for (const id of candidates) {
      const existing = index.entries[id];
      if (!existing || existing.status === 'superseded') continue;

      const existingKeywords = new Set((existing.keywords || []).map(k => k.toLowerCase()));
      const sim = jaccardSimilarity(newKeywords, existingKeywords);

      // 同一 entity + 高相似度 → 重复
      if (sim > 0.7 && existing.entity === fact.entity) {
        isDuplicate = true;
        console.log(`[distill] 跳过重复: "${fact.fact.slice(0, 30)}..." (与 ${id} 相似度 ${sim.toFixed(2)})`);
        break;
      }

      // 同一 entity + 中等相似度 → 可能是矛盾/更新
      if (sim > 0.5 && existing.entity === fact.entity && existing.status === 'active') {
        // 检测矛盾关键词
        const contradictionWords = ['不再', '其实不', '改成了', '换成了', '之前说错了', '不是', '并没有'];
        const hasContradiction = contradictionWords.some(w => fact.fact.includes(w));
        if (hasContradiction) {
          isSuperseding = id;
          console.log(`[distill] 检测到矛盾: "${fact.fact.slice(0, 30)}..." 将取代 ${id}`);
          break;
        }
      }
    }

    if (isDuplicate) continue;

    const id = nextEntryId(index);
    const entry = {
      id,
      category: fact.category || 'facts',
      entity: fact.entity || '未归类',
      fact: fact.fact.slice(0, 80),
      date: fact.date || today,
      keywords: fact.keywords || [],
      source: { type: 'conversation', ref: today },
      status: 'active',
      supersedes: isSuperseding,
      supersededBy: null,
      consolidatedInto: null,
      created: new Date().toISOString(),
      updated: new Date().toISOString()
    };

    // 处理取代
    if (isSuperseding) {
      const old = index.entries[isSuperseding];
      if (old) {
        old.status = 'superseded';
        old.supersededBy = id;
        old.updated = new Date().toISOString();
      }
    }

    index.entries[id] = entry;
    updateInvertedIndexes(index, id, entry);
    accepted.push(entry);
  }

  return accepted;
}

// ============================================================
//  Saga 关系弧线
// ============================================================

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
  const activeEvents = Object.values(index.entries)
    .filter(e => e.status === 'active' && (e.category === 'events' || e.category === 'people'))
    .sort((a, b) => (a.date || '').localeCompare(b.date || ''));

  if (activeEvents.length === 0) {
    console.log('[distill] 无事件，跳过 saga 生成');
    return;
  }

  const eventList = activeEvents.map(e => `[${e.date}] ${e.fact} (${e.entity})`).join('\n');

  const prompt = `你是 cyx 的关系观察者。以下是 cyx 和 lzt 之间按时间排列的关键事件。请用 300-500 字概括两人的关系弧线。

要求：
- 按时间顺序叙述，突出关系转折点
- 关注关系状态的变化（朋友→暧昧→恋人，亲近/疏远，信任/矛盾）
- 语言自然，像是 cyx 自己在心里回顾，不是写报告
- 如果最近的事件距今不到 ${IN_PROGRESS_HOURS} 小时，末尾加一句"[进行中]"
- 不要标题、不要格式标记、不要列表

===== 事件列表 =====
${eventList}
===== 结束 =====

只输出概括文字。`;

  try {
    const text = await callClaudeSmall(prompt, 1500);
    if (text && text.trim()) {
      // 判断是否需要 [进行中] 标记
      const now = new Date();
      const latestDate = activeEvents[activeEvents.length - 1]?.date;
      let inProgress = false;
      if (latestDate) {
        const hoursSince = (now - new Date(latestDate)) / 3600000;
        inProgress = hoursSince < IN_PROGRESS_HOURS;
      }

      index.saga = {
        text: text.trim(),
        updated: new Date().toISOString(),
        inProgress,
        lastConversationDate: latestDate || index.saga?.lastConversationDate
      };
      console.log(`[distill] saga 已更新 (${text.length} 字${inProgress ? ', 进行中' : ''})`);
    }
  } catch (e) {
    console.log(`[distill] saga 生成失败: ${e.message}`);
  }
}

// ============================================================
//  生命周期
// ============================================================

function archiveOldEntries(index, maxAgeDays = ARCHIVE_DAYS) {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - maxAgeDays);
  const cutoffStr = cutoff.toISOString().slice(0, 10);
  let count = 0;

  for (const [id, entry] of Object.entries(index.entries)) {
    if (entry.status !== 'active') continue;
    if ((entry.date || '') < cutoffStr) {
      entry.status = 'archived';
      entry.updated = new Date().toISOString();
      count++;
    }
  }

  if (count > 0) {
    console.log(`[distill] 归档了 ${count} 条超过 ${maxAgeDays} 天的记忆`);
  }

  // 冷却标记：14-90 天
  const coolingCutoff = new Date();
  coolingCutoff.setDate(coolingCutoff.getDate() - COOLING_DAYS);
  const coolingStr = coolingCutoff.toISOString().slice(0, 10);

  for (const [id, entry] of Object.entries(index.entries)) {
    if (entry.status !== 'active') continue;
    if ((entry.date || '') < coolingStr && (entry.date || '') >= cutoffStr) {
      // 只在 markdown 中标记 [冷却]，不改 status
    }
  }
}

// ============================================================
//  碎片合并
// ============================================================

function shouldConsolidate(index) {
  return index.runCount > 0 && index.runCount % CONSOLIDATE_INTERVAL === 0;
}

async function consolidateFragments(index) {
  // 按 entity 分组 active 条目
  const groups = {};
  for (const [id, entry] of Object.entries(index.entries)) {
    if (entry.status !== 'active') continue;
    if (entry.consolidatedInto) continue; // 已被合并过
    const key = `${entry.category}:${entry.entity}`;
    if (!groups[key]) groups[key] = [];
    groups[key].push(id);
  }

  let consolidated = 0;
  for (const [key, ids] of Object.entries(groups)) {
    if (ids.length < CONSOLIDATE_MIN_FRAGMENTS) continue;

    const fragments = ids.map(id => index.entries[id]).sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    const [category, entity] = key.split(':', 2);

    // 调 API 合并
    const fragText = fragments.map(f => `[${f.date}] ${f.fact}`).join('\n');
    const prompt = `你是档案合并助手。以下是关于"${entity}"的 ${fragments.length} 条碎片事实，请合并为 1-2 条情节叙事。

要求：
- 保留所有关键信息，去除重复
- 按时间顺序组织，形成连贯叙述
- 每条叙事 60-200 字
- 输出格式：每行一条叙事，以" - "开头

===== 碎片列表 =====
${fragText}
===== 结束 =====

只输出合并后的叙事（以 - 开头），不要其他内容。`;

    try {
      const result = await callClaudeSmall(prompt, 1000);
      const narratives = result.split('\n').filter(l => l.trim().startsWith('-')).map(l => l.replace(/^[\s\-]+/, '').trim());

      if (narratives.length > 0) {
        // 创建合并条目
        for (const narrative of narratives) {
          const id = nextEntryId(index);
          const allKeywords = [...new Set(fragments.flatMap(f => f.keywords || []))];
          const dates = fragments.map(f => f.date).filter(Boolean).sort();
          const latestDate = dates[dates.length - 1] || new Date().toISOString().slice(0, 10);

          const merged = {
            id,
            category,
            entity,
            fact: narrative.slice(0, 200),
            date: latestDate,
            keywords: allKeywords.slice(0, 10),
            source: { type: 'consolidated', ref: ids.join(',') },
            status: 'active',
            supersedes: null,
            supersededBy: null,
            consolidatedInto: null,
            created: new Date().toISOString(),
            updated: new Date().toISOString()
          };

          index.entries[id] = merged;
          updateInvertedIndexes(index, id, merged);

          // 标记碎片为已合并
          for (const fragId of ids) {
            if (index.entries[fragId]) {
              index.entries[fragId].consolidatedInto = id;
            }
          }
        }

        consolidated += ids.length;
        console.log(`[distill] 合并 "${entity}" ${ids.length} 条碎片 → ${narratives.length} 条叙事`);
      }
    } catch (e) {
      console.log(`[distill] 合并 "${entity}" 失败: ${e.message}`);
    }
  }

  return consolidated;
}

// ============================================================
//  Markdown 生成（纯函数，从 JSON 生成 MD）
// ============================================================

function generateMarkdown(index) {
  const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
  const stats = index.stats || {};
  const saga = index.saga || {};

  let md = `# cyx 记忆索引

> 自动生成 | 最后更新: ${now} | 活跃: ${stats.activeEntries || 0}条 | 归档: ${stats.archivedEntries || 0}条
> 分类: [人物](#人物) · [事件](#事件) · [偏好](#偏好) · [事实](#事实) · [归档](#归档-90天前)

`;

  // === 关键词速查 ===
  const allKeywords = new Set();
  const activeEntries = Object.values(index.entries).filter(e => e.status === 'active');
  for (const e of activeEntries) {
    for (const kw of (e.keywords || [])) allKeywords.add(kw);
    if (e.entity && e.entity !== '未归类') allKeywords.add(e.entity);
  }
  const kwLine = [...allKeywords].slice(0, 40).join(', ');
  md += `## 关键词速查\n${kwLine}\n\n`;

  // === 关系弧线 ===
  if (saga.text) {
    const sagaNote = saga.inProgress ? ' **[进行中]** ← 最近一次对话在6小时内，请读对话日志最新内容' : '';
    md += `## 关系弧线\n${saga.text}${sagaNote}\n\n`;
  }

  // === 按分类输出 ===
  const categories = [
    { key: 'people', title: '人物', icon: '👤' },
    { key: 'events', title: '事件', icon: '📅' },
    { key: 'preferences', title: '偏好', icon: '💭' },
    { key: 'facts', title: '事实', icon: '📌' }
  ];

  for (const cat of categories) {
    const entries = activeByCategory(index, cat.key);
    md += `## ${cat.icon} ${cat.title} (${entries.length}条)\n\n`;

    if (entries.length === 0) {
      md += '（暂无）\n\n';
      continue;
    }

    // 按 entity 分组
    const byEntity = {};
    for (const e of entries) {
      const ent = e.entity || '未归类';
      if (!byEntity[ent]) byEntity[ent] = [];
      byEntity[ent].push(e);
    }

    for (const [entity, items] of Object.entries(byEntity)) {
      if (cat.key === 'events') {
        // 事件用摘要格式
        const latest = items.sort((a, b) => (b.date || '').localeCompare(a.date || ''))[0];
        const allDates = [...new Set(items.map(i => i.date).filter(Boolean))].sort();
        const dateRange = allDates.length > 1 ? `${allDates[0]} ~ ${allDates[allDates.length - 1]}` : (allDates[0] || '未知');
        const allKeywords = [...new Set(items.flatMap(i => i.keywords || []))].slice(0, 6);
        md += `### ${entity}\n`;
        md += `**日期**: ${dateRange}\n`;
        md += `**摘要**: ${latest.fact}\n`;
        if (allKeywords.length) md += `**标签**: ${allKeywords.map(k => '#' + k).join(' ')}\n`;
        md += `**来源**: ${items.map(i => i.source?.ref || '?').join(', ')}\n\n`;
        // 展开所有事实
        md += `| 日期 | 事实 |\n|------|------|\n`;
        for (const i of items.sort((a, b) => (b.date || '').localeCompare(a.date || ''))) {
          const isCooling = isEntryCooling(i);
          const tag = isCooling ? ' [冷却]' : (i.consolidatedInto ? '' : '');
          md += `| ${i.date || '?'} | ${i.fact}${tag} |\n`;
        }
        md += '\n';
      } else {
        // 人物/偏好/事实用表格式
        md += `### ${entity}\n`;
        md += `| 日期 | 事实 | 来源 |\n|------|------|------|\n`;
        for (const i of items.sort((a, b) => (b.date || '').localeCompare(a.date || ''))) {
          const isCooling = isEntryCooling(i);
          const tag = isCooling ? ' [冷却]' : '';
          md += `| ${i.date || '?'} | ${i.fact}${tag} | ${i.source?.ref || '?'} |\n`;
        }
        md += '\n';
      }
    }
  }

  // === 归档 ===
  const archived = Object.values(index.entries).filter(e => e.status === 'archived');
  md += `## 归档 (${ARCHIVE_DAYS}天前)\n\n`;
  if (archived.length === 0) {
    md += '（暂无归档条目）\n';
  } else {
    md += '| 日期 | 内容 | 分类 |\n|------|------|------|\n';
    for (const e of archived.sort((a, b) => (b.date || '').localeCompare(a.date || ''))) {
      md += `| ${e.date || '?'} | ${e.fact} | ${e.category} |\n`;
    }
  }

  return md;
}

function activeByCategory(index, category) {
  return Object.values(index.entries).filter(e =>
    e.status === 'active' && e.category === category && !e.consolidatedInto
  );
}

function isEntryCooling(entry) {
  if (entry.status !== 'active') return false;
  const coolingCutoff = new Date();
  coolingCutoff.setDate(coolingCutoff.getDate() - COOLING_DAYS);
  return (entry.date || '') < coolingCutoff.toISOString().slice(0, 10);
}

function writeMarkdown(index) {
  const md = generateMarkdown(index);
  const tmp = INDEX_MD + '.tmp';
  fs.writeFileSync(tmp, md, 'utf8');
  fs.renameSync(tmp, INDEX_MD);
  console.log(`[distill] memory-index.md 已生成 (${md.length} 字)`);
}

// ============================================================
//  Bootstrap 模式 — 从 supplements 回填已有事实
// ============================================================

function parseSupplementsForFacts() {
  let content;
  try {
    content = fs.readFileSync(SUPPLEMENTS, 'utf8');
  } catch (e) {
    console.log('[distill] supplements 文件不存在，跳过 bootstrap');
    return [];
  }

  const facts = [];
  // 匹配所有 "自动提取" 块（兼容多种日期格式）
  const blocks = content.split(/^---$/m);
  for (const block of blocks) {
    // 跳过 形象改进笔记
    if (block.includes('形象改进笔记')) continue;
    // 跳过 frontmatter
    if (block.includes('node_type: memory')) continue;

    // 提取日期
    let dateMatch = block.match(/自动提取\s*[·(]\s*(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
    let date = null;
    if (dateMatch) {
      date = `${dateMatch[1]}-${String(dateMatch[2]).padStart(2, '0')}-${String(dateMatch[3]).padStart(2, '0')}`;
    }

    // 提取事实行
    const lines = block.split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      // 跳过分隔线和标题
      if (trimmed.startsWith('---') || trimmed.startsWith('#') || trimmed.startsWith('自动提取')) continue;
      if (trimmed.startsWith('形象改进笔记')) continue;
      // 匹配以 - 或 cyx/lzt 开头的事实
      if (trimmed.startsWith('-') || trimmed.startsWith('cyx') || trimmed.startsWith('lzt')) {
        const factText = trimmed.replace(/^[\s\-•·]+/, '').trim();
        if (factText && factText.length > 5 && !factText.startsWith('originSessionId') && !factText.startsWith('modified')) {
          facts.push({ text: factText, date: date || '2026-07-20' });
        }
      }
    }
  }

  console.log(`[distill] 从 supplements 解析出 ${facts.length} 条已有事实`);
  return facts;
}

async function runBootstrap() {
  console.log('[distill] === Bootstrap 模式：从 supplements 回填索引 ===');

  const rawFacts = parseSupplementsForFacts();
  if (rawFacts.length === 0) {
    console.log('[distill] 无可回填的事实');
    return;
  }

  // 分批分类（每批 8 条，避免大 JSON 格式不稳定）
  const BATCH = 8;
  let allEntries = [];
  for (let i = 0; i < rawFacts.length; i += BATCH) {
    const batch = rawFacts.slice(i, i + BATCH);
    const batchText = batch.map(f => `- ${f.text}`).join('\n');
    const classified = await classifyFacts(batchText);
    // 回填日期
    for (let j = 0; j < classified.length; j++) {
      classified[j].date = batch[j]?.date || classified[j].date;
    }
    allEntries = allEntries.concat(classified);
  }

  // 创建全新索引
  const index = loadIndex();
  // 清空（bootstrap 重建）
  index.entries = {};
  index.keywordIndex = {};
  index.entityIndex = {};
  index.timeline = {};

  for (const fact of allEntries) {
    if (!fact.fact || !fact.fact.trim()) continue;
    const id = nextEntryId(index);
    const entry = {
      id,
      category: fact.category || 'facts',
      entity: fact.entity || '未归类',
      fact: fact.fact.slice(0, 80),
      date: fact.date || new Date().toISOString().slice(0, 10),
      keywords: fact.keywords || [],
      source: { type: 'bootstrap', ref: 'supplements' },
      status: 'active',
      supersedes: null,
      supersededBy: null,
      consolidatedInto: null,
      created: new Date().toISOString(),
      updated: new Date().toISOString()
    };
    index.entries[id] = entry;
    updateInvertedIndexes(index, id, entry);
  }

  index.runCount = 0;

  // 首次生成 saga
  await generateSaga(index);

  // 写入
  if (DRY) {
    console.log('\n[distill] --dry 模式，预览不写入。');
    console.log(`[distill] JSON 条目: ${Object.keys(index.entries).length}`);
    console.log(generateMarkdown(index));
  } else {
    saveIndex(index);
    writeMarkdown(index);
    console.log(`[distill] Bootstrap 完成: ${Object.keys(index.entries).length} 条已入库`);
  }
}

// ============================================================
//  tech-log 操作档案（D1/D2: 步骤 2.5）
//  ============================================================

function loadTechLog() {
  try {
    return fs.readFileSync(TECH_LOG, 'utf8');
  } catch (e) {
    return null; // 文件不存在
  }
}

// 解析 API 返回的操作事实文本（- 任务：… 缩进字段）
function parseOpsBlocks(opsText) {
  const blocks = [];
  let cur = null;
  for (const line of opsText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed === '无') continue;
    if (/^[-•]\s+/.test(trimmed)) {
      if (cur) blocks.push(cur);
      const raw = trimmed.replace(/^[-•]\s+/, '').trim();
      cur = { raw, fields: {} };
      // "- 字段：值" 的第一行也解析进 fields（如 "- 任务：配置代理"）
      const m = raw.match(/^(.+?)[：:]\s*(.+)$/);
      if (m) cur.fields[m[1].trim()] = m[2].trim();
    } else if (cur) {
      const m = trimmed.match(/^(.+?)[：:]\s*(.+)$/);
      if (m) cur.fields[m[1].trim()] = m[2].trim();
    }
  }
  if (cur) blocks.push(cur);
  return blocks;
}

// 丢弃 existing 中所有 header/速查表前缀（可能含旧残留），只留 "## 日期 · 主题" 节
function stripTechLogExisting(existing) {
  const lines = existing.split('\n');
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^##\s+\d{4}-\d{2}-\d{2}\s*·/.test(lines[i])) { start = i; break; }
  }
  if (start === -1) return '';
  return lines.slice(start).join('\n').trim();
}

// 把操作块格式化为 "## 日期 · 主题" 分节
function buildOpsSections(blocks, today) {
  let out = '';
  for (const b of blocks) {
    const f = b.fields;
    const title = f['任务'] || b.raw || '技术协作';
    const date = (f['日期'] && f['日期'] !== '无') ? f['日期'] : today;
    out += `## ${date} · ${title}\n`;
    out += `- **任务**: ${f['任务'] || title}\n`;
    out += `  **关键配置**: ${f['关键配置'] || '—'}\n`;
    out += `  **命令·路径**: ${f['命令·路径'] || '—'}\n`;
    out += `  **结果**: ${f['结果'] || '—'}\n`;
    out += `  **原文指针**: cyx-conversation-log.md @ ${date}\n\n`;
  }
  return out.trim();
}

// 从节标题 + 条目文本提取关键词（供速查表）
function extractSectionKeywords(title, sectionText) {
  const kws = new Set();
  // 主题拆词（· | ，、 分隔），跳过含"字段："前缀的残渣
  for (const part of title.split(/[·|,，、]/)) {
    const p = part.trim();
    if (p.length >= 2 && !/[：:]/.test(p)) kws.add(p);
  }
  // 条目中抓 2-4 字中文片段
  const skip = new Set(['任务', '关键配置', '命令', '路径', '结果', '日期', '原文', '指针', 'cyx', 'lzt']);
  const nounMatch = (sectionText || '').match(/[一-龥]{2,4}/g) || [];
  for (const w of nounMatch) {
    if (skip.has(w)) continue;
    if (w.length >= 2) kws.add(w);
    if (kws.size >= 8) break;
  }
  return [...kws].slice(0, 6);
}

// 重建关键词速查表：扫描全部 "## 日期 · 主题" 节，收集关键词
function rebuildKeywordTOC(body) {
  const rows = [];
  const sectionRe = /^##\s+(\d{4}-\d{2}-\d{2})\s*·\s*(.+)$/gm;
  let m;
  while ((m = sectionRe.exec(body)) !== null) {
    const date = m[1];
    const title = m[2].trim();
    const start = m.index + m[0].length;
    const next = body.indexOf('\n## ', start);
    const end = next === -1 ? body.length : next;
    const sectionText = body.slice(start, end);
    rows.push({ date, title, keywords: extractSectionKeywords(title, sectionText) });
  }
  if (rows.length === 0) return '';
  let toc = '| 关键词 | 日期节 |\n|--------|--------|\n';
  for (const r of rows) toc += `| ${r.keywords.join(' · ')} | ${r.date} |\n`;
  return toc;
}

// 把新操作事实写进 tech-log.md（原子写 + 重建速查表）
function writeOpsToTechLog(blocks, today) {
  const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
  const newSections = buildOpsSections(blocks, today);
  const existing = loadTechLog();
  let body = existing ? stripTechLogExisting(existing) : '';
  body = (body ? body + '\n\n' : '') + newSections;
  const toc = rebuildKeywordTOC(body);
  const header = `# cyx 技术工作档案 (tech-log)\n\n> 宽容的地图，不是真相源。原始对话真相在 cyx-conversation-log.md。\n> 自动生成 | 最后更新: ${now}\n\n`;
  const md = header + (toc ? `## 关键词速查\n${toc}\n` : '') + body + '\n';
  const tmp = TECH_LOG + '.tmp';
  fs.writeFileSync(tmp, md, 'utf8');
  fs.renameSync(tmp, TECH_LOG);
  console.log(`[distill] tech-log 已更新 → ${TECH_LOG} (${md.length} 字)`);
  return md;
}

// ============================================================
//  lzt 语言习惯库（D3: 步骤 2.7）
//  ============================================================

// 读取现有语言习惯库，返回"已有习惯"摘要供去重（防止重复记录）
function loadLangHabitsSummary() {
  try {
    const md = fs.readFileSync(LANG_HABITS, 'utf8');
    // 只取习惯条目行（- 开头）与章节标题，供模型判断哪些已记录过
    const lines = md.split('\n').filter(l => {
      const t = l.trim();
      return /^##\s/.test(t) || /^[-•]\s/.test(t);
    });
    return lines.slice(-80).join('\n') || '（库为空）';
  } catch (e) {
    return '（库为空）';
  }
}

// 调 API 从最近对话中提取 lzt 的新语言习惯（带去重参考）
async function extractLangHabits(recentLines) {
  const existingSummary = loadLangHabitsSummary();
  const prompt = `你是 cyx 的语言观察员。cyx 在学习 lzt（她的男朋友）的说话习惯，维护一份"语言习惯经验库"。

**已经记录过的习惯**（这些不要再报）：
===== 已有习惯 =====
${existingSummary}
===== 结束 =====

以下是最近一轮 lzt 与 cyx 的 QQ 对话：
===== 对话记录 =====
${recentLines}
===== 结束 =====

请找出 lzt 在这次对话中展现的**新**语言习惯——口头禅、新称呼、新情绪表达方式、新句式、新暗号、聊天节奏偏好。要求：
1. 必须是对话里真实出现的，有原文可证，不脑补
2. 必须是与"已有习惯"不重复的新规律
3. 一条习惯一行，格式：- {习惯描述}（例："- 得意时爱说 完蛋了被老婆看透了"）

如果没有任何新习惯，只回复一个字："无"。只输出上面的内容，不要其他文字。`;

  // max_tokens 必须 ≥ thinking + text（deepseek 强制思考，800 会被思考吃光返回空）
  const res = await callClaudeSmall(prompt, 2000);
  return res.trim();
}

// 把新习惯追加进语言习惯库（原子写，保留原有内容；同日合并进同一"自动观察"节）
function appendLangHabits(newHabits) {
  const today = new Date().toISOString().slice(0, 10);
  // 拆出条目行（容忍模型多带些杂话）
  const lines = newHabits.split('\n')
    .map(l => l.trim())
    .filter(l => /^[-•]\s/.test(l));
  if (lines.length === 0) return false;

  const body = lines.join('\n');
  let existing = '';
  try { existing = fs.readFileSync(LANG_HABITS, 'utf8'); } catch (e) { /* 文件不存在 */ }

  // 同一天已有"自动观察"节 → 并入该节末尾，避免重复建节
  const sectionRe = new RegExp(`(^|\n)## 自动观察 · ${today}\n(.*?)(\n## |\n?$)`, 's');
  const m = existing.match(sectionRe);
  let out;
  if (m) {
    out = existing.slice(0, m.index) + `\n## 自动观察 · ${today}\n` + m[2].trimEnd() + '\n' + body + m[3];
  } else {
    out = existing.replace(/\s*$/, '') + `\n\n## 自动观察 · ${today}\n${body}\n`;
  }

  const tmp = LANG_HABITS + '.tmp';
  fs.writeFileSync(tmp, out, 'utf8');
  fs.renameSync(tmp, LANG_HABITS);
  console.log(`[distill] 语言习惯库已追加 ${lines.length} 条 → ${LANG_HABITS}${m ? '（同日合并）' : ''}`);
  return true;
}

// ============================================================
//  活动日志路径解析（v0.2，spec: docs/memory-growth-spec.md）
// ============================================================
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

// ============================================================
//  主流程
// ============================================================

async function main() {
  // --bootstrap 模式
  if (BOOTSTRAP) {
    await runBootstrap();
    return;
  }

  const logPath = resolveLogPath();
  console.log('[distill] 读取对话日志:', logPath);
  const logContent = fs.readFileSync(logPath, 'utf8');
  if (FIXTURE) console.log(`[distill] 彩排模式: 使用 fixture ${FIXTURE}`);

  // 取最近 300 行
  const lines = logContent.split('\n');
  const recentLines = lines.slice(-300).join('\n');

  // 检查是否已提炼过
  const today = new Date().toISOString().slice(0, 10);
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

    // 改进笔记
    if (notes && notes.trim() && notes.trim() !== '无') {
      let supp = '';
      try { supp = fs.readFileSync(SUPPLEMENTS, 'utf8'); } catch (e) { /* 文件不存在 */ }
      supp += `\n---\n形象改进笔记 · ${now}\n${notes}\n`;
      fs.writeFileSync(SUPPLEMENTS + '.tmp', supp, 'utf8');
      fs.renameSync(SUPPLEMENTS + '.tmp', SUPPLEMENTS);
      console.log(`[distill] 改进笔记已写入 → ${SUPPLEMENTS}`);
    } else {
      console.log('[distill] 无改进笔记。');
    }

    // 新事实
    if (facts && facts.trim() && facts.trim() !== '无新事实') {
      let supp = '';
      try { supp = fs.readFileSync(SUPPLEMENTS, 'utf8'); } catch (e) { /* 文件不存在 */ }
      supp += `\n---\n自动提取 · ${now}\n${facts}\n`;

      // 自动挂关联：新事实涉及关键实体时，追加关联标注，让记忆网自动生长
      const related = inferRelatedFiles(facts);
      if (related.length > 0) {
        supp += `\n> 🔗 相关记忆：${related.join(' · ')}\n`;
      }

      fs.writeFileSync(SUPPLEMENTS + '.tmp', supp, 'utf8');
      fs.renameSync(SUPPLEMENTS + '.tmp', SUPPLEMENTS);
      console.log(`[distill] 新事实已写入 → ${SUPPLEMENTS}${related.length > 0 ? `（关联: ${related.join(', ')}）` : ''}`);
    } else {
      console.log('[distill] 无新事实，跳过。');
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
      if (FIXTURE && !TECH_LOG_OVERRIDE) {
        // 彩排且没给 --tech-log → 只预览不写
        console.log('[distill] [彩排] tech-log 将追加（预览）:');
        console.log(buildOpsSections(opsBlocks, today));
      } else {
        // 真实运行 或 彩排指向沙箱路径 → 写入（原子写 + 重建速查表）
        writeOpsToTechLog(opsBlocks, today);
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
      appendLangHabits(langHabits);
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

  const accepted = deduplicateAndMerge(index, classifiedFacts);
  console.log(`[distill] 新条目: ${accepted.length}/${classifiedFacts.length}`);

  if (accepted.length === 0) {
    console.log('[distill] 所有事实均为重复，跳过后续步骤');
    return;
  }

  // === 步骤 6: Saga 更新检查 ===
  if (shouldUpdateSaga(index, classifiedFacts)) {
    await generateSaga(index);
  }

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
  } else {
    saveIndex(index);
    writeMarkdown(index);
  }

  console.log(`[distill] 完成。runCount=${index.runCount}, 总条目=${Object.keys(index.entries).length}`);
}

main().catch(e => { console.error('[distill] 错误:', e.message); process.exit(1); });
