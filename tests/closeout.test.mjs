#!/usr/bin/env node
/**
 * 日内收盘清仓逻辑测试。
 *
 * 背景：用户 21:30 之后会断电，所以必须在收盘前强制平仓，
 * 不能留隔夜仓位无人看管。这里验证清仓窗口的判断和触发。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isCloseoutWindow, minutesToClose, isWithinWorkWindow } from '../src/risk.mjs';
import { gate } from '../src/gate.mjs';
import { LiveExecutor } from '../src/live.mjs';
import { config } from '../src/config.mjs';

const schedule = { workStart: '08:30', workEnd: '21:30', timezone: 'Asia/Shanghai' };
const at = (iso) => new Date(iso);

test('收盘清仓窗口：21:20 之后才算', () => {
  // minutesBefore = 10 → 21:20 ~ 21:30
  assert.equal(isCloseoutWindow(at('2026-12-02T21:19:00+08:00'), schedule, 10), false);
  assert.equal(isCloseoutWindow(at('2026-12-02T21:20:00+08:00'), schedule, 10), true);
  assert.equal(isCloseoutWindow(at('2026-12-02T21:29:00+08:00'), schedule, 10), true);
  // 收盘后不再属于"清仓窗口"（已过时段）
  assert.equal(isCloseoutWindow(at('2026-12-02T21:31:00+08:00'), schedule, 10), false);
  // 上午不应触发
  assert.equal(isCloseoutWindow(at('2026-12-02T10:00:00+08:00'), schedule, 10), false);
});

test('收盘清仓窗口：minutesBefore=0 表示不启用', () => {
  assert.equal(isCloseoutWindow(at('2026-12-02T21:25:00+08:00'), schedule, 0), false);
});

test('距离收盘的分钟数', () => {
  assert.equal(minutesToClose(at('2026-12-02T21:20:00+08:00'), schedule), 10);
  assert.equal(minutesToClose(at('2026-12-02T20:30:00+08:00'), schedule), 60);
  assert.equal(minutesToClose(at('2026-12-02T22:00:00+08:00'), schedule), -30);
});

test('21:25 且有持仓时，实盘执行器必须强制平仓', async () => {
  const calls = { orders: [], cancels: 0 };
  const saved = {};
  const patch = (n, f) => { saved[n] = gate[n]; gate[n] = f; };
  let posState = { size: 2, entry_price: '60000' };

  patch('contract', async () => ({ quanto_multiplier: '0.0001', order_size_min: 1, taker_fee_rate: '0.00075', last_price: '60000' }));
  patch('setLeverage', async () => ({}));
  patch('futuresAccount', async () => ({ total: '100' }));
  patch('futuresPosition', async () => posState);
  patch('futuresOrders', async () => []);
  patch('listPriceOrders', async () => [{ id: 'sl1', trigger: { price: '59000', rule: 2 }, order_type: 'close-long-position' }]);
  patch('cancelAllPriceOrders', async () => { calls.cancels += 1; return []; });
  patch('createOrder', async (s, o) => {
    calls.orders.push(o);
    posState = { size: 0 };
    return { status: 'finished', left: 0, fill_price: '60010', fee: '0.01' };
  });

  try {
    const ex = new LiveExecutor({
      symbol: 'BTC_USDT',
      strategy: { signal: () => null, exitSignal: () => null },
      strategyKey: 't',
      risk: { ...config.risk, startEquityUsdt: 100 },
      schedule,
      exec: { ...config.exec, closeBeforeEndMin: 10 },
    });
    await ex.init();
    assert.ok(ex.position, '初始应接管持仓');

    const candles = [{ t: 1, o: 1, h: 1, l: 1, c: 60010, v: 1, closed: true }];
    const r = await ex.tick(candles, { now: at('2026-12-02T21:25:00+08:00') });

    assert.equal(r.action, 'close');
    assert.equal(r.closeout, true, '必须标记为收盘清仓');
    assert.equal(calls.orders.length, 1, '必须发出平仓单');
    assert.equal(calls.orders[0].reduceOnly, true, '平仓必须是 reduceOnly');
    assert.equal(ex.position, null);
  } finally {
    for (const [k, v] of Object.entries(saved)) gate[k] = v;
  }
});

test('收盘前 10 分钟内不得开新仓', async () => {
  const saved = {};
  const patch = (n, f) => { saved[n] = gate[n]; gate[n] = f; };
  const calls = { orders: [] };
  patch('contract', async () => ({ quanto_multiplier: '0.0001', order_size_min: 1, taker_fee_rate: '0.00075', last_price: '60000' }));
  patch('setLeverage', async () => ({}));
  patch('futuresAccount', async () => ({ total: '100' }));
  patch('futuresPosition', async () => ({ size: 0 }));
  patch('futuresOrders', async () => []);
  patch('listPriceOrders', async () => []);
  patch('createOrder', async (s, o) => { calls.orders.push(o); return { status: 'finished', left: 0, fill_price: '60000' }; });

  try {
    const ex = new LiveExecutor({
      symbol: 'BTC_USDT',
      // 永远有信号
      strategy: { signal: () => ({ direction: 'long', stopPrice: 59000, reason: 't' }), exitSignal: () => null },
      strategyKey: 't',
      risk: { ...config.risk, startEquityUsdt: 100 },
      schedule,
      exec: { ...config.exec, closeBeforeEndMin: 10 },
    });
    await ex.init();

    const candles = [];
    for (let i = 0; i < 120; i += 1) candles.push({ t: i, o: 60000, h: 60100, l: 59900, c: 60050, v: 1, closed: true });

    const r = await ex.tick(candles, { now: at('2026-12-02T21:25:00+08:00') });
    assert.equal(r.action, 'too-close-to-close');
    assert.equal(calls.orders.length, 0, '收盘前不得下单');
  } finally {
    for (const [k, v] of Object.entries(saved)) gate[k] = v;
  }
});

test('时段内正常时刻不会误触发清仓', () => {
  assert.equal(isWithinWorkWindow(at('2026-12-02T15:00:00+08:00'), schedule), true);
  assert.equal(isCloseoutWindow(at('2026-12-02T15:00:00+08:00'), schedule, 10), false);
});
