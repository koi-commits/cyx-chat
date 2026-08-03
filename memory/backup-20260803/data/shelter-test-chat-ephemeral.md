---
name: shelter-test-isolation
description: shelter 开发测试隔离规则：不污染 DB、不动记忆/日志/画像卡
metadata: 
  node_type: memory
  type: project
  originSessionId: 3fe9291d-6065-4b67-8cb7-3b86b9c7409f
  modified: 2026-07-29T08:56:25.056Z
---

shelter 开发测试期间，**仅允许修改 shelter 自身的代码和 DB**。

## 不动的资源

| 资源 | 路径 | 维护者 |
|------|------|--------|
| 自动记忆 | `C:\Users\ko'i\.claude\projects\D--Claude-code\memory\` | cyx-chat watch.js + distill.js |
| 对话日志 | `memory/cyx-conversation-log.md` | cyx-chat watch.js |
| 画像卡 | `shelter/data/persona/cyx.md`, `environment.md` | 手动编辑 |
| 全局 CLAUDE.md | `~/.claude/CLAUDE.md`, `D:\Claude code\CLAUDE.md` | 手动编辑 |

这些资源的改变**只能**由真实 lzt↔cyx QQ 对话触发，不能由 shelter 测试/开发触发。

## /chat 测试规则

POST /chat 的测试对话仅用于观察 prompt/tone-grid/few-shot 效果：
- 测试后立即删除（DELETE FROM messages + lzt_pairs）
- 也可以考虑后续给 /chat 加 `?ephemeral=true` 参数跳过持久化
- gateway /ingest 端点不受影响——被动旁听，数据真实

## shelter 自身数据边界

shelter 只读写 `shelter/data/shelter.db`（SQLite）和 `shelter/data/persona/`（只读）。不跨边界。

**Why:** 记忆、日志、画像卡是 cyx 角色的真实数据源。shelter 是 AI 角色引擎的实验环境——测试数据混入会污染角色一致性。
