'use strict';
// 统一 secrets 加载器 —— 环境变量优先，回退到本地 secrets 文件（gitignored，绝不上库）。
// 约定：每个 secret 在 ENV_MAP 登记对应环境变量名；get(name) 先查 env，再查 secrets.json。
const fs = require('fs');
const path = require('path');

const SECRETS_PATH = path.join(__dirname, 'secrets.json');

// key 名 → 环境变量名。新增 secret 时在此登记，env 即可覆盖本地文件值。
const ENV_MAP = {
  dashscopeApiKey: 'CYX_DASHSCOPE_API_KEY',
};

let _cache = null;
function loadFile() {
  if (_cache !== null) return _cache;
  try {
    _cache = JSON.parse(fs.readFileSync(SECRETS_PATH, 'utf8'));
  } catch (e) {
    _cache = {};
  }
  return _cache;
}

// 读取单个 secret：env 优先，其次 secrets.json。缺失返回 ''（调用方决定是否降级）。
function get(name) {
  const envName = ENV_MAP[name];
  if (envName && process.env[envName]) return process.env[envName];
  const f = loadFile();
  return f[name] || '';
}

module.exports = { get, SECRETS_PATH };
