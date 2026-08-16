// distill 拆分（M4.1）— 常量层：路径 / 数值阈值 / 词表 / CLI 标志 / 日期工具。
// 只含数据与纯日期函数；依赖 config/identity（路径真相源）+ node 内置。
// 注意：本文件位于 memory/distill/，__dirname 比原 distill.js 深一层，CHECKPOINT 用 ROOT 归一。

const fs = require('fs');
const path = require('path');

// 共享身份配置（M4.2）——ko'i 家目录路径收敛到 config/identity.json，消除硬编码漂移
const { paths } = require('../../config/identity');

// cyx-chat 仓库根（memory/distill/ → .. → memory/ → .. → cyx-chat/）
const ROOT = path.join(__dirname, '..', '..');

const MEMORY_DIR = paths.memoryDir;
const CONV_LOG = path.join(MEMORY_DIR, '时间线', 'cyx-conversation-log.md');
const CHECKPOINT = path.join(ROOT, 'logs', 'watch-checkpoint.json');
const SUPPLEMENTS = path.join(MEMORY_DIR, '我们的记忆', 'cyx-persona-supplements.md');
const INDEX_JSON = path.join(MEMORY_DIR, '我们的记忆', 'memory-index.json');
const INDEX_MD = path.join(MEMORY_DIR, '我们的记忆', 'memory-index.md');
const ARCHIVE_JSON = path.join(MEMORY_DIR, '我们的记忆', 'memory-index-archive.json'); // 冷数据分片
const PERSONA = path.join(MEMORY_DIR, '我们的记忆', 'cyx-persona.md');
const LZT_PERSONA = path.join(MEMORY_DIR, '我们的记忆', 'lzt-persona.md');
const MEMORY_NOW = path.join(MEMORY_DIR, '我们的记忆', 'memory-now.md');
const PERSONA_PROPOSALS = path.join(MEMORY_DIR, '我们的记忆', 'persona-update-proposals.md');
const MEMORY_REVIEW = path.join(MEMORY_DIR, '我们的记忆', 'memory-review.md'); // 记忆纠错层审阅页（仅候选/冲突时写）

// === CLI 覆盖参数（--log / --fixture / --tech-log / --lang-habits）===
const LOG_OVERRIDE = (() => {
  const i = process.argv.indexOf('--log');
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : null;
})();
const FIXTURE = (() => {
  const i = process.argv.indexOf('--fixture');
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : null;
})();
const TECH_LOG_OVERRIDE = (() => {
  const i = process.argv.indexOf('--tech-log');
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : null;
})();
const LANG_HABITS_OVERRIDE = (() => {
  const i = process.argv.indexOf('--lang-habits');
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : null;
})();

// === 模式标志 ===
const DRY = process.argv.includes('--dry');
const FORCE = process.argv.includes('--force');
const BOOTSTRAP = process.argv.includes('--bootstrap');
const MIGRATE = process.argv.includes('--migrate');
// 彩排或 --dry 都只预览不写真实文件
const PREVIEW = DRY || !!FIXTURE;

// 依赖覆盖参数的输出路径
const TECH_LOG = TECH_LOG_OVERRIDE || path.join(MEMORY_DIR, '技术档案', 'tech-log.md');
const LANG_HABITS = LANG_HABITS_OVERRIDE || path.join(MEMORY_DIR, '我们的记忆', 'lzt-language-habits.md');

// === memory-now（L2 常驻层，v0.3）===
const MEMORY_NOW_HOT_DAYS = 7;          // 热事实窗口天数
const MEMORY_NOW_HOT_CAP = 80;          // 热窗口渲染条数硬上限
const MEMORY_NOW_THREAD_KEYWORDS = ['约定', '承诺', '答应', '待办', '计划', '之后', '未来', '戒期', '节制', '下周', '开学', '明天', '等会儿'];

// === 配置阈值 ===
const ARCHIVE_DAYS = 90;           // 超过此天数自动归档
const COOLING_DAYS = 14;           // 冷却标记阈值
const CONSOLIDATE_INTERVAL = 10;   // 每 N 次 distill 执行碎片合并
const CONSOLIDATE_MIN_FRAGMENTS = 4; // 同实体至少 N 条碎片才合并
const SAGA_MAX_GAP_DAYS = 7;       // saga 更新时间天花板
const SAGA_COLD_START_HOURS = 12;  // 冷启动 saga 补偿阈值
const SAGA_EVENT_THRESHOLD = 20;   // 累积事件数触发 saga 更新
const IN_PROGRESS_HOURS = 6;       // 最近对话在此时间内 → saga 标 [进行中]
// v0.4.3：saga 质量守卫
const SAGA_MAX_INPUT_EVENTS = 40;  // 输入剪枝上限
const SAGA_MIN_OUTPUT_LEN = 150;   // 输出下限（低于视为退化）
const SAGA_COVER_SHARED = 3;       // 覆盖率 bigram 阈值
const SAGA_MIN_COVERED = 3;        // 覆盖下限

