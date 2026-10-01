'use strict';

// 桥的日志。规格用户故事 14：链路上每一跳的结果都能从日志里验证，出问题时能定位而不是猜。
// 因此每跳都留一行带标记的日志：inbound / outbound / passive / active / upload / error。

const fs = require('fs');
const path = require('path');

const MAX_BYTES = 8 * 1024 * 1024;

function ts(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

class Logger {
  constructor({ file } = {}) {
    this.file = file;
    this.lines = []; // 供测试与 /health 读取最近若干行
  }

  _write(line) {
    const full = `[${ts()}] ${line}`;
    this.lines.push(full);
    if (this.lines.length > 500) this.lines.shift();
    console.log(full);
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      try {
        const st = fs.statSync(this.file);
        if (st.size > MAX_BYTES) fs.renameSync(this.file, `${this.file}.bak`);
      } catch { /* 文件不存在 → 无需轮转 */ }
      fs.appendFileSync(this.file, full + '\n');
    } catch { /* 日志写不进去不该拖垮桥 */ }
  }

  info(msg) { this._write(msg); }
  hop(tag, msg) { this._write(`[${tag}] ${msg}`); }
  error(msg) { this._write(`[error] ${msg}`); }
}

module.exports = { Logger, ts };
