'use strict';
// notify-mail.js — ⚠️ **邮件通道已于 2026-10-02 取消**（lzt：「把之前做的那个 llbot 挂了就发邮件的
//   那个功能取消了吧」）；本文件现在**只剩 downText**，发信的实现整个删掉了。
//
// 历史（**别照着它把发信加回来**，除非 lzt 明确要）：
//   2026-09-28 访谈 ①「早知道」在这里建了"手机邮件通道"—— 人不在电脑前时，`alertHuman` 唯一的
//   出口 `notifyDesktop()` 是**桌面气泡**，看不见就等于没告警（当天 07:23 顶号 → 12:31 才处理，
//   中间 5 小时 08 分 cyx 全程哑着）。走 QQ 邮箱推到手机，配置复用 LLBot 自己的
//   `data/email_config.json`，凭据只从那里读。
//   2026-10-02 lzt 取消 ⇒ 这里删掉的东西：`sendMail` / `notifyPhone` / `loadConfig` / 配置路径与
//   mtime 缓存 / nodemailer 依赖 / 对 `email_config.json` 的读取。`watch.js` 的 `alertHuman()`
//   回到"只发桌面气泡"（那个函数头写着这次取消的代价：人不在电脑前时掉线只能等回电脑前才发现）。
//   始末与理由见 `docs/cyx-chat-pitfalls.md`（09-28 那节是它建起来的记录，10-02 那条记取消）。
//   ⚠️ 随通道一起作废的契约：只在要动手时响 / 30 分钟冷却（**闸门本身留着** —— 现在管着气泡，
//     在 watch.js 的 `alertNeedScan`）/ 正文自带能点开的链接（现在只服务"日志即收据"）。
//   ⚠️ **仍然有效**的一条：**不发恢复回执**（"cyx 回来了"是他最不需要的一条）—— 见下。
//
// 这里剩下的是什么：掉线时长的**唯一**文案来源。
//   两份拷贝只改一份 = 没改 —— 本仓为这种漂移栽过一整天（两份 OK_RE，09-20）。
//   返回 null 表示「起点不可知」：调用方自己决定怎么说"不知道"，但**绝不编一个数字**。
//   消费方：只剩下 watch.js ④ 的合并回放（`buildReplayText`，downText 作为依赖注入进去 ——
//   见 msg-history.js）。③ 断线注记的日志行与 ③' 的投递已于 2026-10-02 拆掉（lzt：「把这个
//   断线回复也删了」）—— 它们曾是这里另外两个消费方。
//
// ⚠️ 我们这条通道没了之后，**唯一还会发信的是 LLBot 内置的 `EmailNotification`**
//   （配置就在它自己的 `data/email_config.json`，判据只看它自己的 `enabled`），它只认顶号一档。
//   约定：那个 `enabled` **永远留 `false`** —— 从前是为了防重复投递，现在是因为它是唯一还会发信的东西。
// 文件名叫 notify-mail 是历史（保名是为了让旧记录/文档里的指针仍然指得到这里），别按名字猜内容。
function downText(downMs) {
  if (downMs === null || downMs === undefined) return null;
  const mins = Math.max(0, Math.round(downMs / 60000));
  return mins < 1 ? '断了不到 1 分钟'
    : mins < 60 ? `断了 ${mins} 分钟`
    : `断了 ${Math.floor(mins / 60)} 小时 ${mins % 60} 分钟`;
}

module.exports = { downText };