// === 章节体检阈值 ===
const HEALTH_CHECK_INTERVAL_DAYS = 7;
const HEALTH_WINDOW_DAYS = 30;
const HEALTH_MIN_FREQ = 2;

// === 记忆纠错层（tier 1+2，2026-08-16，cyx-hardening-plan 步骤 4）===
// 强烈表达 → 自动晋升（"重复出现 / 强烈表达"自动晋升规则的一半；另一半是 dedupe 的重复出现晋升）
const STRONG_ASSERTION_WORDS = [
  '约定', '承诺', '答应', '决定', '确定', '必须', '确认',
  '再也不会', '永远', '告白', '表白', '分手', '复合', '结婚',
  '确立', '成为恋人'
];

// 已知实体 → 置信度加分（审阅展示用，不直接决定候选）
const KNOWN_ENTITIES = ['cyx', 'lzt', 'cyx↔lzt', 'Sakura', '绘梨衣', '余璟瑶', '李政泰', '廖章涛', '妈妈', '爸爸'];

// 候选判定阈值：只有风险信号才标 candidate，否则默认 active（自动晋升，不逐条人工预审）
const CANDIDATE_SHORT_FACT = 16;      // 实体未归类 + 事实短于此字数 → 需要人判断
const CANDIDATE_AMBIGUOUS_MIN = 0.45; // 与现有 active 相似度落在此区间、既非清断重复(>0.6)也非清断矛盾 → 需要人判断
const CANDIDATE_AMBIGUOUS_MAX = 0.6;

// 高影响事实关键词（2026-08-16，步骤 4 追加）：命中即强制 candidate——**即使默认强表达自动晋升**。
// 五类：健康 / 身份 / 住址 / 时间安排 / 长期承诺。宁可多收漏审，也不让一次误提炼在长期上下文放大。
// 刻意不含日常高频词（答应/决定/考试/生病/吃药）——那会淹没审阅队列；与 STRONG_ASSERTION_WORDS 的重叠
// （结婚/复合/分手/告白等生命周期级承诺）正是本规则的意义：强表达也先给 lzt 过目。
const HIGH_IMPACT_KEYWORDS = [
  // 健康
  '过敏', '住院', '手术', '怀孕', '流产', '病史', '诊断', '疾病', '病历', '血压', '血糖', '抑郁症', '焦虑症', '骨折', '疫苗',
  // 身份
  '生日', '血型', '身份证', '户籍', '真名', '原名', '老家', '出生日期',
  // 住址
  '地址', '住址', '搬家', '换房', '租房', '门牌', '宿舍号',
  // 时间安排
  '高考', '开学', '报到', '面试', '报名',
  // 长期承诺（生命周期级）
  '结婚', '复合', '分手', '告白', '表白', '求婚', '订婚', '永远', '一辈子', '再也不会'
];

// === 关系重大事件关键词（触发即时 saga 更新）===
const RELATIONSHIP_KEYWORDS = [
  '告白', '分手', '吵架', '冷战', '和好', '承诺', '约定', '见面',
  '在一起', '喜欢', '爱', '男朋友', '女朋友', '关系确认', '重要决定',
  '删好友', '拉黑', '复合', '求婚', '订婚', '结婚'
];

// === 实体归一化 + 去重强化（v0.3）===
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

const COUPLE_KEYWORDS = ['互称', '关系', '伴侣', '夫妻', '亲密', '老婆', '老公', '恋人', '恋爱', '约会', '约定', '承诺', '安全词', '戒期', '节制', '精神世界', '在一起', '爱你', '余生'];

// 里程碑 pin（v0.3，2026-08-14 收紧 P2 #14）：只保留真正的关系状态转折词
const MILESTONE_KEYWORDS = [
  '告白', '表白', '确立关系', '成为恋人', '确认关系', '关系确立',
  '分手', '复合', '结婚'
];

