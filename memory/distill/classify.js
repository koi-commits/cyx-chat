// distill 拆分（M4.1）— 分类层：classifyFacts（API）+ classifyHeuristic（启发式兜底）。
// 依赖：api（callClaudeSmall）、text（normalizeEntity）。

const { callClaudeSmall } = require('./api');
const { normalizeEntity } = require('./text');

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

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const result = await callClaudeSmall(prompt, 2000);
      const jsonMatch = result.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        let jsonStr = jsonMatch[0];
        jsonStr = jsonStr.replace(/,(\s*[}\]])/g, '$1');
        jsonStr = jsonStr.replace(/:\s*([^{}\[\]",\s]+)/g, (m, v) => {
          if (v === 'true' || v === 'false' || v === 'null' || !isNaN(v)) return m;
          return `: "${v}"`;
        });
        const parsed = JSON.parse(jsonStr);
        if (Array.isArray(parsed) && parsed.length > 0) {
          for (const it of parsed) {
            if (it.entity) it.entity = normalizeEntity(it.entity, it.fact);
          }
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

    for (const name of knownPeople) {
      if (fact.includes(name)) { category = 'people'; entity = name; break; }
    }
    if (category === 'facts') {
      for (const w of eventWords) {
        if (fact.includes(w)) { category = 'events'; entity = w; break; }
      }
    }
    if (category === 'facts') {
      for (const w of preferenceWords) {
        if (fact.includes(w)) { category = 'preferences'; break; }
      }
    }

    const keywords = [];
    const nounMatch = fact.match(/[一-龥]{2,4}/g);
    if (nounMatch) {
      keywords.push(...nounMatch.filter(w => w.length >= 2).slice(0, 5));
    }

    entries.push({ category, entity: normalizeEntity(entity, fact), fact: fact.slice(0, 80), keywords });
  }

  console.log(`[distill] 启发式分类: ${entries.length} 条`);
  return entries;
}

module.exports = { classifyFacts, classifyHeuristic };
