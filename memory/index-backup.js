'use strict';
// 索引滚动备份 + 恢复（issue 06）—— memory-index.json 每次写前做滚动备份，写坏/误删可从上一份恢复，cyx 不失忆。
//
// 提交点语义（M1 止血最小方案，ko'i 已确认）：
//   saveIndex 的「滚动备份旧提交 → tmp → 原子 rename 新提交」即整次 distill 的提交点。.bak-1 是上一个
//   可回滚的提交点，.bak-N 是最旧保留。其余 append-only 流（supplements/tech-log/lang-habits）写坏靠
//   watch.js checkpoint 重放接上，不参与回滚——只有 index.json 这个「记忆图真相源」需要备份/恢复。
//
// 为什么不是 in-progress 标记：索引写本身是 tmp→rename 原子写，崩溃不可能把 index.json 写半截；真正
// 会丢记忆的是「外部写坏/误删 → loadIndex 静默回退空索引」。所以止血点是「写前备份 + 加载失败自动恢复」。
//
// 已知局限（M1 范围）：自动恢复只覆盖「文件缺失 / JSON 无法解析」这类语法级损坏；若 distill 逻辑 bug 写出一份
// 合法但内容错误的索引（条目丢失/错乱），loadIndex 无法自动识别——这类逻辑损坏靠 .bak-N 人工回滚（手动恢复）。
//
// filePath / keep 均参数化，测试用临时目录，不碰真实记忆文件。

const fs = require('fs');

const BACKUP_KEEP = 5; // 保留最近 N 份

function bakPath(filePath, n) {
  return `${filePath}.bak-${n}`;
}

// 滚动备份：当前 filePath 存为 .bak-1，旧的依次后移，超过 keep 的最旧一份删除。
// 返回：文件不存在（首次初始化，无旧档可备）或成功复制出 .bak-1 → true；文件存在但复制失败 → false（本次无兜底）。
// 后移/删旧失败静默（丢一份旧备份不致命），只有「当前档 → .bak-1」这一步失败才返回 false。
function rollingBackup(filePath, keep = BACKUP_KEEP) {
  if (!fs.existsSync(filePath)) return true;
  try { if (fs.existsSync(bakPath(filePath, keep))) fs.unlinkSync(bakPath(filePath, keep)); } catch { /* ignore */ }
  for (let k = keep - 1; k >= 1; k--) {
    const from = bakPath(filePath, k);
    if (!fs.existsSync(from)) continue;
    try { fs.renameSync(from, bakPath(filePath, k + 1)); } catch { /* ignore */ }
  }
  try {
    fs.copyFileSync(filePath, bakPath(filePath, 1));
    return true;
  } catch {
    return false;
  }
}

// 原子写 + 写前滚动备份：rollingBackup → write tmp → rename。备份失败时告警但仍写（写新档是主目标，备份是兜底）。
function atomicWriteWithBackup(filePath, data, keep = BACKUP_KEEP) {
  if (!rollingBackup(filePath, keep)) {
    console.warn('[index-backup] 滚动备份失败，本次写入无 .bak 兜底:', filePath);
  }
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, data, 'utf8');
  fs.renameSync(tmp, filePath);
}

// 只读：从最新到最旧扫 .bak-1..bak-keep，返回第一个存在且可读的备份原文；全部没有/读不到 → null。
// 不写盘，供 loadIndex 在恢复时先读、再决定是否写回（预览态只读不写）。
function readLatestBackup(filePath, keep = BACKUP_KEEP) {
  for (let n = 1; n <= keep; n++) {
    const bak = bakPath(filePath, n);
    if (!fs.existsSync(bak)) continue;
    try { return fs.readFileSync(bak, 'utf8'); } catch { /* 试下一个 */ }
  }
  return null;
}

// 恢复：从最新备份读原文写回 filePath（tmp→rename）。成功 → true；无任何备份/写失败 → false。
function restoreLatest(filePath, keep = BACKUP_KEEP) {
  const content = readLatestBackup(filePath, keep);
  if (content === null) return false;
  try {
    fs.writeFileSync(`${filePath}.tmp`, content, 'utf8');
    fs.renameSync(`${filePath}.tmp`, filePath);
    return true;
  } catch {
    return false;
  }
}

module.exports = { BACKUP_KEEP, bakPath, rollingBackup, atomicWriteWithBackup, readLatestBackup, restoreLatest };