// === 约定类 canonical 合并（v0.4）===
const CANON_AGREEMENT_NOUNS = ['安全词', '戒期', '家规', '底线', '铁底线', '兑换券', '暗号', '铁律', '节制', '节制期', '平凡期', '平淡期'];
const CANON_COMPOUND_TOPICS = [
  '剧本', '赌约', '较量', '扮演', '剧情', '活动', '结婚', '计划',
  '挑战', '打赌', '输者', '请喝', '性关系', '姿势', '同意', '仪式',
  '亲密互动', '戴套', '喊停', '规则', '互称', '恋爱'
];
const AGREEMENT_CHANGE_WORDS = ['改成', '换成', '改为', '取消', '废除', '不再是', '调整为'];
const PURE_RESTATE_MAX_LEN = 28;

const AGREEMENT_NOUN_ALIAS = { '节制': '戒期', '节制期': '戒期', '平淡期': '平凡期' };
const CONTENT_ANCHORS = [
  '双倍', '收账', '偿还', '记账', '算账', '清心寡欲', '监督', '请喝', '奶茶',
  '角色扮演', '扮演', '剧本', '剧情', '勾引', '老师', '学生', 'sakura', '希希', '师生',
  '戴套', '喊停', '性行为',
  '想到啥发啥',
  '廖章涛', '真名'
];
const PROPER_NOUN_ANCHORS = ['廖章涛', '李政泰', '余璟瑶'];
const ANCHOR_MERGE_MAX_LEN = 60;

const PURE_ADDRESS_PHRASES = ['老婆', '老公', '相公', '大人', '小猫老婆', '吸猫的', '宝宝'];
const PURE_GENERIC_FRAMING = ['互称', '以', '关系', '亲密', '处于', '恋人', '恋爱', '情侣', '伴侣', '确认', '明确', '与', '和', '及', '并', '为', '发展', '成', '在', '对话', '中', '的', '相互', '称呼', '彼此', '正式'];

// === 日期工具 ===
// memory 系统内所有"今天/截止"日期一律按 Asia/Shanghai 计算。
function todayCN(offsetDays = 0) {
  return new Date(Date.now() - offsetDays * 86400000)
    .toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
}

module.exports = {
  ROOT, MEMORY_DIR, CONV_LOG, CHECKPOINT, SUPPLEMENTS, INDEX_JSON, INDEX_MD,
  ARCHIVE_JSON, PERSONA, LZT_PERSONA, MEMORY_NOW, PERSONA_PROPOSALS, MEMORY_REVIEW,
  LOG_OVERRIDE, FIXTURE, TECH_LOG_OVERRIDE, LANG_HABITS_OVERRIDE,
  DRY, FORCE, BOOTSTRAP, MIGRATE, PREVIEW, TECH_LOG, LANG_HABITS,
  MEMORY_NOW_HOT_DAYS, MEMORY_NOW_HOT_CAP, MEMORY_NOW_THREAD_KEYWORDS,
  ARCHIVE_DAYS, COOLING_DAYS, CONSOLIDATE_INTERVAL, CONSOLIDATE_MIN_FRAGMENTS,
  SAGA_MAX_GAP_DAYS, SAGA_COLD_START_HOURS, SAGA_EVENT_THRESHOLD, IN_PROGRESS_HOURS,
  SAGA_MAX_INPUT_EVENTS, SAGA_MIN_OUTPUT_LEN, SAGA_COVER_SHARED, SAGA_MIN_COVERED,
  HEALTH_CHECK_INTERVAL_DAYS, HEALTH_WINDOW_DAYS, HEALTH_MIN_FREQ,
  STRONG_ASSERTION_WORDS, KNOWN_ENTITIES, CANDIDATE_SHORT_FACT,
  CANDIDATE_AMBIGUOUS_MIN, CANDIDATE_AMBIGUOUS_MAX, HIGH_IMPACT_KEYWORDS,
  RELATIONSHIP_KEYWORDS, CANON_ENTITY_MAP, COUPLE_KEYWORDS, MILESTONE_KEYWORDS,
  CANON_AGREEMENT_NOUNS, CANON_COMPOUND_TOPICS, AGREEMENT_CHANGE_WORDS,
  PURE_RESTATE_MAX_LEN, AGREEMENT_NOUN_ALIAS, CONTENT_ANCHORS, PROPER_NOUN_ANCHORS,
  ANCHOR_MERGE_MAX_LEN, PURE_ADDRESS_PHRASES, PURE_GENERIC_FRAMING,
  todayCN
};
