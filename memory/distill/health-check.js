'use strict';

const MESSAGE_START_RE = /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?\]\s+\*\*(lzt|cyx)\*\*/i;
const HEALTH_MARKER_RE = /\[CYX-HEALTH-CHECK:[A-Za-z0-9._-]+\]/i;
// ③ 断线注记（`**系统**:` 行）—— ⚠️ **产生方已于 2026-10-02 拆掉**（lzt：「把这个断线回复也删了」），
//   这条规则现在只扫**历史遗留**行（09-28 五条 + 10-02 两条，都还在对话日志里、没清）。
//   契约与 HEALTH_MARKER 同一个：**原文永久保留，只是不进提炼输入**。
//   为什么也要挡：那条注记是给 cyx 看的**脚手架**（"你断线了，问问他有没有发过"），
//   不是对话。放进去会让事实提取把它当成 cyx 的行为/能力写进人设（本仓的规矩是技术描述只进 tech-log）；
//   而"cyx 断线后确实问了一句"这种**真对话**会作为普通 `**cyx**:` 行照常被提炼 —— 该记的一分不少。
//   ⚠️ 这条规则有保质期：等那几行滑出 distill 的**末尾 300 行**窗口，它就一条也拦不到了
//     （那时它既没干活、也没断言保护 —— 本仓「排除类规则要算实际拦下几条」的规矩）⇒ 到那天可以直接删掉。
//     在此之前留着：10-02 那两条（16:31 / 17:24）此刻还在窗口里。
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
