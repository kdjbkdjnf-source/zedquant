/**
 * Gate.io API v4 客户端（零依赖）。
 *
 * 签名规则（官方文档）：
 *   signString = METHOD \n /api/v4<path> \n <queryString> \n <SHA512(body).hex> \n <timestamp>
 *   SIGN       = HMAC-SHA512(secret, signString).hex
 * 请求头：KEY / SIGN / Timestamp
 *
 * 只使用 GET（读取）与 POST（下单/撤单），绝不调用提现类接口。
 */
import { createHash, createHmac } from 'node:crypto';
import { config } from './config.mjs';

export class GateError extends Error {
  constructor(message, { label, status, path, body } = {}) {
    super(message);
    this.name = 'GateError';
    this.label = label;
    this.status = status;
    this.path = path;
    this.body = body;
  }
}

function sha512hex(input) {
  return createHash('sha512').update(input, 'utf8').digest('hex');
}

function hmac512hex(secret, input) {
  return createHmac('sha512', secret).update(input, 'utf8').digest('hex');
}

function encodeQuery(params = {}) {
  const parts = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  }
  return parts.join('&');
}

export class GateClient {
  constructor({ key = config.gate.key, secret = config.gate.secret, host = config.gate.host, prefix = config.gate.prefix, timeoutMs = 15000 } = {}) {
    this.key = key;
    this.secret = secret;
    this.host = host;
    this.prefix = prefix;
    this.timeoutMs = timeoutMs;
    // 简单节流：Gate 私有接口对频率敏感，串行化所有私有请求。
    this._privateChain = Promise.resolve();
    this._lastPrivateAt = 0;
    this._minPrivateGapMs = 120;
  }

  get hasAuth() {
    return Boolean(this.key && this.secret);
  }

