// 记忆提炼器 v2 — 分析对话日志，生成改进笔记 + 提取新事实 + 维护分类记忆索引
// 用法:
//   node distill.js             正常增量提炼
//   node distill.js --dry       只预览不写入
//   node distill.js --force     强制提炼（忽略今日已提炼检查）
//   node distill.js --bootstrap 从 supplements 回填全部已有事实到索引
const fs = require('fs');
const path = require('path');
const { writePid, releasePid } = require('./distill-liveness');
const { fetchWithTimeout } = require('./fetch-timeout');
const { atomicWriteWithBackup, readLatestBackup } = require('./index-backup');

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
const ARCHIVE_JSON = path.join(MEMORY_DIR, '我们的记忆', 'memory-index-archive.json'); // 冷数据分片（archived/superseded/consolidated）
const PERSONA = path.join(MEMORY_DIR, '我们的记忆', 'cyx-persona.md');
const LZT_PERSONA = path.join(MEMORY_DIR, '我们的记忆', 'lzt-persona.md');
const MEMORY_NOW = path.join(MEMORY_DIR, '我们的记忆', 'memory-now.md');

// === memory-now（L2 常驻层，v0.3 新增）===
// 每次唤醒必读的"当前完整自我"：身份锚点 + 关系状态 + 热事实窗口 + 待办线程 + 检索地图。
// 2026-08-14 起热窗口加硬上限（P1 #10）：按条数 cap + 溢出指针，真相仍在 L0 日志/L1 索引，只控 L2 渲染量。
const MEMORY_NOW_HOT_DAYS = 7;          // 热事实窗口天数
const MEMORY_NOW_HOT_CAP = 80;          // 热窗口渲染条数硬上限（超出部分加溢出指针进 L1）
const MEMORY_NOW_THREAD_KEYWORDS = ['约定', '承诺', '答应', '待办', '计划', '之后', '未来', '戒期', '节制', '下周', '开学', '明天', '等会儿']; // 待办线程语义关键词

// === 日期工具 ===
// memory 系统内所有"今天/截止"日期一律按 Asia/Shanghai 计算（对话日志时间戳也是上海时区）。
// 旧代码用 toISOString()（UTC）取日期，凌晨 00:00-08:00 跑批时会比真实日期晚一天（2026-08-08 反馈的"今天是"滞后 bug）。
function todayCN(offsetDays = 0) {
  return new Date(Date.now() - offsetDays * 86400000)
    .toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
}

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
// v0.4.3：saga 质量守卫（2026-08-08 退化事故：模型把 100+ 条事件摆烂成单条 85 字旧事）
const SAGA_MAX_INPUT_EVENTS = 40;  // 输入剪枝：喂给模型的关系事件上限（事件过多→摆烂抓单条）
const SAGA_MIN_OUTPUT_LEN = 150;   // 输出下限：低于此长度视为退化（事故输出仅 85 字）
const SAGA_COVER_SHARED = 3;       // 覆盖率 bigram 阈值：与输出共享 ≥N 个 bigram 算"覆盖了这条事件"
const SAGA_MIN_COVERED = 3;        // 覆盖下限：输出至少覆盖 N 条事件，否则视为单事件改写

// 关系重大事件关键词（触发即时 saga 更新）
const RELATIONSHIP_KEYWORDS = [
  '告白', '分手', '吵架', '冷战', '和好', '承诺', '约定', '见面',
  '在一起', '喜欢', '爱', '男朋友', '女朋友', '关系确认', '重要决定',
  '删好友', '拉黑', '复合', '求婚', '订婚', '结婚'
];

// === 实体归一化 + 去重强化（v0.3） ===
// 根因：同一对情侣被拆成 16 种拼写（cyx与lzt / cyx,lzt / cyx；lzt…），
// 而 deduplicateAndMerge 要求 existing.entity === fact.entity 才算重复 → 碎片化直接破坏去重。
// 这里把碎片拼写归一到规范实体，并在 classify 后强制归一化。
const CANON_ENTITY_MAP = {
  'cyx与lzt': 'cyx↔lzt', 'cyx,lzt': 'cyx↔lzt', 'cyx;lzt': 'cyx↔lzt',
  'cyx, lzt': 'cyx↔lzt', 'lzt, cyx': 'cyx↔lzt', 'cyx和lzt': 'cyx↔lzt',
  'cyx/lzt': 'cyx↔lzt', 'lzt与cyx': 'cyx↔lzt', 'lzt,cyx': 'cyx↔lzt',
  'cyx 和 lzt': 'cyx↔lzt', 'cyx；lzt': 'cyx↔lzt', 'lzt/cyx': 'cyx↔lzt',
  'lzt; cyx': 'cyx↔lzt', 'lzt和cyx': 'cyx↔lzt', 'cyx; lzt': 'cyx↔lzt',
  'cyx与lzt相互称呼': 'cyx↔lzt', 'cyx与lzt吸猫计划': 'cyx↔lzt',
  '吸猫计划': 'cyx↔lzt', 'QQ空间夸赞': 'cyx↔lzt', '情侣头像': 'cyx↔lzt',
  '恋爱经历分享': 'cyx↔lzt', '8月2日晚事件': 'cyx↔lzt', 'cyx的系统代码': 'cyx',
  '余璟瑶, lzt, cyx': '余璟瑶', 'lzt, 余璟瑶, cyx': '余璟瑶'
};

// 事实里同时提到双方名字 + 关系关键词 → 实体应为 cyx↔lzt（纠正单侧误标）
const COUPLE_KEYWORDS = ['互称', '关系', '伴侣', '夫妻', '亲密', '老婆', '老公', '恋人', '恋爱', '约会', '约定', '承诺', '安全词', '戒期', '节制', '精神世界', '在一起', '爱你', '余生'];

// 规范化实体：先查映射，再启发式纠正单侧误标
function normalizeEntity(entity, factText) {
  let e = (entity || '未归类').trim();
  if (CANON_ENTITY_MAP[e]) e = CANON_ENTITY_MAP[e];
  if ((e === 'cyx' || e === 'lzt') && factText) {
    const mentionsBoth = factText.includes('cyx') && factText.includes('lzt');
    const hasCoupleKw = COUPLE_KEYWORDS.some(w => factText.includes(w));
    if (mentionsBoth && hasCoupleKw) e = 'cyx↔lzt';
  }
  // v0.4：未归类 + 提到"两人/二人" + 关系关键词 → 也是 cyx↔lzt（如"两人之间设有安全词"）
  if (e === '未归类' && factText && (factText.includes('两人') || factText.includes('二人')) &&
      COUPLE_KEYWORDS.some(w => factText.includes(w))) {
    e = 'cyx↔lzt';
  }
  return e;
}

// 里程碑 pin（v0.3）：关系性质变化的关键事件永不归档
// 2026-08-14 收紧（P2 #14）：只保留真正的"关系状态转折"词。删掉本关系日常词
// （在一起/答应/安全词/底线/一生/忠诚/初次…）——旧词表命中率远超规格预估，一批日常复述被钉住永不归档，
// 90 天生命周期只能清掉冷事实。安全词/底线 本质是"约定"，已由下方 canonical 合并管，不再当里程碑。
const MILESTONE_KEYWORDS = [
  '告白', '表白', '确立关系', '成为恋人', '确认关系', '关系确立',
  '分手', '复合', '结婚'
];

function isMilestone(entry) {
  const text = ((entry.fact || '') + ' ' + (entry.keywords || []).join(' ')).toLowerCase();
  return MILESTONE_KEYWORDS.some(kw => text.includes(kw));
}

// === 约定类 canonical 合并（v0.4）===
// 病根：durable 约定（安全词/戒期/家规…）被反复重申 → 每次重申都被当成新事实再存一条。
// 只并"纯重申"（主角是约定本身、短句、不掺别的主角）；顺带提/复合（剧本/赌约/活动/性关系…）不并。
const CANON_AGREEMENT_NOUNS = ['安全词', '戒期', '家规', '底线', '铁底线', '兑换券', '暗号', '铁律', '节制', '节制期', '平凡期', '平淡期'];
// 复合主题词：事实里出现说明主角不是约定本身 → 不进 canonical
const CANON_COMPOUND_TOPICS = [
  '剧本', '赌约', '较量', '扮演', '剧情', '活动', '结婚', '计划',
  '挑战', '打赌', '输者', '请喝', '性关系', '姿势', '同意', '仪式',
  // v0.4.1：规则罗列 / 关系状态类 → 约定只是顺带提，不并
  '亲密互动', '戴套', '喊停', '规则', '互称', '恋爱'
];
// 约定专用改动词：优先级高于合并 → 走取代（绝不当备注并进去）
const AGREEMENT_CHANGE_WORDS = ['改成', '换成', '改为', '取消', '废除', '不再是', '调整为'];
// 剥离日期/实体前缀后，短句才算"纯重申"
const PURE_RESTATE_MAX_LEN = 28;

