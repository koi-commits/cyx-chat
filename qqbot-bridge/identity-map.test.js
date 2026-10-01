'use strict';

// 身份映射单测。规格 Testing Decisions 第 5 条：
// 同一个 openid 反复到达时稳定映射；映射表重建后仍稳定。
//
// 为什么要这张表：腾讯只给 user_openid（按 bot 生成），而下游（filter 白名单、cyx-physio 注入
// targetId、cc-connect 会话缓存、已积累的对话原文）全部认 2677900455。桥必须把它换回去。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { IdentityMap } = require('./identity-map');

const LZT = '2677900455';
const CYX = '3981196346';

function tmpPath() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-idmap-')), 'identity-map.json');
}

test('首次入站即绑定 lzt 并落盘', () => {
  const p = tmpPath();
  const m = new IdentityMap({ path: p, lztQq: LZT, cyxQq: CYX });
  assert.strictEqual(m.qqForOpenid('OPENID-A'), null);

  const r = m.learn('OPENID-A');
  assert.deepStrictEqual(r, { bound: true, qq: LZT, reason: 'first-bind' });
  assert.strictEqual(m.qqForOpenid('OPENID-A'), LZT);
  assert.strictEqual(m.openidForQq(LZT), 'OPENID-A');
  assert.ok(fs.existsSync(p), '绑定必须持久化');
});

test('同一 openid 反复到达时映射稳定，且不重复改写', () => {
  const p = tmpPath();
  const m = new IdentityMap({ path: p, lztQq: LZT, cyxQq: CYX });
  m.learn('OPENID-A');
  const first = fs.readFileSync(p, 'utf8');

  assert.deepStrictEqual(m.learn('OPENID-A'), { bound: true, qq: LZT, reason: 'known' });
  assert.deepStrictEqual(m.learn('OPENID-A'), { bound: true, qq: LZT, reason: 'known' });
  assert.strictEqual(fs.readFileSync(p, 'utf8'), first, '重复 learn 不该改文件');
});

test('映射表重建后仍稳定', () => {
  const p = tmpPath();
  const a = new IdentityMap({ path: p, lztQq: LZT, cyxQq: CYX });
  a.learn('OPENID-A');

  const b = new IdentityMap({ path: p, lztQq: LZT, cyxQq: CYX });
  assert.strictEqual(b.qqForOpenid('OPENID-A'), LZT);
  assert.strictEqual(b.openidForQq(LZT), 'OPENID-A');
  assert.deepStrictEqual(b.learn('OPENID-A'), { bound: true, qq: LZT, reason: 'known' });
});

test('白名单只含 lzt：陌生 openid 不被绑定', () => {
  const p = tmpPath();
  const m = new IdentityMap({ path: p, lztQq: LZT, cyxQq: CYX });
  m.learn('OPENID-A');

  assert.deepStrictEqual(m.learn('OPENID-B'), { bound: false, qq: null, reason: 'not-whitelisted' });
  assert.strictEqual(m.qqForOpenid('OPENID-B'), null);
  assert.strictEqual(m.openidForQq(LZT), 'OPENID-A', '原绑定不受影响');
});

test('重新绑定：lzt 换号 / 重新添加机器人后 openid 会变', () => {
  const p = tmpPath();
  const m = new IdentityMap({ path: p, lztQq: LZT, cyxQq: CYX });
  m.learn('OPENID-OLD');

  const r = m.rebind('OPENID-NEW');
  assert.deepStrictEqual(r, { bound: true, qq: LZT, reason: 'rebind' });
  assert.strictEqual(m.qqForOpenid('OPENID-NEW'), LZT);
  assert.strictEqual(m.openidForQq(LZT), 'OPENID-NEW');
  assert.strictEqual(m.qqForOpenid('OPENID-OLD'), null, '旧 openid 解绑');
});

test('启动时可用配置里的 openid 预置（首次运行不必等入站）', () => {
  const p = tmpPath();
  const m = new IdentityMap({ path: p, lztQq: LZT, cyxQq: CYX, lztOpenid: 'OPENID-A' });
  assert.strictEqual(m.qqForOpenid('OPENID-A'), LZT);
  assert.strictEqual(m.openidForQq(LZT), 'OPENID-A');
});

test('落盘文件损坏时当作空表而不是崩溃', () => {
  const p = tmpPath();
  fs.writeFileSync(p, '{ not json');
  const m = new IdentityMap({ path: p, lztQq: LZT, cyxQq: CYX });
  assert.strictEqual(m.qqForOpenid('OPENID-A'), null);
  assert.deepStrictEqual(m.learn('OPENID-A'), { bound: true, qq: LZT, reason: 'first-bind' });
});
