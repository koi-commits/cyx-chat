// 手动翻页命令 — 成长型记忆库 v0.2（spec: docs/memory-growth-spec.md）
// 用法:
//   node roll-log.js "章节名"   立即把当前活动对话日志归档为一本新章节，并开新本
// watch.js 通过 require('./roll-log.js') 复用 performRoll 做自动换本（软上限+静默/硬上限）。
//
// ⚠️ 路径常量与 watch.js 保持一致，改动时两边同步。
const fs = require('fs');
const path = require('path');
const { paths } = require('../config/identity');

// 路径可被环境变量覆盖（彩排/测试用，避免碰真实记忆库），缺省用固定路径
const MEMORY_DIR = process.env.ROLL_MEMORY_DIR || paths.memoryDir;
const CONV_LOG = path.join(MEMORY_DIR, '时间线', 'cyx-conversation-log.md');
const CHECKPOINT = process.env.ROLL_CHECKPOINT || path.join(__dirname, '..', 'logs', 'watch-checkpoint.json');

// 从 checkpoint 读当前活动日志路径（向前兼容：无字段或文件缺失时回退固定名）
function getActiveLogPath() {
  try {
    if (fs.existsSync(CHECKPOINT)) {
      const cp = JSON.parse(fs.readFileSync(CHECKPOINT, 'utf8'));
      if (cp.activeLogPath && fs.existsSync(cp.activeLogPath)) return cp.activeLogPath;
    }
  } catch (e) { /* 损坏则回退 */ }
  return CONV_LOG;
}

// 新本模板：开头带 frontmatter + "接上文"块 + 关联档案链接（spec 第 2 步衔接）
// 这样 cyx 下次启动读到新本开头，就知道上一本是哪本、要点在哪；Obsidian 图谱也不再是孤岛。
function buildNewLogTemplate(archivePath, safeTitle) {
  let range = '';
  try {
    const { extractRange } = require('./chapter-card.js');
    const r = extractRange(fs.readFileSync(archivePath, 'utf8'));
    if (r.first && r.last) range = `（${r.first} ~ ${r.last}）`;
  } catch (e) { /* 读不到时间范围就算了 */ }
  return `---
name: cyx-conversation-log
description: lzt 与 cyx AI 分身的对话记录，用于持续改善 cyx 形象
metadata:
  node_type: memory
  type: project
  prevChapter: ${safeTitle}
---

# cyx 分身对话日志

> 📖 接上文：[[${safeTitle}]]${range ? ' ' + range : ''}
> 🔗 关联档案：[[memory-index]] · [[cyx-persona]] · [[lzt-persona]]

`;
}

// 执行换本：把活动日志归档为带章节名的新文件，并新建空活动日志。
// 返回 { archivePath, size, count }；无内容可归档时返回 null。
function performRoll(title) {
  const active = getActiveLogPath();
  if (!fs.existsSync(active)) {
    console.log('[roll] 活动日志不存在，无需换本:', active);
    return null;
  }
  const stat = fs.statSync(active);
  if (stat.size === 0) {
    console.log('[roll] 活动日志为空，跳过换本（没什么好归档的）');
    return null;
  }

  const now = new Date();
  const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const safeTitle = String(title || '').replace(/[\\/:*?"<>|\r\n]/g, '').trim().slice(0, 30) || '续章';
  const dir = path.dirname(active);

  // 归档名：cyx-conversation-log-YYYY-MM-章节名.md，同名冲突加序号
  let archivePath = path.join(dir, `cyx-conversation-log-${ym}-${safeTitle}.md`);
  let i = 2;
  while (fs.existsSync(archivePath)) {
    archivePath = path.join(dir, `cyx-conversation-log-${ym}-${safeTitle}-${i}.md`);
    i++;
  }

  // 原子换本：rename 归档完整内容 → 新建带"接上文"模板的活动文件
  fs.renameSync(active, archivePath);
  fs.writeFileSync(active, buildNewLogTemplate(archivePath, safeTitle), 'utf8');

  // 更新 checkpoint（activeLogPath 仍指向固定名活动文件）
  let checkpoint = {};
  try {
    if (fs.existsSync(CHECKPOINT)) checkpoint = JSON.parse(fs.readFileSync(CHECKPOINT, 'utf8'));
  } catch (e) { /* 损坏则重建 */ }
  if (typeof checkpoint !== 'object' || checkpoint === null) checkpoint = {};
  checkpoint.activeLogPath = active;
  checkpoint.lastRolledAt = new Date().toISOString();
  checkpoint.rollCount = (checkpoint.rollCount || 0) + 1;

  try {
    const cdir = path.dirname(CHECKPOINT);
    if (!fs.existsSync(cdir)) fs.mkdirSync(cdir, { recursive: true });
    const tmp = CHECKPOINT + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(checkpoint, null, 2), 'utf8');
    fs.renameSync(tmp, CHECKPOINT);
  } catch (e) {
    console.error('[roll] checkpoint 写入失败:', e.message);
  }

  const sizeMB = (stat.size / 1024 / 1024).toFixed(2);
  console.log(`[roll] 📖 换本完成 → ${path.basename(archivePath)} (${sizeMB}MB, 第 ${checkpoint.rollCount} 本)`);
  console.log(`[roll] 新活动日志: ${active}`);
  console.log('[roll] 章节记忆卡生成见 spec 第 2 步（后续上线）');
  return { archivePath, size: stat.size, count: checkpoint.rollCount };
}

// 直接运行: node roll-log.js "章节名"
if (require.main === module) {
  const title = process.argv[2] || '新章节';
  const result = performRoll(title);
  if (!result) process.exit(1);
  // 翻本成功后同步等章节卡生成（spec 第 2 步）；失败不影响翻本结果
  try {
    const { generateCard } = require('./chapter-card.js');
    generateCard(result.archivePath, title)
      .then(cardPath => {
        console.log(`[roll] 📇 章节卡: ${cardPath}`);
        process.exit(0);
      })
      .catch(e => {
        console.error(`[roll] 章节卡生成失败（翻本已完成）:`, e.message);
        process.exit(0);
      });
  } catch (e) {
    console.error('[roll] 章节卡模块加载失败:', e.message);
    process.exit(0);
  }
}

module.exports = { performRoll };
