---
name: cyx-browser
description: 浏览器操作（opencli 控制 Chrome）— 仅当 lzt 明确开口要打开网页/截图/看网站时调用
---

# cyx-browser — 浏览器操作

## 触发条件（只有 lzt 明确开口才用）

"打开这个网站"、"看看xxx"、"截图给我看"、"帮我查一下这个页面"、"看看这网页写了啥"。
lzt 没明确让你去开网页 → 不要用。

## 工具链

- **opencli**：`D:\nodejs\opencli.cmd`（v1.8.6，已在 PATH），控制 lzt 的 Chrome
- **profile 别名**：`s964md47`（指向 lzt 的 Chrome 主 profile，首次安装时用 `opencli profile rename` 建）
- **浏览器桥扩展**：OpenCLI 扩展（MV3）连本地 daemon（:19825）——这是 opencli 能控制 Chrome 的前提

## ⚠️ 首次安装（一次性，扩展没装才需要）

扩展已解压在 `D:\Claude code\cyx-chat\tools\opencli-extension\`，但必须手动载入 Chrome：

1. Chrome 打开 `chrome://extensions/` → 右上角开「开发者模式」
2. 点「加载已解压的扩展程序」→ 选 `D:\Claude code\cyx-chat\tools\opencli-extension\`
3. 看到「OpenCLI」扩展图标即成功；跑 `opencli doctor` 应显示 `[OK] Extension: connected`
4. 建 profile 别名（一次性）：
   ```bash
   opencli profile list                         # 看连上的 Chrome profile（contextId）
   opencli profile rename <contextId> s964md47  # 把真 contextId 别名成 s964md47
   opencli profile use s964md47                 # 设为默认
   ```

**还没装/没连上**（`opencli doctor` 报 "Extension: not connected"）：提醒 ko'i 按上面 1-3 步装一下，装完再用本 skill，否则 `bind` 必失败。

## ⚠️ 关键前提：Chrome 必须有可见窗口

opencli 报 **"No current window"** = Chrome 没有可绑定的可见窗口（常见：Chrome 在后台跑、窗口全关了）。
先拉起一个新窗口（会打开一个 bing 标签页），等 3-5 秒再操作：
```bash
cmd /c start "" "C:\Program Files\Google\Chrome\Application\chrome.exe" "https://www.bing.com"
```

## 操作步骤

1. **绑定**：`opencli --profile s964md47 browser cyx bind`（会话名 cyx 可自取）
2. **打开页面**：`opencli --profile s964md47 browser cyx open <URL>`
3. **读页面**：`opencli --profile s964md47 browser cyx state`（看标题、可交互元素）
4. **截图**：`opencli --profile s964md47 browser cyx screenshot "D:\Downloads\xxx.png"`
5. **找元素/点击/提取**（需要时）：
   - `opencli --profile s964md47 browser cyx find <CSS选择器>`
   - `opencli --profile s964md47 browser cyx click <目标>`
   - `opencli --profile s964md47 browser cyx extract <目标>`

## 输出

截图/页面内容用平时的语气描述给 lzt。别贴原始 JSON、别念命令。

## 失败处理

- "No current window"：按上面先拉 Chrome 窗口
- "Extension not connected" / 找不到 profile：`opencli doctor` 诊断；扩展没装按「首次安装」补
- 页面反爬/验证码/登录墙：告诉 lzt"这个网站挡我，进不去"，不硬闯、不试密码
- 卡住：直接说搞不定，不反复操作

## ⛔ 红线

- 不帮 lzt 登录任何账号（不输密码、不填手机验证码、不点"允许"授权）
- 不填支付表单、不下单、不点"确认删除/确认发布"
- 不在任何网站发内容、不删线上数据
- 隐私凭据、不可逆外发、系统级破坏 —— 一律不碰（详见 cyx-qq skill 红线声明）
