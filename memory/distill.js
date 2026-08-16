// 记忆提炼器 v2 — 分析对话日志，生成改进笔记 + 提取新事实 + 维护分类记忆索引
// 用法:
//   node distill.js             正常增量提炼
//   node distill.js --dry       只预览不写入
//   node distill.js --force     强制提炼（忽略今日已提炼检查）
//   node distill.js --bootstrap 从 supplements 回填全部已有事实到索引
//   node distill.js --confirm <id>   确认候选晋升（记忆纠错层，只走 CLI）
//   node distill.js --reject <id>    拒绝候选（不再进上下文，原文保留）
//   node distill.js --replace <id> <新文本>  改写事实（旧文本进 revisions）
//
// 薄壳（M4.1，2026-08-14）：真实实现已拆到 distill/ 子目录（constants/text/index/classify/
// dedupe/merge/saga/lifecycle/markdown/persona-check/bootstrap/techlog/langhabits/main）。
// 本文件只做两件事：① 保留 require.main===module 守卫（watch.js spawn 依赖）② 重导出测试/public API。

const { writePid, releasePid } = require('./distill-liveness');
const { main } = require('./distill/main');

const text = require('./distill/text');
const index = require('./distill/index');
const classify = require('./distill/classify');
const dedupe = require('./distill/dedupe');
const merge = require('./distill/merge');
const saga = require('./distill/saga');
const lifecycle = require('./distill/lifecycle');
const markdown = require('./distill/markdown');
const review = require('./distill/review');

// 模块守卫：仅 CLI 直接运行时执行 main()。require 本文件（如测试复用内部函数）不触发蒸馏/写文件/调 API。
if (require.main === module) {
  writePid();
  process.on('exit', releasePid);
  main().catch(e => { console.error('[distill] 错误:', e.message); process.exit(1); });
}

// 供测试复用（纯函数，不执行 main）——导出面与原 god script（2551 行）逐名一致。
module.exports = {
  isPureAddressAssertion: text.isPureAddressAssertion,
  generateMemoryNow: markdown.generateMemoryNow,
  generateSaga: saga.generateSaga,
  generateMarkdown: markdown.generateMarkdown,
  writeMarkdown: markdown.writeMarkdown,
  writeMemoryNow: markdown.writeMemoryNow,
  distinctiveText: text.distinctiveText,
  bigramSet: text.bigramSet,
  bigramJaccard: text.bigramJaccard,
  isNearDuplicate: text.isNearDuplicate,
  loadIndex: index.loadIndex,
  factSimilarity: text.factSimilarity,
  isMilestone: text.isMilestone,
  splitArchive: index.splitArchive,
  saveIndex: index.saveIndex,
  loadArchive: index.loadArchive,
  getHotEntries: index.getHotEntries,
  deduplicateAndMerge: dedupe.deduplicateAndMerge,
  semanticDedupBatch: dedupe.semanticDedupBatch,
  computeConfidence: dedupe.computeConfidence,
  decideEntryStatus: dedupe.decideEntryStatus,
  promoteCandidate: dedupe.promoteCandidate,
  isHighImpact: dedupe.isHighImpact,
  pendingCandidates: review.pendingCandidates,
  generateReview: review.generateReview,
  writeReviewIfNeeded: review.writeReviewIfNeeded,
  writeReviewAlways: review.writeReviewAlways,
  mutateReview: review.mutateReview,
  commitReview: review.commitReview,
  emptyIndex: index.emptyIndex,
  normalizeIndex: index.normalizeIndex,
  classifyHeuristic: classify.classifyHeuristic,
  shouldUpdateSaga: saga.shouldUpdateSaga,
  archiveOldEntries: lifecycle.archiveOldEntries,
  shouldConsolidate: lifecycle.shouldConsolidate,
  mergeExistingDuplicates: merge.mergeExistingDuplicates,
  normalizeEntity: text.normalizeEntity,
};
