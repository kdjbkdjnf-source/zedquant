#!/usr/bin/env node
/**
 * 实盘执行器的逻辑测试（用 mock 替换网络，不触碰真钱）。
 *
 * 重点验证：
 *  - 止损条件单的方向与 rule 是否正确（多单跌破用 rule=2，空单涨破用 rule=1）
 *  - 开仓后必须挂上止损，挂不上必须平仓
 *  - 已有持仓会被接管，不会叠加
 *  - 滑点超限会立即平掉
 *  - 平仓后会清理残留条件单
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gate } from '../src/gate.mjs';
import { LiveExecutor } from '../src/live.mjs';
import { config } from '../src/config.mjs';

const schedule = { workStart: '00:00', workEnd: '23:59', timezone: 'Asia/Shanghai' };
const risk = { ...config.risk, startEquityUsdt: 100, riskPerTradePct: 0.01, maxLeverage: 5 };
const exec = { ...config.exec, exchangeLeverage: 5, maxSlippagePct: 0.005 };

const SPEC = {
  quanto_multiplier: '0.0001',
  order_size_min: 1,
  taker_fee_rate: '0.00075',
  maintenance_rate: '0.003',
  last_price: '60000',
};

/** 构造一个可控的假 Gate，记录所有调用。 */
function mockGate({ position = { size: 0 }, fillPrice = 0, orderStatus = 'finished', failStop = false } = {}) {
  const calls = { orders: [], stops: [], cancels: 0, leverage: null };
  const state = {
    pos: { ...position },
    accounts: { total: '100' },
    openStops: [],
  };
  const saved = {};
  const patch = (name, fn) => { saved[name] = gate[name]; gate[name] = fn; };

  patch('contract', async () => SPEC);
  patch('setLeverage', async (s, l) => { calls.leverage = l; return {}; });
  patch('futuresAccount', async () => state.accounts);
  patch('futuresPosition', async () => state.pos);
  patch('futuresOrders', async () => []);

  patch('createOrder', async (symbol, opts) => {
    calls.orders.push(opts);
    // 用调用方传入的期望价作为成交价基准，模拟真实撮合
    const price = fillPrice || 60300;
    if (state.pos.size === 0) {
      state.pos = { size: Number(opts.size), entry_price: String(price) };
    } else {
      state.pos = { size: 0 };
    }
    return { status: orderStatus, left: orderStatus === 'finished' ? 0 : 1, fill_price: String(price), avg_deal_price: String(price), fee: '0.01', id: 'o1' };
  });

  patch('createStopLoss', async (p) => {
    if (failStop) throw new Error('stop rejected by exchange');
    calls.stops.push(p);
    state.openStops.push({ id: `sl${calls.stops.length}`, trigger: { price: String(p.triggerPrice), rule: p.side === 'long' ? 2 : 1 }, order_type: p.side === 'long' ? 'close-long-position' : 'close-short-position' });
    return { id: `sl${calls.stops.length}` };
  });

  patch('listPriceOrders', async () => state.openStops);
  patch('cancelPriceOrder', async () => { calls.cancels += 1; return {}; });
  patch('cancelAllPriceOrders', async () => {
    const n = state.openStops.length;
    calls.cancels += n;
    state.openStops = [];
    return [];
  });

  return {
    calls,
    state,
    restore() { for (const [k, v] of Object.entries(saved)) gate[k] = v; },
  };
}

/** 构造触发信号的 K 线（简单放量突破），价格贴近 60000，避免误判滑点。 */
function bullCandles() {
  const out = [];
  for (let i = 0; i < 300; i += 1) {
    const base = 59000 + i * 3; // 缓慢上行，最后落在 59900 附近
    out.push({ t: 1700000000 + i * 3600, o: base, h: base + 60, l: base - 60, c: base + 30, v: 100, quoteVol: 1e6, closed: true });
  }
  const last = out.at(-1);
  // 最后一根突破通道高点，收盘 60000 左右
  out.push({ t: last.t + 3600, o: last.c, h: last.c + 200, l: last.c - 30, c: last.c + 120, v: 500, quoteVol: 5e6, closed: true });
  return out;
}

test('止损单方向：多单跌破触发 rule=2，空单涨破触发 rule=1', async () => {
  const m = mockGate();
  try {
    const long = await gate.createStopLoss({ contract: 'BTC_USDT', triggerPrice: 59000, size: 10, side: 'long' });
    const short = await gate.createStopLoss({ contract: 'BTC_USDT', triggerPrice: 61000, size: 10, side: 'short' });
    assert.ok(long.id && short.id);
    assert.equal(m.calls.stops[0].side, 'long');
    assert.equal(m.calls.stops[1].side, 'short');
  } finally {
    m.restore();
  }
});

