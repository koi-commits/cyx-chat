'use strict';

// cyx-chat 共享身份配置加载器（M4.2，P3#19）
// 唯一真相源：config/identity.json。QQ 号（lzt/cyx）与 ko'i 家目录路径全部收敛到这里，
// 消除 JS 单引号里 ko'i 需转义 `ko\'i` 的陷阱 + 各文件硬编码漂移。
// 结构缺失 → 启动即 throw，宁早炸不静默用错值。

const fs = require('fs');
const path = require('path');

const jsonPath = path.join(__dirname, 'identity.json');
let identity;
try {
  identity = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
} catch (e) {
  throw new Error(`[identity] 无法读取/解析 ${jsonPath}: ${e.message}`);
}

const REQUIRED_QQ = ['lzt', 'cyx'];
const REQUIRED_PATHS = ['home', 'memoryDir', 'ccSessions', 'ccConfig', 'ccConfigLock', 'claudeSettings'];
const REQUIRED_PORTS = ['llbot', 'filter', 'inject', 'mirror'];

for (const k of REQUIRED_QQ) {
  if (!identity.qq || !identity.qq[k]) {
    throw new Error(`[identity] identity.json 缺 qq.${k}`);
  }
}
for (const k of REQUIRED_PATHS) {
  if (!identity.paths || !identity.paths[k]) {
    throw new Error(`[identity] identity.json 缺 paths.${k}`);
  }
}
for (const k of REQUIRED_PORTS) {
  if (!identity.ports || !Number.isInteger(identity.ports[k])) {
    throw new Error(`[identity] identity.json 缺 ports.${k}`);
  }
}

module.exports = identity;