  async _raw(method, path, { params, body, auth }) {
    const query = encodeQuery(params);
    const bodyStr = body === undefined ? '' : JSON.stringify(body);
    const headers = { Accept: 'application/json', 'Content-Type': 'application/json' };

    if (auth) {
      if (!this.hasAuth) {
        throw new GateError('缺少 API 凭证：请先在 .env 中填写 GATE_KEY / GATE_SECRET', { path });
      }
      const timestamp = Math.floor(Date.now() / 1000).toString();
      const signString = [method, `${this.prefix}${path}`, query, sha512hex(bodyStr), timestamp].join('\n');
      headers.KEY = this.key;
      headers.SIGN = hmac512hex(this.secret, signString);
      headers.Timestamp = timestamp;
    }

    const url = `${this.host}${this.prefix}${path}${query ? `?${query}` : ''}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    let res;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: method === 'GET' || method === 'DELETE' ? undefined : bodyStr,
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      throw new GateError(`网络请求失败: ${url} -> ${err.message}`, { path });
    }
    clearTimeout(timer);

    const text = await res.text();
    let json;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }

    if (!res.ok) {
      const label = json && typeof json === 'object' ? json.label : undefined;
      const message = json && typeof json === 'object' ? json.message : text;
      throw new GateError(`Gate API ${res.status} ${label ?? ''}: ${message}`, {
        label,
        status: res.status,
        path,
        body: json,
      });
    }
    return json;
  }

  /** 串行化的已签名请求，避免频率超限。 */
  async _private(method, path, opts) {
    const run = async () => {
      const gap = Date.now() - this._lastPrivateAt;
      if (gap < this._minPrivateGapMs) {
        await new Promise((r) => setTimeout(r, this._minPrivateGapMs - gap));
      }
      try {
        return await this._raw(method, path, { ...opts, auth: true });
      } finally {
        this._lastPrivateAt = Date.now();
      }
    };
    const task = this._privateChain.then(run, run);
    this._privateChain = task.catch(() => {});
    return task;
  }

  // ---------- 公开接口 ----------

  async serverTime() {
    return this._raw('GET', '/spot/time', {});
  }

  async contract(symbol) {
    return this._raw('GET', `/futures/${config.gate.settle}/contracts/${symbol}`, {});
  }

  async spotPair(pair) {
    return this._raw('GET', `/spot/currency_pairs/${pair}`, {});
  }

  async spotTicker(pair) {
    const arr = await this._raw('GET', '/spot/tickers', { params: { currency_pair: pair } });
    return Array.isArray(arr) ? arr[0] : arr;
  }

  async orderBook(pair, { limit = 5, interval } = {}) {
    return this._raw('GET', '/spot/order_book', { params: { currency_pair: pair, limit, interval } });
  }

  /**
   * 现货 K 线。Gate 返回数组：[t, quoteVolume, close, high, low, open, baseVolume, windowClosed]
   * 统一转换为 { t, o, h, l, c, v }，t 为秒级时间戳。
   */
  async spotCandles(pair, { interval = '1h', limit = 500, from, to } = {}) {
    const raw = await this._raw('GET', '/spot/candlesticks', {
      params: { currency_pair: pair, interval, limit, from, to },
    });
    return raw.map((row) => {
      const [t, quoteVol, c, h, l, o, baseVol, closed] = row;
      return {
        t: Number(t),
        o: Number(o),
        h: Number(h),
        l: Number(l),
        c: Number(c),
        v: Number(baseVol),
        quoteVol: Number(quoteVol),
        closed: closed !== 'false',
      };
    });
  }

  async futuresCandles(symbol, { interval = '1h', limit = 500, from, to } = {}) {
    const raw = await this._raw('GET', `/futures/${config.gate.settle}/candlesticks`, {
      params: { contract: symbol, interval, limit, from, to },
    });
    return raw.map((k) => ({
      t: Number(k.t),
      o: Number(k.o),
      h: Number(k.h),
      l: Number(k.l),
      c: Number(k.c),
      v: Number(k.v),
      quoteVol: Number(k.sum),
      closed: true,
    }));
  }

  // ---------- 私有接口 ----------

  async futuresAccount() {
    return this._private('GET', `/futures/${config.gate.settle}/accounts`, {});
  }

  async futuresPosition(symbol) {
    return this._private('GET', `/futures/${config.gate.settle}/positions/${symbol}`, {});
  }

  async futuresOrders(symbol, { status = 'open' } = {}) {
    return this._private('GET', `/futures/${config.gate.settle}/orders`, {
      params: { contract: symbol, status },
    });
  }

  /**
   * 下单。size 为合约张数（正数开多 / 负数开空），price 为 0 表示市价单。
   * 这里永远以 reduceOnly/平仓参数由调用方显式给出，避免默认行为反转仓位。
   */
  async createOrder(symbol, { size, price = 0, tif = 'ioc', reduceOnly = false, text, close = false }) {
    const body = {
      contract: symbol,
      size: String(size),
      price: String(price),
      tif,
      reduce_only: Boolean(reduceOnly),
      text: text || `t-${Date.now().toString(36)}`,
    };
    if (close) body.close = true;
    return this._private('POST', `/futures/${config.gate.settle}/orders`, { body });
  }

  async cancelOrder(orderId) {
    return this._private('DELETE', `/futures/${config.gate.settle}/orders/${orderId}`, {});
  }

  // ---------- 杠杆 / 持仓模式 ----------

  /**
   * 设置杠杆。注意 Gate 的语义：
   *   leverage 非 0 且不传 cross_leverage_limit → 逐仓
   *   leverage = 0 + cross_leverage_limit        → 全仓
   * 我们统一用逐仓，避免一个仓位拖垮整个账户。
   */
  async setLeverage(symbol, leverage) {
    return this._private('POST', `/futures/${config.gate.settle}/positions/${symbol}/leverage`, {
      params: { leverage: String(leverage) },
    });
  }

  async getPositionMode() {
    return this._private('GET', `/futures/${config.gate.settle}/position_mode`, {});
  }

  /** position_mode: single(单向) / dual(双向) / dual_plus(分仓双向) */
  async setPositionMode(mode) {
    return this._private('POST', `/futures/${config.gate.settle}/set_position_mode`, {
      body: { position_mode: mode },
    });
  }

  // ---------- 交易所侧止损 ----------

  /**
   * 创建价格触发的止损单（放在交易所，程序挂了也会执行）。
   * @param {object} p
   * @param {string} p.contract 合约
   * @param {number} p.triggerPrice 触发价
   * @param {number} p.size 平仓数量（正数，带方向由 order_type 决定）
   * @param {'long'|'short'} p.side 当前持仓方向
   */
  async createStopLoss({ contract, triggerPrice, size, side, expiration = 0 }) {
    const isLong = side === 'long';
    const body = {
      initial: {
        contract,
        // 触发后以市价平仓：price 置 0 表示市价
        price: '0',
        size: String(size),
        close: false,
        reduce_only: true,
        tif: 'ioc',
        text: `sl-${Date.now().toString(36)}`,
      },
      trigger: {
        strategy_type: 0, // 价格触发
        price_type: 0, // 最新成交价
        price: String(triggerPrice),
        // 多单跌破止损 → 价格 <= trigger 触发(rule 2)
        // 空单涨破止损 → 价格 >= trigger 触发(rule 1)
        rule: isLong ? 2 : 1,
        expiration,
      },
      order_type: isLong ? 'close-long-position' : 'close-short-position',
    };
    return this._private('POST', `/futures/${config.gate.settle}/price_orders`, { body });
  }

  async listPriceOrders({ contract, status = 'open' } = {}) {
    return this._private('GET', `/futures/${config.gate.settle}/price_orders`, {
      params: { status, contract },
    });
  }

  async cancelPriceOrder(orderId) {
    return this._private('DELETE', `/futures/${config.gate.settle}/price_orders/${orderId}`, {});
  }

  /** 撤销该合约下所有未触发的条件单（平仓后清理，避免误触发）。 */
  async cancelAllPriceOrders(contract) {
    const open = await this.listPriceOrders({ contract, status: 'open' });
    const results = [];
    for (const o of open) {
      try {
        await this.cancelPriceOrder(o.id);
        results.push({ id: o.id, cancelled: true });
      } catch (e) {
        results.push({ id: o.id, cancelled: false, error: e.message });
      }
    }
    return results;
  }

  async futuresCandlesNoAuth(symbol, opts) {
    return this.futuresCandles(symbol, opts);
  }
}

export const gate = new GateClient();
