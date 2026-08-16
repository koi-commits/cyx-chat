// distill 拆分（M4.1）— 索引读写层：normalize/empty/load/save/splitArchive/倒排索引/热条目。
// 依赖：constants（路径 + todayCN + PREVIEW）、index-backup（原子写/备份）。

const fs = require('fs');
const { INDEX_JSON, ARCHIVE_JSON, PREVIEW, todayCN } = require('./constants');
const { atomicWriteWithBackup, readLatestBackup } = require('../index-backup');

// 记忆纠错层（tier 1+2）：单条目读时兜底——存量条目向后兼容（默认空 sources/revisions，confidence 记 null）
function normalizeEntry(entry) {
  if (!entry) return entry;
  if (!Array.isArray(entry.sources)) entry.sources = [];
  if (!Array.isArray(entry.revisions)) entry.revisions = [];
  if (entry.confidence === undefined) entry.confidence = null;
  return entry;
}

function normalizeIndex(idx) {
  if (!idx.entries) idx.entries = {};
  if (!idx.keywordIndex) idx.keywordIndex = {};
  if (!idx.entityIndex) idx.entityIndex = {};
  if (!idx.timeline) idx.timeline = {};
  if (!idx.saga) idx.saga = { text: '', updated: null, inProgress: false, lastConversationDate: null };
  if (typeof idx.runCount !== 'number') idx.runCount = 0;
  if (!idx.stats) idx.stats = { totalEntries: 0, activeEntries: 0, archivedEntries: 0, candidates: 0, byCategory: {} };
  for (const e of Object.values(idx.entries)) normalizeEntry(e);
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
    const restored = readLatestBackup(indexPath);
    if (restored !== null) {
      try {
        const idx = normalizeIndex(JSON.parse(restored));
        if (PREVIEW) {
          console.log('[distill] [预览] memory-index.json 损坏，仅内存读取最新备份，不写回。');
        } else {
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

// 记忆纠错层（tier 1+2）：只把"冷状态"迁走——superseded/merged/archived + 已合并碎片。
// candidate/rejected 留在主索引（candidate 供审阅/CLI，rejected 供追溯），都绝不进 L1/L2 上下文（那些渲染层按 active 过滤）。
function isColdStatus(entry) {
  if (entry.consolidatedInto) return true;
  if (!entry.status) return false; // 无 status 的遗留条目留在主索引，不误迁
  return entry.status === 'superseded' || entry.status === 'merged' || entry.status === 'archived';
}

// 把冷状态条目迁到归档分片。返回归档分片条目总数。
function splitArchive(index, archivePath = ARCHIVE_JSON) {
  const archive = loadArchive(archivePath);
  let moved = 0;
  for (const [id, entry] of Object.entries(index.entries)) {
    if (isColdStatus(entry)) {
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
  const archiveCount = splitArchive(index, archivePath);
  index.updated = new Date().toISOString();
  const entries = Object.values(index.entries);
  const activeEntries = entries.filter(e => e.status === 'active' && !e.consolidatedInto);
  const candidateCount = entries.filter(e => e.status === 'candidate' && !e.consolidatedInto).length;
  index.stats.totalEntries = entries.length + archiveCount;
  index.stats.activeEntries = activeEntries.length; // 候选/rejected 不计入活跃
  index.stats.archivedEntries = archiveCount;
  index.stats.candidates = candidateCount;
  index.stats.byCategory = {};
  for (const e of activeEntries) {
    index.stats.byCategory[e.category] = (index.stats.byCategory[e.category] || 0) + 1;
  }
  atomicWriteWithBackup(indexPath, JSON.stringify(index, null, 2));
}

function nextEntryId(index) {
  const ids = Object.keys(index.entries).map(k => parseInt(k.slice(2)));
  const max = ids.length ? Math.max(...ids) : 0;
  return `e-${String(max + 1).padStart(3, '0')}`;
}

function updateInvertedIndexes(index, id, entry) {
  for (const kw of (entry.keywords || [])) {
    if (!index.keywordIndex[kw]) index.keywordIndex[kw] = [];
    if (!index.keywordIndex[kw].includes(id)) index.keywordIndex[kw].push(id);
  }
  const entity = entry.entity || '未归类';
  if (!index.entityIndex[entity]) index.entityIndex[entity] = [];
  if (!index.entityIndex[entity].includes(id)) index.entityIndex[entity].push(id);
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

function rebuildInvertedIndexes(index) {
  index.keywordIndex = {};
  index.entityIndex = {};
  index.timeline = {};
  for (const [id, entry] of Object.entries(index.entries)) {
    // 候选也入倒排索引（供重复出现晋升 / 去重发现），但不进 L1/L2（渲染层按 active 过滤）
    if ((entry.status !== 'active' && entry.status !== 'candidate') || entry.consolidatedInto) continue;
    updateInvertedIndexes(index, id, entry);
  }
}

// === 热事实窗口（L2 memory-now 用）===
function getHotEntries(index, days) {
  const cutoffStr = todayCN(days);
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

module.exports = {
  normalizeIndex, normalizeEntry, emptyIndex, loadIndex, loadArchive, saveArchive,
  splitArchive, saveIndex, isColdStatus,
  nextEntryId, updateInvertedIndexes, removeFromInvertedIndexes, rebuildInvertedIndexes, getHotEntries
};
