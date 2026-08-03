---
name: git-commit-simplify-rule
description: 提交代码前必须先执行 /simplify 压缩上下文
metadata: 
  node_type: memory
  type: feedback
  originSessionId: 2b56ee41-e8da-4a1d-9a94-1741f23deb91
---

提交任何 git commit 之前，必须先执行 `/simplify` 命令压缩对话上下文，然后再提交。这是一个强制规则，由 PreToolUse hook 在 `git commit` 命令前拦截执行。

**Why:** 用户要求在代码提交前自动压缩上下文，避免在 commit message 中产生过多无关对话内容，同时节省 token。

**How to apply:** 在执行 `git commit` 之前，先运行 `/simplify`，压缩完成后再提交。