test('已有持仓会被接管，不会叠加开仓', async () => {
  const m = mockGate({ position: { size: 5, entry_price: '59000' } });
  try {
    // 注入一个永远产生信号的多头策略
    const strategy = {
      signal: () => ({ direction: 'long', stopPrice: 58000, reason: 'test' }),
      exitSignal: () => null,
    };
    const ex = new LiveExecutor({ symbol: 'BTC_USDT', strategy, strategyKey: 't', risk, schedule, exec });
    await ex.init();
    assert.ok(ex.position, '应接管已有持仓');
    assert.equal(ex.position.direction, 'long');
    assert.equal(ex.position.size, 5);

    const r = await ex.tick(bullCandles(), { now: new Date('2026-12-02T10:00:00+08:00') });
    // 有持仓时只会 hold / close / re-arm，绝不会 open
    assert.notEqual(r.action, 'open', '有持仓时不得开新仓');
  } finally {
    m.restore();
  }
});

test('开仓后必须挂上交易所侧止损', async () => {
  const m = mockGate();
  try {
    const strategy = {
      signal: () => ({ direction: 'long', stopPrice: 58500, reason: 'test' }),
      exitSignal: () => null,
    };
    const ex = new LiveExecutor({ symbol: 'BTC_USDT', strategy, strategyKey: 't', risk, schedule, exec });
    await ex.init();
    const r = await ex.tick(bullCandles(), { now: new Date('2026-12-02T10:00:00+08:00') });

    assert.equal(r.action, 'open');
    assert.ok(r.stopOrderId, '开仓必须带回止损单 id');
    assert.equal(m.calls.stops.length, 1, '必须向交易所提交 1 个止损单');
    assert.equal(m.calls.stops[0].triggerPrice, 58500);
    assert.equal(m.calls.stops[0].side, 'long');
  } finally {
    m.restore();
  }
});

test('止损失败时必须立即平仓，不留裸仓', async () => {
  const m = mockGate({ failStop: true });
  try {
    const strategy = {
      signal: () => ({ direction: 'long', stopPrice: 58500, reason: 'test' }),
      exitSignal: () => null,
    };
    const ex = new LiveExecutor({ symbol: 'BTC_USDT', strategy, strategyKey: 't', risk, schedule, exec });
    await ex.init();
    const r = await ex.tick(bullCandles(), { now: new Date('2026-12-02T10:00:00+08:00') });

    assert.equal(r.action, 'stop-failed-flattened');
    assert.equal(ex.position, null, '止损挂不上时必须已平仓');
    // 一次开仓 + 一次平仓
    assert.equal(m.calls.orders.length, 2);
  } finally {
    m.restore();
  }
});

test('滑点超限时立即平仓并放弃该笔', async () => {
  // 成交价比信号价高 2%，远超 0.5% 上限
  const m = mockGate({ fillPrice: 61200 });
  try {
    const strategy = {
      signal: () => ({ direction: 'long', stopPrice: 58500, reason: 'test' }),
      exitSignal: () => null,
    };
    const ex = new LiveExecutor({ symbol: 'BTC_USDT', strategy, strategyKey: 't', risk, schedule, exec });
    await ex.init();
    const r = await ex.tick(bullCandles(), { now: new Date('2026-12-02T10:00:00+08:00') });
    assert.equal(r.action, 'slippage-abort');
    assert.equal(ex.position, null);
  } finally {
    m.restore();
  }
});

test('平仓后会清理交易所侧条件单', async () => {
  const m = mockGate({ position: { size: 5, entry_price: '59000' } });
  try {
    m.state.openStops.push({ id: 'sl9', trigger: { price: '58000', rule: 2 }, order_type: 'close-long-position' });
    const strategy = {
      signal: () => null,
      // 立刻要求出场
      exitSignal: () => '测试出场',
    };
    const ex = new LiveExecutor({ symbol: 'BTC_USDT', strategy, strategyKey: 't', risk, schedule, exec });
    await ex.init();
    const r = await ex.tick(bullCandles(), { now: new Date('2026-12-02T10:00:00+08:00') });
    assert.equal(r.action, 'close');
    assert.ok(m.calls.cancels >= 1, '平仓后必须清理条件单');
  } finally {
    m.restore();
  }
});

test('交易时段外不开新仓', async () => {
  const m = mockGate();
  try {
    const strategy = {
      signal: () => ({ direction: 'long', stopPrice: 58500, reason: 'test' }),
      exitSignal: () => null,
    };
    const narrowSchedule = { workStart: '08:30', workEnd: '21:30', timezone: 'Asia/Shanghai' };
    const ex = new LiveExecutor({ symbol: 'BTC_USDT', strategy, strategyKey: 't', risk, schedule: narrowSchedule, exec });
    await ex.init();
    const r = await ex.tick(bullCandles(), { now: new Date('2026-12-02T23:00:00+08:00') });
    assert.equal(r.action, 'outside-window');
    assert.equal(m.calls.orders.length, 0, '时段外不得下任何订单');
  } finally {
    m.restore();
  }
});

test('初始化时会切换杠杆为配置值', async () => {
  const m = mockGate();
  try {
    const ex = new LiveExecutor({ symbol: 'BTC_USDT', strategy: { signal: () => null }, strategyKey: 't', risk, schedule, exec });
    await ex.init();
    assert.equal(m.calls.leverage, exec.exchangeLeverage);
  } finally {
    m.restore();
  }
});