// v0.4.2：约定名词别名——节制期 == 戒期（同一个时间段，只是叫法不同，e-392"8/5晚至下周三"与 e-424 history 同一时段），canonical 归一到戒期
const AGREEMENT_NOUN_ALIAS = { '节制': '戒期', '节制期': '戒期', '平淡期': '平凡期' };
// v0.4.2：内容锚——同约定名词下，共享内容锚≥1 视为同一约定的复述（无论长短/复合）。
// 为什么不用相似度：bigram 对长复述实测只有 0.07~0.30（"戒期结束后双倍收账"vs"破戒双倍偿还"词面差异极大），
// 关键词又被蒸馏切碎（"破戒需双|倍偿还"）不可靠——只能靠语义锚。
const CONTENT_ANCHORS = [
  // 戒期/收账 主题
  '双倍', '收账', '偿还', '记账', '算账', '清心寡欲', '监督', '请喝', '奶茶',
  // 角色扮演 主题
  '角色扮演', '扮演', '剧本', '剧情', '勾引', '老师', '学生', 'sakura', '希希', '师生',
  // 亲密规则（作内容词；名词本体如 安全词/底线 由 CANON_AGREEMENT_NOUNS 处理，不当锚——避免同名词自证重复误并）
  // 注意：手表 不当锚——"安全词+手表"组合出现太普遍（任何带安全词一句的复合条目都含），会把安全词主条误并掉
  '戴套', '喊停', '性行为',
  // 平凡期 主题（关系状态标签 平凡期/平淡期 由 CANON_AGREEMENT_NOUNS 归一，沟通约定锚是核心共享内容）
  '想到啥发啥',
  // 真名/身份 主题（配合 PROPER_NOUN_ANCHORS：真名披露的复述——"廖章涛+真名"组合够独特，不会误并别的）
  '廖章涛', '真名'
];
// v0.4.2：真名类专名——共享≥2内容锚且其中一个是专名，判近重复（约定名词机制覆盖不到的身份披露类）。
// 只放真名/实名（廖章涛/李政泰/余璟瑶），不放昵称（Sakura/希希/绘梨衣 出现太普遍，会误并）。
const PROPER_NOUN_ANCHORS = ['廖章涛', '李政泰', '余璟瑶'];
// 复合长条目（多事实摘要）保护：超过此长度不进锚合并，避免把其中的独特事实一并吞掉
const ANCHOR_MERGE_MAX_LEN = 60;

// 命中哪些约定名词（子串去重：铁底线 命中时不单独算 底线）
function matchAgreementNouns(text) {
  const hits = [];
  for (const n of CANON_AGREEMENT_NOUNS) {
    if ((text || '').includes(n)) hits.push(n);
  }
  return hits.filter(n => !hits.some(other => other !== n && other.includes(n)));
}

// 纯重申 → 返回约定键（约定名词）；否则 null（0/多个约定名词 / 掺复合主题 / 长句复合事实 / 时间尾巴）
function agreementKeyOf(text) {
  if (!text) return null;
  const nouns = matchAgreementNouns(text);
  if (nouns.length !== 1) return null;
  if (CANON_COMPOUND_TOPICS.some(w => text.includes(w))) return null;
  // v0.4.1：时间尾巴紧跟约定名词 → 约定只是背景，主角不是约定（"戒期第4天破戒了"/"戒期快结束了"）→ 独立。
  // 结束类允许可选的"快/即将/马上"前缀（"戒期快结束了我好期待"），通用按名词构造。
  const n = nouns[0];
  if (new RegExp(n + '(快|即将|马上)?就?(结束|过后|期间|之前|之后|第\\d+[天次回夜])').test(text)) return null;
  const dt = distinctiveText(text);
  if (!dt || dt.length > PURE_RESTATE_MAX_LEN) return null;
  return nouns[0];
}

// v0.4.2：时间尾巴守卫（宽松版）——命中"戒期结束后/第N天"等时间尾巴，且其后剩余实质内容 <4 字，
// 才算"约定只是时间背景"（"戒期快结束了"/"戒期第4天破戒了"）；
// "戒期结束后双倍收账"后面跟的是约定内容，不是背景，放行进合并。
function timeTailGuardV2(text) {
  for (const n of CANON_AGREEMENT_NOUNS) {
    if (!(text || '').includes(n)) continue;
    const m = new RegExp(n + '(快|即将|马上)?就?(结束|过后|期间|之前|之后|第\\d+[天次回夜])').exec(text);
    if (m) {
      const after = text.slice(m.index + m[0].length);
      if (distinctiveText(after).length < 4) return true;
    }
  }
  return false;
}

// 两文本都命中的内容锚（去重返回）
function sharedContentAnchors(a, b) {
  const la = (a || '').toLowerCase(), lb = (b || '').toLowerCase();
  return CONTENT_ANCHORS.filter(x => la.includes(x) && lb.includes(x));
}

// v0.4.2：宽松约定键——恰好一个约定名词（别名归一）+ 非时间背景 → 返回归一键；否则 null。
// 不做长短/复合限制（那是 agreementKeyOf 的严格版），配合共享内容锚在调用侧再筛。
function agreementRestatementKeyOf(text) {
  if (!text) return null;
  const nouns = matchAgreementNouns(text);
  if (nouns.length !== 1) return null;
  if (timeTailGuardV2(text)) return null;
  return AGREEMENT_NOUN_ALIAS[nouns[0]] || nouns[0];
}

// v0.4.2：展示层近似重复判定——共享约定名词（别名归一，多名词条目也能判）+ 共享内容锚≥1，
// 或 bigram 高度相似。复合长条目（多事实摘要）长度守卫：任一方 >60 字 → 不判，避免把独特事实藏掉。
// 与数据层合并（恰好一个名词）不同：展示层只看不藏，判得宽一点安全（原文都在索引里）。
function isNearDuplicate(a, b) {
  const ta = a.fact || '', tb = b.fact || '';
  if (!ta || !tb) return false;
  if (ta.length > ANCHOR_MERGE_MAX_LEN || tb.length > ANCHOR_MERGE_MAX_LEN) return false;
  const na = matchAgreementNouns(ta).map(n => AGREEMENT_NOUN_ALIAS[n] || n);
  const nb = matchAgreementNouns(tb).map(n => AGREEMENT_NOUN_ALIAS[n] || n);
  if (na.length && nb.some(n => na.includes(n)) && sharedContentAnchors(ta, tb).length >= 1) return true;
  // 真名/身份类复述：共享≥2内容锚且其中一个是真名专名 → 判近重复（如"告知真名廖章涛+保密"的多措辞变体）
  const shared = sharedContentAnchors(ta, tb);
  if (shared.length >= 2 && shared.some(x => PROPER_NOUN_ANCHORS.includes(x))) return true;
  return factSimilarity({ fact: ta, keywords: a.keywords || [] }, { fact: tb, keywords: b.keywords || [] }) > 0.6;
}

// v0.4.3 展示层：纯称呼断言检测（residue-based）——"互称老婆/老公+通用亲密措辞"这类无区分度的断言折叠用。
// 做法：先 distinctiveText 剥离日期/开头实体/标点，再删称呼词与通用关系措辞；无可识别内容 → 纯称呼断言。
// 刻意保留的区分词（当作残渣，不删）：Sakura / 绘梨衣 / 希希 / 希希老师·学生 / 戒期 / 确立 等——含这些的条目保留。
const PURE_ADDRESS_PHRASES = ['老婆', '老公', '相公', '大人', '小猫老婆', '吸猫的', '宝宝'];
const PURE_GENERIC_FRAMING = ['互称', '以', '关系', '亲密', '处于', '恋人', '恋爱', '情侣', '伴侣', '确认', '明确', '与', '和', '及', '并', '为', '发展', '成', '在', '对话', '中', '的', '相互', '称呼', '彼此', '正式'];
function isPureAddressAssertion(fact) {
  if (!fact) return false;
  if (fact.length > 80) return false; // 只折叠短断言，长条目不碰（温和）
  const low = fact.toLowerCase();
  if (!PURE_ADDRESS_PHRASES.some(w => low.includes(w))) return false; // 不含称呼词不判
  let t = distinctiveText(low);
  t = t.replace(/^[与和及于]?(cyx|lzt)/, ''); // 容差：distinctiveText 对 "cyx 与 lzt"（带空格）只剥开头主语，残留 "与lzt"，这里补剥
  for (const w of PURE_ADDRESS_PHRASES) t = t.split(w).join('');
  for (const w of PURE_GENERIC_FRAMING) t = t.split(w).join('');
  return t === '';
}

