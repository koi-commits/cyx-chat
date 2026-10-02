'use strict';

const MESSAGE_START_RE = /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?\]\s+\*\*(lzt|cyx)\*\*/i;
const HEALTH_MARKER_RE = /\[CYX-HEALTH-CHECK:[A-Za-z0-9._-]+\]/i;
// ③ 断线注记（watch.js appendOutageNote 写的 `**系统**:` 行，2026-09-28）。
//   契约与 HEALTH_MARKER 同一个：**原文永久保留，只是不进提炼输入**。
//   为什么也要挡：那条注记是给 cyx 看的**脚手架**（"你断线了，问问他有没有发过"），
//   不是对话。放进去会让事实提取把它当成 cyx 的行为/能力写进人设（本仓的规矩是技术描述只进 tech-log）；
//   而"cyx 断线后确实问了一句"这种**真对话**会作为普通 `**cyx**:` 行照常被提炼 —— 该记的一分不少。
const OUTAGE_NOTE_RE = /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?\]\s+\*\*系统\*\*\s*:/;

function filterHealthCheckExchanges(raw) {
  const source = String(raw || '');
  const lines = source.split('\n');
  const output = [];
  let block = [];
  let excluded = false;
  let excludedExchanges = 0;

  function flush() {
    if (!block.length) return;
    if (excluded) excludedExchanges++;
    else output.push(...block);
    block = [];
    excluded = false;
  }

  for (const line of lines) {
    // 断线注记**自成一块**、整块剔除。先 flush **而不是**让它并入上一块：
    //   注记前面那一节常常正是「lzt 问了、cyx 没能回」—— 那是这段里最该被记住的一条，
    //   并进被剔除的块里就等于连它一起丢了。
    if (OUTAGE_NOTE_RE.test(line)) {
      flush();
      excludedExchanges++;
      continue;
    }
    const start = line.match(MESSAGE_START_RE);
    if (start && start[1].toLowerCase() === 'lzt' && block.length) flush();
    if (start && start[1].toLowerCase() === 'cyx' && block.length &&
        block.some(item => MESSAGE_START_RE.test(item) && /\*\*cyx\*\*/i.test(item))) {
      flush();
    }
    if (start || block.length) {
      block.push(line);
      if (HEALTH_MARKER_RE.test(line)) excluded = true;
    } else {
      output.push(line);
    }
  }
  flush();

  return { raw: source, extraction: output.join('\n').trim(), excludedExchanges };
}

module.exports = { filterHealthCheckExchanges, HEALTH_MARKER_RE, OUTAGE_NOTE_RE };
