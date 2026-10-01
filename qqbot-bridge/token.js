'use strict';

// App access token：取一次、缓存、提前 60s 刷新、4004 时作废重取。
// 与其它两类错误（长连接断开、限频）恢复策略不同，所以单独成模块。

const REFRESH_EARLY_MS = 60 * 1000;
const DEFAULT_EXPIRES_S = 7200;

class TokenManager {
  constructor({ tokenUrl, appId, clientSecret, timeoutMs = 30000, fetchImpl, now } = {}) {
    this.tokenUrl = tokenUrl;
    this.appId = appId;
    this.clientSecret = clientSecret;
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl || globalThis.fetch;
    this.now = now || (() => Date.now());
    this.token = null;
    this.expiresAt = 0;
    this.inflight = null;
  }

  invalidate() {
    this.token = null;
    this.expiresAt = 0;
  }

  async get() {
    if (this.token && this.now() < this.expiresAt - REFRESH_EARLY_MS) return this.token;
    if (this.inflight) return this.inflight;
    this.inflight = this._fetch().finally(() => { this.inflight = null; });
    return this.inflight;
  }

  async _fetch() {
    const res = await this.fetchImpl(this.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ appId: this.appId, clientSecret: this.clientSecret }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`[token] HTTP ${res.status} ${this.tokenUrl}`);
    }
    const data = await res.json();
    if (!data || !data.access_token) {
      throw new Error(`[token] 响应缺 access_token: ${JSON.stringify(data)}`);
    }
    const ttl = Number(data.expires_in) > 0 ? Number(data.expires_in) : DEFAULT_EXPIRES_S;
    this.token = data.access_token;
    this.expiresAt = this.now() + ttl * 1000;
    return this.token;
  }
}

module.exports = { TokenManager, REFRESH_EARLY_MS };
