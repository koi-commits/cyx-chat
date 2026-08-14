'use strict';
// 索引滚动备份 + 恢复（issue 06）—— memory-index.json 每次写前做滚动备份，写坏/误删可从上一份恢复，cyx 不失忆。
//
// 提交点语义（M1 止血最小方案，ko'i 已确认）：
//   saveIndex 的「滚动备份旧提交 → tmp → 原子 rename 新提交」即整次 distill 的提交点。.bak-1 是上一个
//   可回滚的提交点，.bak-N 是最旧保留。其余 append-only 流（supplements/tech-log/lang-habits）写坏靠
//   watch.js checkpoint 重放接上，不参与回滚——只有 index.json 这个「记忆图真相源」需要备份/恢复。
//
// 为什么不是 in-progress 标记：索引写本身是 tmp→rename 原子写，崩溃不可能把 index.json 写半截；真正
// 会丢记忆的是「外部写坏/误删 → loadIndex 静默回退空索引」。所以止血点是「写前备份 + 加载失败自动恢复」，
// 不引入跨流状态机。
//
// filePath / keep 均参数化，测试用临时目录，不碰真实记忆文件。

const fs = require('fs');

const BACKUP_KEEP = 5; // 保留最近 N 份

function bakPath(filePath, n) {
  return `${filePath}.bak-${n}`;
}

// 滚动备份：当前 filePath 存为 .bak-1，旧的依次后移，超过 keep 的最旧一份删除。
// 文件不存在则跳过（首次初始化无旧档可备）。单份失败静默——备份是兜底，不因备份失败中断主写入。
function rollingBackup(filePath, keep = BACKUP_KEEP) {
  if (!fs.existsSync(filePath)) return;
  try { if (fs.existsSync(bakPath(filePath, keep))) fs.unlinkSync(bakPath(filePath, keep)); } catch { /* ignore */ }
  for (let k = keep - 1; k >= 1; k--) {
    const from = bakPath(filePath, k);
    if (!fs.existsSync(from)) continue;
    try { fs.renameSync(from, bakPath(filePath, k + 1)); } catch { /* ignore */ }
  }
  try { fs.copyFileSync(filePath, bakPath(filePath, 1)); } catch { /* ignore */ }
}

// 原子写 + 写前滚动备份：rollingBackup → write tmp → rename。写坏不会毁掉上一份（旧档已进 .bak-1）。
function atomicWriteWithBackup(filePath, data, keep = BACKUP_KEEP) {
  rollingBackup(filePath, keep);
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, data, 'utf8');
  fs.renameSync(tmp, filePath);
}

// 从最新到最旧扫描 .bak-1..bak-keep，找到第一个存在的备份就恢复到 filePath；全部没有 → false。
// 恢复也走 tmp→rename 原子写，不会把坏档覆盖成半截。
function restoreLatest(filePath, keep = BACKUP_KEEP) {
  for (let n = 1; n <= keep; n++) {
    const bak = bakPath(filePath, n);
    if (!fs.existsSync(bak)) continue;
    try {
      fs.copyFileSync(bak, `${filePath}.tmp`);
      fs.renameSync(`${filePath}.tmp`, filePath);
      return true;
    } catch { /* 试下一个 */ }
  }
  return false;
}

module.exports = { BACKUP_KEEP, bakPath, rollingBackup, atomicWriteWithBackup, restoreLatest };