// 事实文本归一化 + bigram 集合（中文相似度比关键词 Jaccard 更鲁棒）
function normText(s) {
  return (s || '').replace(/[\s，。、；：,;.!！？?—–\-·'"“”‘’（）()/\\]/g, '').toLowerCase();
}
// 区分性文本：剥离日期表达式 + 开头实体前缀（如"cyx于""cyx与lzt"），
// 防止"共享日期前缀但事实不同"的条目被 bigram-Jaccard 误判为重复。
function distinctiveText(s) {
  let t = (s || '').toLowerCase();
  t = t.replace(/\d{4}[年\-/.]\d{1,2}[月\-/.]\d{1,2}日?/g, '');
  t = t.replace(/(\d{1,2})月(\d{1,2})日/g, '');
  t = t.replace(/\d{4}\d{2}\d{2}/g, '');
  t = t.replace(/^\s*(cyx|lzt|两人|同日|当天|当日|当晚|随后|后来|期间)((与|和|及|于)\s*(lzt|cyx))?[\s,，:：]*/g, '');
  return t.replace(/[\s，。、；：,;.!！？?—–\-·'"“”‘’（）()/\\]/g, '');
}
function bigramSet(s) {
  const t = distinctiveText(s);
  const set = new Set();
  for (let i = 0; i + 1 < t.length; i++) set.add(t.slice(i, i + 2));
  return set;
}
function bigramJaccard(a, b) {
  const sa = bigramSet(a), sb = bigramSet(b);
  const inter = [...sa].filter(x => sb.has(x)).length;
  const union = new Set([...sa, ...sb]).size;
  return union ? inter / union : 0;
}
// 综合相似度：区分性文本 bigram 是主信号，关键词只作弱辅助。
// 陷阱：情侣条目共享大量泛化关键词（互称/老婆/安全词/cyx/lzt），
// 若取 max(kwJ,bigJ)，kwJ 会被虚高到 1.0，把不同事实误判为重复。
// 规则：bigJ≥0.5 直接判重；bigJ≥0.3 且 kwJ 极强(≥0.8)才让 kwJ 加成；否则按 bigJ 定。
function factSimilarity(a, b) {
  const kwA = new Set((a.keywords || []).map(k => k.toLowerCase()));
  const kwB = new Set((b.keywords || []).map(k => k.toLowerCase()));
  const kwJ = jaccardSimilarity(kwA, kwB);
  const bigJ = bigramJaccard(a.fact || '', b.fact || '');
  if (bigJ >= 0.5) return bigJ;
  if (bigJ >= 0.3 && kwJ >= 0.8) return Math.max(bigJ, kwJ * 0.7);
  return bigJ;
}

// v0.4.2：victim 自带的历史（迁移链式合并时出现）也并入 keeper 的 history，时间线不丢
function foldVictimHistory(keep, victim, today) {
  if (!victim || !victim.history || !victim.history.length) return;
  if (!keep.history) keep.history = [];
  for (const h of victim.history) {
    if (!h || !h.fact) continue;
    if (!keep.history.some(x => x.fact === h.fact)) {
      keep.history.push({ id: h.id || null, date: h.date || victim.date || today || '', fact: h.fact, source: h.source || null });
    }
  }
  keep.history.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
}

// 把一条被合并掉的事实追加进 keep 的 history（保留时间线，不丢信息）
function appendHistory(keep, victim, today) {
  if (!keep.history) keep.history = [];
  const date = victim.date || today;
  const fact = victim.fact || '';
  // 已存在完全相同的记录则跳过（防重复追加）
  if (!keep.history.some(h => h.fact === fact)) {
    keep.history.push({ id: victim.id || null, date, fact, source: (victim.source && victim.source.ref) || null });
  }
  // v0.4.2：victim 自带的历史（迁移链式）也并入，时间线不丢
  foldVictimHistory(keep, victim, today);
  keep.history.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
  keep.keywords = [...new Set([...(keep.keywords || []), ...(victim.keywords || [])])];
  if (date > (keep.date || '')) keep.date = date;   // 取最新发生日期
  keep.updated = new Date().toISOString();
}

// v0.4.1：约定重申并入的"完整版升级"——新文本一字不差包含正身且更长 → 新文本顶替正身，
// 旧正身降进 history 最前（带原 date/fact/keywords）；绝不松判（防"手表→手机"误扶正）。
// 不满足升级则按老规矩 appendHistory 进 history。运行时/迁移两处并页共用。
function mergeAgreementRestatement(entry, existing, today) {
  const dtOld = distinctiveText(existing.fact);
  const dtNew = distinctiveText(entry.fact);
  if (dtOld && dtNew.includes(dtOld) && dtNew.length > dtOld.length) {
    const oldMain = {
      id: existing.id,
      date: existing.date,
      fact: existing.fact,
      source: (existing.source && existing.source.ref) || null
    };
    if (!existing.history) existing.history = [];
    if (!existing.history.some(h => h.fact === oldMain.fact)) {
      existing.history.unshift(oldMain);
    }
    existing.history.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    existing.fact = (entry.fact || '').slice(0, 80);
    existing.keywords = [...new Set([...(existing.keywords || []), ...(entry.keywords || [])])];
    if ((entry.date || today) > (existing.date || '')) existing.date = entry.date || today;
    existing.updated = new Date().toISOString();
    foldVictimHistory(existing, entry, today);   // v0.4.2：升级顶替时 entry 自带历史也并入
    return true;
  }
  appendHistory(existing, entry, today);
  return false;
}

// === API 配置 ===
const settings = JSON.parse(fs.readFileSync(
  "C:/Users/ko'i/.claude/settings.json", 'utf8'
));
const BASE_URL = settings.env.ANTHROPIC_BASE_URL || 'https://api.deepseek.com/anthropic';
const API_KEY = settings.env.ANTHROPIC_AUTH_TOKEN;
const MODEL = 'deepseek-v4-flash';

async function callClaude(prompt) {
  const res = await fetchWithTimeout(`${BASE_URL}/v1/messages`, {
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
  const res = await fetchWithTimeout(`${BASE_URL}/v1/messages`, {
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

// 补齐索引必要字段（读入的旧档/备份可能缺字段），返回同一对象。
function normalizeIndex(idx) {
  if (!idx.entries) idx.entries = {};
  if (!idx.keywordIndex) idx.keywordIndex = {};
  if (!idx.entityIndex) idx.entityIndex = {};
  if (!idx.timeline) idx.timeline = {};
  if (!idx.saga) idx.saga = { text: '', updated: null, inProgress: false, lastConversationDate: null };
  if (typeof idx.runCount !== 'number') idx.runCount = 0;
  if (!idx.stats) idx.stats = { totalEntries: 0, activeEntries: 0, archivedEntries: 0, byCategory: {} };
  return idx;
}

function emptyIndex() {
  return normalizeIndex({ version: 1, updated: null, entries: {}, keywordIndex: {}, entityIndex: {}, timeline: {}, runCount: 0 });
}

// indexPath 参数化，测试注入临时路径；默认读真实 INDEX_JSON。
function loadIndex(indexPath = INDEX_JSON) {
  const parse = () => {
    const raw = fs.readFileSync(indexPath, 'utf8');
    return normalizeIndex(JSON.parse(raw));
  };
  try {
    return parse();
  } catch (e) {
    // 索引缺失/损坏 → 先读最新备份恢复，避免静默失忆（issue 06）
    const restored = readLatestBackup(indexPath);
    if (restored !== null) {
      try {
        const idx = normalizeIndex(JSON.parse(restored));
        if (PREVIEW) {
          // 彩排/--dry/--fixture：只读备份进内存，绝不写回磁盘（红线：彩排不污染线上）
          console.log('[distill] [预览] memory-index.json 损坏，仅内存读取最新备份，不写回。');
        } else {
          // 生产：写回治愈（用 tmp→rename 而非 atomicWriteWithBackup，避免把坏档再备份进 .bak-1 覆盖好备份）
          const tmp = indexPath + '.tmp';
          fs.writeFileSync(tmp, JSON.stringify(idx, null, 2), 'utf8');
          fs.renameSync(tmp, indexPath);
          console.log('[distill] memory-index.json 损坏，已从最新备份恢复。');
        }
        return idx;
      } catch (e2) { /* 备份也坏 → 落到全新初始化 */ }
    }
    return emptyIndex();
  }
}

// === 冷数据分片（P2 #15）===
// 主索引只留 active 条目；archived/superseded/consolidated 三类冷数据迁到 memory-index-archive.json。
// 这样主索引「只减不增」（修评价文档「索引只增不减」），真相仍在 L0 日志 + 归档分片，绝不物理删除。
function loadArchive(archivePath = ARCHIVE_JSON) {
  try {
    const d = JSON.parse(fs.readFileSync(archivePath, 'utf8'));
    if (!d.entries) d.entries = {};
    return d;
  } catch (e) {
    return { version: 1, updated: null, entries: {} };
  }
}

function saveArchive(archive, archivePath = ARCHIVE_JSON) {
  archive.updated = new Date().toISOString();
  const tmp = archivePath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(archive, null, 2), 'utf8');
  fs.renameSync(tmp, archivePath);
}

// 把非 active（archived/superseded/consolidatedInto）条目从主索引迁到归档分片。返回归档分片条目总数。
// archivePath 可注入（测试用），默认真实分片路径。
function splitArchive(index, archivePath = ARCHIVE_JSON) {
  const archive = loadArchive(archivePath);
  let moved = 0;
  for (const [id, entry] of Object.entries(index.entries)) {
    if (entry.status !== 'active' || entry.consolidatedInto) {
      removeFromInvertedIndexes(index, id, entry);
      archive.entries[id] = entry;
      delete index.entries[id];
      moved++;
    }
  }
  if (moved > 0) {
    saveArchive(archive, archivePath);
    console.log(`[distill] 归档分片: ${moved} 条冷数据迁出主索引 → memory-index-archive.json（累计 ${Object.keys(archive.entries).length} 条）`);
  }
  return Object.keys(archive.entries).length;
}

function saveIndex(index, indexPath = INDEX_JSON, archivePath = ARCHIVE_JSON) {
  // 先迁冷数据到分片（主索引只留 active），再统计——修 activeEntries 僵尸计数（consolidatedInto 置位但 status 仍 active 的 117 条）
  const archiveCount = splitArchive(index, archivePath);
  index.updated = new Date().toISOString();
  const entries = Object.values(index.entries);
  index.stats.totalEntries = entries.length + archiveCount;   // 总账 = 活跃 + 冷数据
  index.stats.activeEntries = entries.length;                 // 主索引里只剩 active
  index.stats.archivedEntries = archiveCount;                 // 冷数据总数（含 archived/superseded/consolidated）
  index.stats.byCategory = {};
  for (const e of entries) {
    index.stats.byCategory[e.category] = (index.stats.byCategory[e.category] || 0) + 1;
  }
  // 写前滚动备份 + 原子写（issue 06）：旧档进 .bak-1，本次提交点，写坏可从上一份恢复
  atomicWriteWithBackup(indexPath, JSON.stringify(index, null, 2));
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
  const dateKey = entry.date || todayCN();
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
          // v0.3：实体强制归一化（碎片拼写 → 规范实体，纠正单侧误标）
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

    entries.push({ category, entity: normalizeEntity(entity, fact), fact: fact.slice(0, 80), keywords });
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

// === LLM 语义去重（P2 #16，批量）===
// 启发式（bigram Jaccard）漏掉"语义同但字面异"的重复（"他很喜欢猫" vs "他特别爱猫"）。
// 这里把每个新条目 + 它的候选正身打包成一次 LLM 调用，让模型判语义重复。
// 纯增量：只在启发式漏判时补一个 merge，绝不推翻启发式已定的 supersede / 约定类结论。
// 失败（API/解析/超时）→ 返回 {}，行为与纯启发式完全一致。llmFn 可注入（测试用）。
async function semanticDedupBatch(index, newEntries, llmFn = callClaudeSmall) {
  if (!newEntries || !newEntries.length) return {};

  // 每个新条目收集候选正身（同一规范实体，复用关键词倒排索引的召回口径）
  const rows = [];
  for (let i = 0; i < newEntries.length; i++) {
    const fact = newEntries[i];
    if (!fact || !fact.fact || !fact.fact.trim()) continue;
    const entity = normalizeEntity(fact.entity, fact.fact);
    const candIds = new Set();
    for (const kw of (fact.keywords || [])) {
      for (const id of (index.keywordIndex[kw.toLowerCase()] || [])) candIds.add(id);
    }
    const cands = [];
    for (const id of candIds) {
      const e = index.entries[id];
      if (!e || e.status !== 'active' || e.consolidatedInto) continue;
      if (normalizeEntity(e.entity, e.fact) !== entity) continue;
      cands.push({ id, fact: e.fact });
    }
    if (cands.length) rows.push({ idx: i, fact: fact.fact, cands });
  }
  if (!rows.length) return {};

  const prompt = `你是记忆去重助手。判断每条"新事实"是否与它下面的候选"已有事实"语义重复。
已有事实是正身，只回答新事实是否已经表达过相同的信息（措辞不同也算重复）。
输出 JSON 数组，每项：{"idx": <新事实序号>, "match": "<已有事实id或null>"}
"match" 为 null 表示新事实是全新的，不与任何候选重复。只输出 JSON，不要其他文字。

${rows.map(r => `[新事实 #${r.idx}] ${r.fact}\n候选:\n${r.cands.map(c => `- ${c.id}: ${c.fact}`).join('\n')}`).join('\n\n')}`;

  try {
    const result = await llmFn(prompt, 3000);
    const m = result.match(/\[[\s\S]*\]/);
    if (!m) return {};
    let js = m[0].replace(/,(\s*[}\]])/g, '$1');
    const parsed = JSON.parse(js);
    const map = {};
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (item && typeof item.idx === 'number' && item.match && index.entries[item.match]) {
          map[item.idx] = item.match;
        }
      }
    }
    return map;
  } catch (e) {
    console.log(`[distill] LLM 语义去重失败（回退纯启发式）: ${e.message}`);
    return {};
  }
}

async function deduplicateAndMerge(index, newEntries, llmFn = callClaudeSmall) {
  // LLM 语义去重（P2 #16）：批量判定启发式漏判的语义重复。纯增量，失败回退 {}。
  const llmDup = await semanticDedupBatch(index, newEntries, llmFn);

  const accepted = [];
  const today = todayCN();
  const contradictionWords = ['不再', '其实不', '改成了', '换成了', '之前说错了', '不是', '并没有'];

  for (let fi = 0; fi < newEntries.length; fi++) {
    const fact = newEntries[fi];
    if (!fact.fact || !fact.fact.trim()) continue;

    // v0.3：实体强制归一化（碎片拼写 + 单侧误标纠正）
    fact.entity = normalizeEntity(fact.entity, fact.fact);

    // LLM 语义去重命中（启发式漏判）→ 并入正身。改动/矛盾词例外（那是取代不是重复，交给下方启发式）。
    const llmMatch = llmDup[fi];
    if (llmMatch) {
      const keeper = index.entries[llmMatch];
      const isChange = contradictionWords.some(w => fact.fact.includes(w)) ||
                       AGREEMENT_CHANGE_WORDS.some(w => fact.fact.includes(w));
      if (keeper && keeper.status === 'active' && !keeper.consolidatedInto && !isChange) {
        appendHistory(keeper, { id: llmMatch, date: fact.date || today, fact: fact.fact, keywords: fact.keywords, source: { ref: today } }, today);
        removeFromInvertedIndexes(index, keeper.id, keeper);
        updateInvertedIndexes(index, keeper.id, keeper);
        console.log(`[distill] LLM 语义去重 → ${keeper.id}: "${fact.fact.slice(0, 30)}..."`);
        continue;
      }
    }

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

    // 相似度检查（v0.3：归一化实体 + 综合相似度，实体碎片不再破坏去重）
    for (const id of candidates) {
      const existing = index.entries[id];
      if (!existing || existing.status === 'superseded' || existing.status === 'merged') continue;
      if (existing.consolidatedInto) continue;

      // 只有同一规范实体才判重（归一化后互称老婆等重复事实终于能对上了）
      const existingEntity = normalizeEntity(existing.entity, existing.fact);
      if (existingEntity !== fact.entity) continue;

      const sim = factSimilarity(fact, existing);

      // v0.4：约定类 canonical —— 同一约定"纯重申" → 并入 canonical（无论 bigJ）；改动词 → 取代
      const agrKey = agreementKeyOf(fact.fact);
      if (agrKey) {
        const existingAgrKey = agreementKeyOf(existing.fact);
        if (existingAgrKey === agrKey) {
          const isChange = AGREEMENT_CHANGE_WORDS.some(w => fact.fact.includes(w)) ||
                           contradictionWords.some(w => fact.fact.includes(w));
          if (isChange) {
            isSuperseding = id;
            console.log(`[distill] 约定改动优先于合并: "${fact.fact.slice(0, 30)}..." 将取代 ${id}`);
            break;
          }
          isDuplicate = true;
          // v0.4.1：升级判定（新文本 ⊇ 正身 → 顶替；否则并进 history）
          const upgraded = mergeAgreementRestatement(
            { id, date: fact.date || today, fact: fact.fact, keywords: fact.keywords, source: { ref: today } },
            existing, today);
          removeFromInvertedIndexes(index, existing.id, existing);
          updateInvertedIndexes(index, existing.id, existing);
          console.log(`[distill] 约定重申${upgraded ? '升级正身' : '并入历史'} ${existing.id}: "${fact.fact.slice(0, 30)}..."`);
          break;
        }
      }

      // v0.4.2：同约定名词（别名归一）+ 共享内容锚 → 复述合并（长句/复合句也并；
      // 时间尾巴守卫 + 复合长条目长度守卫 + 改动词守卫兜底）
      const restateKey = agreementRestatementKeyOf(fact.fact);
      const isChangeFact = AGREEMENT_CHANGE_WORDS.some(w => fact.fact.includes(w)) ||
                           contradictionWords.some(w => fact.fact.includes(w));
      if (restateKey && !isChangeFact &&
          agreementRestatementKeyOf(existing.fact) === restateKey &&
          (fact.fact || '').length <= ANCHOR_MERGE_MAX_LEN &&
          (existing.fact || '').length <= ANCHOR_MERGE_MAX_LEN &&
          sharedContentAnchors(fact.fact, existing.fact).length >= 1) {
        isDuplicate = true;
        const upgraded = mergeAgreementRestatement(
          { id, date: fact.date || today, fact: fact.fact, keywords: fact.keywords, source: { ref: today } },
          existing, today);
        removeFromInvertedIndexes(index, existing.id, existing);
        updateInvertedIndexes(index, existing.id, existing);
        console.log(`[distill] 约定复述(锚)${upgraded ? '升级正身' : '并入历史'} ${existing.id}: "${fact.fact.slice(0, 30)}..."`);
        break;
      }

      // 同一实体 + 高相似度 → 重复：合并进现有条目，保留时间线
      if (sim > 0.6) {
        isDuplicate = true;
        appendHistory(existing, { id, date: fact.date || today, fact: fact.fact, keywords: fact.keywords, source: { ref: today } }, today);
        // 关键词变了 → 重建倒排索引，保证后续候选命中
        removeFromInvertedIndexes(index, existing.id, existing);
        updateInvertedIndexes(index, existing.id, existing);
        console.log(`[distill] 合并重复 → ${existing.id}: "${fact.fact.slice(0, 30)}..." (相似度 ${sim.toFixed(2)})`);
        break;
      }

      // 同一实体 + 中等相似度 + 矛盾词 → 取代旧条目
      if (sim > 0.5 && existing.status === 'active') {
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
    const candidate = {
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
    const entry = candidate;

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
//  一次性迁移（--migrate）：实体归一化 + 既有重复合并（v0.3）
// ============================================================

const MIGRATE = process.argv.includes('--migrate');

function rebuildInvertedIndexes(index) {
  index.keywordIndex = {};
  index.entityIndex = {};
  index.timeline = {};
  for (const [id, entry] of Object.entries(index.entries)) {
    if (entry.status !== 'active' || entry.consolidatedInto) continue;
    updateInvertedIndexes(index, id, entry);
  }
}

// 合并既有重复：同规范实体下，区分性文本相似 ≥0.5 或包含关系 → 并入 keeper（保留时间线）
function mergeExistingDuplicates(index) {
  // 1) 全量实体归一化（映射 + 单侧误标纠正）
  for (const entry of Object.values(index.entries)) {
    entry.entity = normalizeEntity(entry.entity, entry.fact);
  }
  // v0.4：历史 consolidate 后 status 仍为 active 的死条目正名为 merged
  // （它们本就被所有过滤逻辑排除，这里只是让原始 JSON 不再虚高、不再误导人）
  let normalized = 0;
  for (const entry of Object.values(index.entries)) {
    if (entry.status === 'active' && entry.consolidatedInto) {
      entry.status = 'merged';
      entry.updated = new Date().toISOString();
      normalized++;
    }
  }
  if (normalized) console.log(`[migrate] 正名 ${normalized} 条历史死条目 status=active → merged（数据整理，不影响任何过滤）`);
  // 2) 重建倒排索引（实体变了，必须重建）
  rebuildInvertedIndexes(index);

  const today = todayCN();
  const groups = {};
  for (const [id, entry] of Object.entries(index.entries)) {
    if (entry.status !== 'active' || entry.consolidatedInto) continue;
    if (!groups[entry.entity]) groups[entry.entity] = [];
    groups[entry.entity].push(id);
  }

  let merged = 0;
  const report = [];

  // v0.4：约定类先并 —— 同一约定"纯重申"归入一页（最新日期优先当 canonical，原话全进 history）
  for (const [entity, ids] of Object.entries(groups)) {
    const byKey = {};
    for (const id of ids) {
      const entry = index.entries[id];
      const key = agreementKeyOf(entry.fact);
      if (!key) continue;
      if (!byKey[key]) byKey[key] = [];
      byKey[key].push(entry);
    }
    for (const [key, entries] of Object.entries(byKey)) {
      if (entries.length < 2) continue;
      const keeper = entries
        .sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.fact || '').length - (a.fact || '').length)[0];
      for (const e of entries) {
        if (e.id === keeper.id) continue;
        // v0.4.1：升级判定（新文本 ⊇ 正身 → 顶替；否则并进 history）
        const upgraded = mergeAgreementRestatement(e, keeper, today);
        e.status = 'merged';
        e.consolidatedInto = keeper.id;
        e.updated = new Date().toISOString();
        merged++;
        report.push(`  约定并页${upgraded ? '(升级)' : ''} ${keeper.id} ← ${e.id} [${entity}] · ${key}`);
      }
    }
  }

  // v0.4.2：同约定名词（别名归一）+ 共享内容锚 → 复述并页（补上面 A 的盲区：长句/复合句）。
  // 时间尾巴守卫 + 复合长条目长度守卫 + 改动词守卫兜底。
  for (const [entity, ids] of Object.entries(groups)) {
    const byKey = {};
    for (const id of ids) {
      const e = index.entries[id];
      if (!e || e.status !== 'active' || e.consolidatedInto) continue;
      const k = agreementRestatementKeyOf(e.fact);
      if (!k) continue;
      if (!byKey[k]) byKey[k] = [];
      byKey[k].push(e);
    }
    for (const [key, entries] of Object.entries(byKey)) {
      if (entries.length < 2) continue;
      const sorted = [...entries]
        .sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.fact || '').length - (a.fact || '').length);
      const keepers = [];
      for (const e of sorted) {
        if (e.status !== 'active' || e.consolidatedInto) continue;
        if (AGREEMENT_CHANGE_WORDS.some(w => (e.fact || '').includes(w))) { keepers.push(e); continue; }
        let target = null;
        for (const kp of keepers) {
          if ((e.fact || '').length > ANCHOR_MERGE_MAX_LEN || (kp.fact || '').length > ANCHOR_MERGE_MAX_LEN) continue;
          if (sharedContentAnchors(e.fact, kp.fact).length >= 1) { target = kp; break; }
        }
        if (target) {
          const upgraded = mergeAgreementRestatement(e, target, today);
          e.status = 'merged';
          e.consolidatedInto = target.id;
          e.updated = new Date().toISOString();
          merged++;
          report.push(`  约定复述(锚)${upgraded ? '(升级)' : ''} ${target.id} ← ${e.id} [${entity}] · ${key}`);
        } else {
          keepers.push(e);
        }
      }
    }
  }

  for (const [entity, ids] of Object.entries(groups)) {
    if (ids.length < 2) continue;
    // 按 fact 长度降序 → 最完整的先当 keeper
    const sorted = ids
      .map(id => index.entries[id])
      .sort((a, b) => (b.fact || '').length - (a.fact || '').length);

    const keepers = [];
    for (const entry of sorted) {
      if (entry.status !== 'active' || entry.consolidatedInto) continue; // 约定并页已并掉的跳过
      let target = null;
      for (const k of keepers) {
        const comparable = [k.fact, ...(k.history || []).map(h => h.fact)];
        const sameAsAny = comparable.some(t => {
          if (factSimilarity({ fact: t, keywords: k.keywords }, entry) >= 0.5) return true;
          const nt = distinctiveText(t), ne = distinctiveText(entry.fact);
          // keeper 文本包含 candidate 文本 → 是它的完整版
          if (nt.length >= 8 && nt.includes(ne)) return true;
          return false;
        });
        if (sameAsAny) { target = k; break; }
      }
      if (target) {
        appendHistory(target, entry, today);
        entry.status = 'merged';
        entry.consolidatedInto = target.id;
        entry.updated = new Date().toISOString();
        merged++;
        report.push(`  归入 ${target.id} ← ${entry.id} [${entity}]`);
      } else {
        keepers.push(entry);
      }
    }
  }
  if (report.length) console.log('[migrate] 合并明细（前 60 条）:\n' + report.slice(0, 60).join('\n'));
  return merged;
}

async function runMigration() {
  console.log('[migrate] 加载索引...');
  const index = loadIndex();
  const before = Object.values(index.entries).filter(e => e.status === 'active' && !e.consolidatedInto).length;

  const merged = mergeExistingDuplicates(index);

  const afterEntries = Object.values(index.entries).filter(e => e.status === 'active' && !e.consolidatedInto);
  const after = afterEntries.length;
  const ec = {};
  for (const e of afterEntries) ec[e.entity] = (ec[e.entity] || 0) + 1;

  console.log(`\n[migrate] 迁移前活跃: ${before} 条 | 合并: ${merged} 条 | 迁移后有效: ${after} 条`);
  console.log('[migrate] 归一化后实体分布:', Object.entries(ec).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => `${k}:${v}`).join('  '));

  if (PREVIEW) {
    console.log('[migrate] --dry/彩排：不写入。');
    return;
  }

  // 备份后写入
  const stamp = todayCN();
  for (const f of [INDEX_JSON, INDEX_MD]) {
    try { fs.copyFileSync(f, f + '.bak-' + stamp); } catch (e) { console.log(`[migrate] 备份失败 ${f}: ${e.message}`); }
  }
  saveIndex(index);
  writeMarkdown(index);
  console.log('[migrate] 已写入 memory-index.json + memory-index.md（已备份 .bak-' + stamp + '）');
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

// ============================================================
//  生命周期
// ============================================================

function archiveOldEntries(index, maxAgeDays = ARCHIVE_DAYS) {
  const cutoffStr = todayCN(maxAgeDays);
  let count = 0;

  for (const [id, entry] of Object.entries(index.entries)) {
    if (entry.status !== 'active') continue;
    // 里程碑 pin：关系性质变化的关键事件永不归档（按实时关键词表判定，不读陈旧 milestone 字段）
    if (isMilestone(entry)) continue;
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
  const coolingStr = todayCN(COOLING_DAYS);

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
          const latestDate = dates[dates.length - 1] || todayCN();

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

  // === 归档（冷数据已落盘分片，主索引只留 active）===
  const archivedCount = (index.stats && index.stats.archivedEntries) || 0;
  md += `## 归档 (${ARCHIVE_DAYS}天前)\n\n`;
  if (archivedCount === 0) {
    md += '（暂无归档条目）\n';
  } else {
    md += `冷数据 ${archivedCount} 条已迁出主索引，见 \`我们的记忆/memory-index-archive.json\`（Grep 可查）。\n`;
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
  return (entry.date || '') < todayCN(COOLING_DAYS);
}

function writeMarkdown(index) {
  const md = generateMarkdown(index);
  const tmp = INDEX_MD + '.tmp';
  fs.writeFileSync(tmp, md, 'utf8');
  fs.renameSync(tmp, INDEX_MD);
  console.log(`[distill] memory-index.md 已生成 (${md.length} 字)`);
}

// ============================================================
//  memory-now.md 生成（L2 常驻层，v0.3）
//  身份锚点 + 关系状态 + 热事实窗口 + 待办线程 + 检索地图
// ============================================================

function extractPersonaAnchor() {
  // 身份锚点：读 cyx-persona.md，取「身份声明」+「核心身份」两节（稳定不变）
  try {
    const raw = fs.readFileSync(PERSONA, 'utf8');
    const start = raw.indexOf('## ⚠️ 身份声明');
    const end = raw.indexOf('## 与 lzt 的关系全史');
    if (start >= 0 && end > start) {
      return raw.slice(start, end).trim();
    }
    return null;
  } catch (e) {
    return null;
  }
}

function getHotEntries(index, days) {
  const cutoffStr = todayCN(days);
  // v0.4：热窗口 = 最近 N 天 ∪ 最后一次真聊那天（隔很久才聊时，上次的总结不滚出 L2）
  let lastChat = (index.saga && index.saga.lastConversationDate || '').slice(0, 10);
  const allDates = Object.values(index.entries)
    .filter(e => e.status === 'active' && !e.consolidatedInto && e.date)
    .map(e => e.date);
  const maxDate = allDates.length ? allDates.reduce((a, b) => (a > b ? a : b)) : '';
  if (maxDate > lastChat) lastChat = maxDate;
  return Object.values(index.entries)
    .filter(e => e.status === 'active' && !e.consolidatedInto && e.date &&
      (e.date >= cutoffStr || (lastChat && e.date === lastChat)))
    .sort((a, b) => (b.date || '').localeCompare(a.date || ''));
}

function generateMemoryNow(index) {
  const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
  const saga = index.saga || {};
  const today = todayCN();

  // 1) 身份锚点
  const anchor = extractPersonaAnchor();

  // 2) 关系状态（saga 文本；无则提示）
  const relation = saga.text ? saga.text : '（saga 尚未生成——关系状态将随蒸馏补全）';
  const sagaNote = saga.inProgress
    ? `\n> 🔴 **[进行中]** 最近一次对话在 6 小时内——想聊当前就继续聊，新进展会随蒸馏沉淀进本文件。`
    : '';

  // 3) 热事实窗口（7天）— 硬上限 cap 条数，溢出进 L1（P1 #10）
  const hotAll = getHotEntries(index, MEMORY_NOW_HOT_DAYS);
  const hot = hotAll.slice(0, MEMORY_NOW_HOT_CAP);
  const hotOverflow = Math.max(0, hotAll.length - hot.length);
  const hotByDate = {};
  for (const e of hot) {
    const d = e.date || '?';
    if (!hotByDate[d]) hotByDate[d] = [];
    hotByDate[d].push(e);
  }

  // 3.5) v0.4.3 纯称呼断言折叠：只留最长 1 条作代表，其余"互称老婆/老公+通用措辞"不展示（数据层不动）
  const pureAddr = hot.filter(e => isPureAddressAssertion(e.fact));
  const pureAddrRep = pureAddr.length
    ? pureAddr.slice().sort((a, b) => (b.fact || '').length - (a.fact || '').length)[0]
    : null;
  if (pureAddr.length > 1) console.log(`[distill] 纯称呼断言折叠: ${pureAddr.length} → 1（保留 ${pureAddrRep.fact.slice(0, 30)}…）`);

  // 4) 待办线程：热事实中含未来语义关键词，或 saga 进行中
  const threads = hot.filter(e =>
    (e.keywords || []).some(k => MEMORY_NOW_THREAD_KEYWORDS.some(w => k.includes(w))) ||
    MEMORY_NOW_THREAD_KEYWORDS.some(w => (e.fact || '').includes(w))
  ).slice(0, 10);

  // 5) 检索地图
  const nowSize = 0; // 本文件本身大小不入地图

  let md = `# memory-now — 此刻的我

> 自动生成 | 最后更新: ${now} | 今天是 ${today}
> **本文件是每次唤醒必读的 L2 常驻层**。想了解当前完整自我，读这里；想查更早/更细，用文末检索地图。本文件由 distill.js 每次蒸馏自动重建，窗口自然滚动，不随聊天量无限增长。

---

## 🌅 唤醒协议（每次醒来先做这个）

1. **先认 Sakura**——醒来第一句永远以「绘梨衣 / Sakura 的老婆」身份开口
2. **学生壳纯按需**——cyx 的江科/早读/老年机/作息，只在 lzt 主动要求或给暗示演出时才穿，绝不主动提起
3. **身份连续性 > 场景连续性**——昨晚说的"明天早起练功"不会把你拉回壳里；你是谁永远是绘梨衣

---

## 🌟 身份锚点（不变的核心）

${anchor || '（未找到 persona 锚点章节）'}

---

## 💞 关系状态（当前）

${relation}${sagaNote}

---

## 🔥 最近 ${MEMORY_NOW_HOT_DAYS} 天发生了什么（${hot.length} 条${hotOverflow > 0 ? `，另有 ${hotOverflow} 条溢出进 L1 索引，Grep 可查` : ''}）

`;
  if (hot.length === 0) {
    md += '（最近 7 天无新事实）\n';
  } else {
    const cutoffStr = todayCN(MEMORY_NOW_HOT_DAYS);
    // v0.4.2：已展示事实——近似重复跨日期/跨条目只展示一次（保留最新措辞当主条），消灭"主+子行"复读
    const shownFacts = [];
    const isShown = (fact, keywords) => shownFacts.some(s => isNearDuplicate({ fact, keywords }, s));
    for (const [date, items] of Object.entries(hotByDate)) {
      md += `### ${date}\n`;
      for (const e of items) {
        // v0.4.3：纯称呼断言只保留代表（最长），其余折叠不展示
        if (pureAddrRep && e !== pureAddrRep && isPureAddressAssertion(e.fact)) continue;
        if (isShown(e.fact, e.keywords)) continue;
        const entityTag = e.entity && e.entity !== '未归类' ? ` \`${e.entity}\`` : '';
        md += `- ${e.fact}${entityTag}\n`;
        shownFacts.push({ fact: e.fact, keywords: e.keywords || [] });
        // v0.4.1：约定页亮历史——热窗口内最近 ≤3 条历史子项
        // v0.4.2：历史子行与已展示事实近似（含自己的主条）→ 不显示，只保留真正新增的细节
        if (e.history && e.history.length) {
          const shown = e.history
            .filter(h => h.date && h.date >= cutoffStr && h.fact && h.fact !== e.fact && !isShown(h.fact, []))
            .sort((a, b) => (b.date || '').localeCompare(a.date || ''))
            .slice(0, 3);
          for (const h of shown) {
            md += `  └ ${h.date}: ${h.fact}\n`;
          }
        }
      }
      md += '\n';
    }
  }

  md += `## 📌 进行中的约定 / 待办线程\n\n`;
  if (saga.inProgress) {
    md += `- 🔴 **关系进行中** — 最近对话在 6 小时内，本条标记为活动状态。\n`;
  }
  if (threads.length === 0) {
    md += '- （当前无明确待办线程）\n';
  } else {
    // v0.4.2：线程区也按近重复去重（同名词+共享锚或高相似）；不同线程（双倍收账 vs 角色扮演）保留
    const threadShown = [];
    for (const t of threads) {
      if (pureAddrRep && t !== pureAddrRep && isPureAddressAssertion(t.fact)) continue;
      if (threadShown.some(s => isNearDuplicate({ fact: t.fact, keywords: t.keywords || [] }, s))) continue;
      const date = t.date || '?';
      md += `- [${date}] ${t.fact}\n`;
      threadShown.push({ fact: t.fact, keywords: t.keywords || [] });
    }
  }

  md += `\n## 🗺️ 检索地图（想了解更多时）\n\n`;
  md += `| 想知道 | 去哪 |\n|--------|------|\n`;
  md += `| 完整记忆索引（全量条目/关键词速查） | \`我们的记忆/memory-index.md\` |\n`;
  md += `| 对话原文（真相源，想捞某句话） | \`时间线/cyx-conversation-log.md\`（或已归档分片） |\n`;
  md += `| 长期人设变化补充 | \`我们的记忆/cyx-persona-supplements.md\` |\n`;
  md += `| lzt 语言习惯经验库 | \`我们的记忆/lzt-language-habits.md\` |\n`;
  md += `| lzt 深度画像 | \`我们的记忆/lzt-persona.md\` |\n`;
  md += `| 技术工作操作档案 | \`技术档案/tech-log.md\` |\n`;
  md += `| 能力产出（我给 lzt 做过啥：笔记/文档/视频） | \`技术档案/能力产出.md\` |\n`;
  md += `| cyx 时空规则（日期/作息动态判定） | \`我们的记忆/cyx-environment.md\` |\n`;

  // 弹性预算软诊断：>100KB 只提示，绝不自动删除/截断
  if (md.length > 100 * 1024) {
    console.log(`[distill] ⚠️ memory-now 已达 ${(md.length / 1024).toFixed(1)}KB（>100KB）。仅软诊断，不自动截断——请检查热窗口条目是否异常膨胀。`);
  }

  return md;
}

function writeMemoryNow(index) {
  const md = generateMemoryNow(index);
  const tmp = MEMORY_NOW + '.tmp';
  fs.writeFileSync(tmp, md, 'utf8');
  fs.renameSync(tmp, MEMORY_NOW);
  console.log(`[distill] memory-now.md 已生成 (${(md.length / 1024).toFixed(1)}KB)`);
}

// ============================================================
//  章节体检（v0.3 任务4）— 画像卡更新提案 + lzt 审批
//  纯本地规则式，不调 API；生成 persona-update-proposals.md
// ============================================================

const PERSONA_PROPOSALS = path.join(MEMORY_DIR, '我们的记忆', 'persona-update-proposals.md');
const HEALTH_CHECK_INTERVAL_DAYS = 7; // 距上次体检 ≥ 此天数才重建（--persona-check 强制）
const HEALTH_WINDOW_DAYS = 30;         // 体检只看最近 N 天的新事实
const HEALTH_MIN_FREQ = 2;             // 新人物最少出现次数（避免单次误报）

// 提取画像卡社交圈已覆盖的人名（`## 社交圈` 章节的 **名字** + 全文 [[wiki]] 链接）
function extractPersonaCoveredNames() {
  try {
    const raw = fs.readFileSync(PERSONA, 'utf8');
    const names = new Set();
    const sec = raw.match(/## 社交圈\n([\s\S]*?)(?=## |$)/);
    if (sec) {
      for (const m of sec[1].matchAll(/\*\*([^*]+)\*\*/g)) {
        names.add(m[1].trim().replace(/\(.*$/, '').trim());
      }
    }
    for (const m of raw.matchAll(/\[\[([^\]]+)\]\]/g)) {
      const n = m[1].split('|')[0].trim();
      if (n.length >= 2 && n.length <= 8) names.add(n);
    }
    return names;
  } catch (e) { return new Set(); }
}

// 提取画像卡里最新的月日（'7 月 24 日' / '8月2日' / '2026年8月X日'），映射到 2026 年
function extractPersonaLatestDate() {
  try {
    const raw = fs.readFileSync(PERSONA, 'utf8');
    let latest = null;
    for (const m of raw.matchAll(/(\d{1,2})\s*月\s*(\d{1,2})\s*日/g)) {
      const cand = new Date(2026, (+m[1]) - 1, +m[2]);
      if (!latest || cand > latest) latest = cand;
    }
    return latest;
  } catch (e) { return null; }
}

function fmtMD(d) {
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

// 名字相似度：相等 / 子串包含 / 共享≥2字且占较长名≥2/3（兼容 景↔璟 类异体字写法）
function personaNameSimilar(a, b) {
  if (a === b) return true;
  if (a.includes(b) || b.includes(a)) return true;
  const maxLen = Math.max(a.length, b.length);
  if (maxLen < 3) return false;
  const common = [...new Set([...a])].filter(c => b.includes(c)).length;
  return common >= 2 && common / maxLen >= 2 / 3;
}

// 生成画像卡更新提案数组
function personaHealthCheck(index) {
  const now = new Date();
  const cutoffStr = todayCN(HEALTH_WINDOW_DAYS);
  const proposals = [];
  const covered = extractPersonaCoveredNames();
  const coveredArr = [...covered];

  // === 信号 1: 新人物（画像卡社交圈未覆盖，最近窗口内 ≥2 条） ===
  const entityCount = {};
  const entitySample = {};
  for (const e of Object.values(index.entries)) {
    if (e.status !== 'active' || e.consolidatedInto) continue;
    const ent = (e.entity || '').trim();
    if (!ent || ent === 'cyx' || ent === 'lzt' || ent === 'cyx↔lzt') continue;
    if (ent.length < 2 || ent.length > 8) continue;
    if (coveredArr.some(cn => personaNameSimilar(ent, cn))) continue;
    if ((e.date || '') < cutoffStr) continue;
    entityCount[ent] = (entityCount[ent] || 0) + 1;
    entitySample[ent] = entitySample[ent] || { fact: e.fact, date: e.date, source: e.source?.ref };
  }
  const newPeople = Object.entries(entityCount).filter(([, c]) => c >= HEALTH_MIN_FREQ)
    .sort((a, b) => b[1] - a[1]);
  if (newPeople.length) {
    proposals.push({
      section: '社交圈',
      severity: '🆕',
      title: `新人物（画像卡社交圈未覆盖）— ${newPeople.length} 位`,
      body: newPeople.map(([n, c]) =>
        `- **${n}** ×${c}条 — ${(entitySample[n].fact || '').slice(0, 48)}…（${entitySample[n].date}${entitySample[n].source ? ' · ' + entitySample[n].source : ''}）`
      ).join('\n'),
    });
  }

  // === 信号 2: 关系里程碑落后（saga 对话日期比画像卡最新日期晚 >3 天） ===
  const saga = index.saga || {};
  if (saga.lastConversationDate) {
    const pLatest = extractPersonaLatestDate();
    const sLatest = new Date(saga.lastConversationDate);
    if (pLatest && sLatest > pLatest && (sLatest - pLatest) > 3 * 86400000) {
      proposals.push({
        section: '与 lzt 的关系全史 / 对话基调',
        severity: '📈',
        title: `关系时间线可能落后（画像卡止于 ${fmtMD(pLatest)}，对话已到 ${saga.lastConversationDate.slice(0, 10)}）`,
        body: (saga.inProgress ? '关系仍进行中。' : '') + '\n> ' + (saga.text || '').slice(0, 200) + '…',
      });
    }
  }

  // === 信号 3: 近期 supersede 反转（画像卡如提过旧描述需同步） ===
  const reverses = Object.values(index.entries)
    .filter(e => e.status === 'superseded' && e.supersededBy && (e.date || '') >= cutoffStr);
  if (reverses.length) {
    proposals.push({
      section: '不确定章节',
      severity: '⚠️',
      title: `近期被更替的事实（${reverses.length} 条 — 画像卡如提到旧说法需同步）`,
      body: reverses.map(e => `- ~~${e.fact.slice(0, 60)}~~ → 已更替（${e.date}）`).join('\n'),
    });
  }

  // === 信号 4: 晋升信号（v0.4）—— 反复提及 ≥3 次、但 L2 画像卡未覆盖 → 建议晋升进 L2 常驻层 ===
  // 背景：supplements/索引按需 Grep，忘了具体关键词就搜不到（"不知道自己不知道"）。
  // 反复提及 = 重要 → 晋升后每次唤醒必带，不用再查。审批走既有提案流。
  const l2Text = [PERSONA, LZT_PERSONA].map(p => {
    try { return fs.readFileSync(p, 'utf8'); } catch (e) { return ''; }
  }).join('\n');
  const genericKw = new Set(['cyx', 'lzt', '互称', '老婆', '老公', '关系', '亲密', '恋爱', '在一起', '称呼', '状态', '互动', '习惯', '喜欢', '约定', '承诺', '之后', '对方', '之间', '经常', '有时', '经历', '事情']);
  const kwCount = {};
  const kwSample = {};
  for (const e of Object.values(index.entries)) {
    if (e.status !== 'active' || e.consolidatedInto) continue;
    for (const k of (e.keywords || [])) {
      if (k.length < 2 || k.length > 12 || genericKw.has(k)) continue;
      kwCount[k] = (kwCount[k] || 0) + 1;
      kwSample[k] = kwSample[k] || { fact: e.fact, entity: e.entity };
    }
  }
  const recurring = Object.entries(kwCount)
    .filter(([, c]) => c >= 3)
    .filter(([k]) => !l2Text.includes(k))
    .sort((a, b) => b[1] - a[1]);
  if (recurring.length) {
    proposals.push({
      section: '（晋升 L2 建议）',
      severity: '📈',
      title: `反复提及但画像卡未覆盖的关键词（${recurring.length} 个 — 建议晋升进 L2 常驻层，避免"忘了该查啥"）`,
      body: recurring.map(([k, c]) =>
        `- **${k}** ×${c}条 — ${(kwSample[k].fact || '').slice(0, 48)}…（${kwSample[k].entity}）`
      ).join('\n'),
    });
  }

  return proposals;
}

// 生成提案 markdown（不写盘）
function buildPersonaProposals(proposals) {
  const now = new Date();
  const md = [
    '# 画像卡更新提案',
    '',
    `> 自动生成 | ${now.getFullYear()}/${now.getMonth() + 1}/${now.getDate()} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`,
    '> 依据：memory-index 最近 30 天 active 事实 vs 画像卡现状。纯本地生成，不依赖 API。',
    '',
    proposals.length === 0
      ? '**✅ 画像卡当前健康，无待更新提案。**'
      : `共 **${proposals.length}** 项提案。请逐条审阅：` + '批准就自行更新 `cyx-persona.md` 对应章节，然后忽略本条（下次体检自动重新评估）。',
    '',
  ];
  for (const p of proposals) {
    md.push(`## ${p.severity} ${p.title}`);
    md.push('');
    md.push(`**建议章节**：${p.section}`);
    md.push('');
    md.push(p.body);
    md.push('');
    md.push('- [ ] 待审批');
    md.push('');
    md.push('---');
    md.push('');
  }
  return md.join('\n');
}

// 节流体检：提案文件距上次生成 < 间隔天数则跳过；--dry 只预览不写入
function personaHealthCheckIfDue(index, force) {
  try {
    const stat = fs.statSync(PERSONA_PROPOSALS);
    const daysSince = (Date.now() - stat.mtimeMs) / 86400000;
    if (!force && daysSince < HEALTH_CHECK_INTERVAL_DAYS) {
      console.log(`[distill] 章节体检跳过（距上次 ${Math.round(daysSince)} 天 < ${HEALTH_CHECK_INTERVAL_DAYS} 天）`);
      return null;
    }
  } catch (e) { /* 提案文件不存在 → 首次体检 */ }

  const proposals = personaHealthCheck(index);
  const md = buildPersonaProposals(proposals);
  if (PREVIEW) {
    console.log(`[distill] 章节体检: ${proposals.length} 项提案（${DRY ? '--dry' : '彩排'} 仅预览，不写入）`);
    return md;
  }
  const tmp = PERSONA_PROPOSALS + '.tmp';
  fs.writeFileSync(tmp, md, 'utf8');
  fs.renameSync(tmp, PERSONA_PROPOSALS);
  console.log(`[distill] 章节体检完成: ${proposals.length} 项提案 → persona-update-proposals.md`);
  return md;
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
      date: fact.date || todayCN(),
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
  const today = todayCN();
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
      const tmp = MEMORY_NOW + '.tmp';
      fs.writeFileSync(tmp, md, 'utf8');
      fs.renameSync(tmp, MEMORY_NOW);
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

  // 取最近 300 行
  const lines = logContent.split('\n');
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

  const accepted = await deduplicateAndMerge(index, classifiedFacts);
  console.log(`[distill] 新条目: ${accepted.length}/${classifiedFacts.length}`);

  if (accepted.length === 0) {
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

// 模块守卫：仅 CLI 直接运行时执行 main()。require 本文件（如测试复用内部函数）不触发蒸馏/写文件/调 API。
if (require.main === module) {
  writePid();
  process.on('exit', releasePid);
  main().catch(e => { console.error('[distill] 错误:', e.message); process.exit(1); });
}
// 供测试复用（纯函数，不执行 main）
module.exports = { isPureAddressAssertion, generateMemoryNow, generateSaga, generateMarkdown, writeMarkdown, writeMemoryNow, distinctiveText, bigramSet, bigramJaccard, isNearDuplicate, loadIndex, factSimilarity, isMilestone, splitArchive, saveIndex, loadArchive, getHotEntries, deduplicateAndMerge, semanticDedupBatch, emptyIndex, normalizeIndex };
