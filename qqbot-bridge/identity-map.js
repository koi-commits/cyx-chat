'use strict';

// openid ↔ QQ 号 映射，持久化到 data/identity-map.json。
//
// 腾讯侧只有按 bot 生成的 user_openid；下游全链路（filter 白名单语义、cyx-physio 注入 targetId、
// cc-connect 会话缓存、已积累的对话原文）只认 lzt 的 QQ 号。桥把 openid 换成 2677900455，
// 迁移对下游无感、对历史不断裂。
//
// 风控姿态锁死为"自用"：白名单只有 lzt 一人。绑定一旦建立，陌生 openid 一律拒绝。

const fs = require('fs');
const { atomicWriteSync } = require('../memory/atomic-write');

class IdentityMap {
  constructor({ path: mapPath, lztQq, cyxQq, lztOpenid } = {}) {
    this.path = mapPath;
    this.lztQq = String(lztQq);
    this.cyxQq = String(cyxQq);
    this.data = { lztOpenid: null, known: {} };
    this._load();
    // 配置里预置的 openid：首次运行不必等入站就能出站。
    if (lztOpenid) {
      this.data.lztOpenid = String(lztOpenid);
      this.data.known[String(lztOpenid)] = this.lztQq;
    }
  }

  _load() {
    if (!this.path || !fs.existsSync(this.path)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.path, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        this.data.lztOpenid = parsed.lztOpenid ? String(parsed.lztOpenid) : null;
        this.data.known = parsed.known && typeof parsed.known === 'object' ? parsed.known : {};
      }
    } catch (e) {
      // 损坏的表当空表用：宁可重新绑定一次，也不要整个桥起不来。旧文件留档不删。
      this.data = { lztOpenid: null, known: {} };
      this.loadError = e.message;
    }
  }

  _save() {
    if (!this.path) return;
    // 走项目统一的原子写（内含 Windows 锁类错误退避重试）——这张表会被反复覆盖，
    // 正是"同一文件连写"最容易撞 EPERM 的形状，别自己写 writeFileSync+renameSync。
    atomicWriteSync(this.path, JSON.stringify(this.data, null, 2) + '\n');
  }

  // 可观测面（/health 用），避免外部伸手进 this.data
  get lztOpenid() { return this.data.lztOpenid; }
  get boundCount() { return Object.keys(this.data.known).length; }

  qqForOpenid(openid) {
    return this.data.known[String(openid)] || null;
  }

  openidForQq(qq) {
    return this.data.lztOpenid && String(qq) === this.lztQq ? this.data.lztOpenid : null;
  }

  // 入站学习：已绑定过 → known；从未绑定 → 首次绑定；已绑定但来了别人 → 拒绝。
  learn(openid) {
    const id = String(openid);
    if (this.data.known[id] === this.lztQq) return { bound: true, qq: this.lztQq, reason: 'known' };
    if (this.data.lztOpenid) return { bound: false, qq: null, reason: 'not-whitelisted' };
    this.data.lztOpenid = id;
    this.data.known[id] = this.lztQq;
    this._save();
    return { bound: true, qq: this.lztQq, reason: 'first-bind' };
  }

  // 重新绑定：lzt 换号或重新添加机器人时 openid 会变。
  rebind(openid) {
    const id = String(openid);
    if (this.data.lztOpenid) delete this.data.known[this.data.lztOpenid];
    this.data.lztOpenid = id;
    this.data.known[id] = this.lztQq;
    this._save();
    return { bound: true, qq: this.lztQq, reason: 'rebind' };
  }
}

module.exports = { IdentityMap };
