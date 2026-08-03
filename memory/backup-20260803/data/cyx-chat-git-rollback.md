---
name: cyx-chat-git-rollback
description: cyx-chat git 回滚步骤和注意事项
metadata: 
  node_type: memory
  type: project
  originSessionId: 52c0ec23-dbf3-4758-8f86-fa701f1171ce
  modified: 2026-07-25T05:12:01.904Z
---

# cyx-chat git 回滚

初始提交: `0190770` — "初始提交：cyx-chat QQ AI 数字分身"
仓库路径: `D:\Claude code\cyx-chat`

## 回滚命令

```bash
cd "D:\Claude code\cyx-chat"
git reset --hard 0190770     # 或其他 commit
```

## 回滚后必须重新安装依赖

```
npm install          # 根目录（electron 等）
cd proxy && npm install   # filter.js 的 ws 依赖
```

**Why:** `node_modules/` 被 `.gitignore` 排除，不在版本控制中。回滚后代码恢复了但依赖缺失，不装依赖 filter.js 和 electron 都跑不起来。

**How to apply:** 每次说"回滚 cyx-chat"或"恢复"时，提醒用户跑这俩 `npm install`。
