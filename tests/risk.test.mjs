#!/usr/bin/env node
/**
 * 风控与撮合的单元测试。用 node:test，无第三方依赖。
 * 用法: node --test tests/
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RiskEngine, RiskBlocked, isWithinWorkWindow, dayKey } from '../src/risk.mjs';
import { ema, sma, atr, rsi } from '../src/indicators.mjs';

const risk = {
  startEquityUsdt: 30,
  riskPerTradePct: 0.01,
  maxDailyLossPct: 0.03,
  maxTotalDrawdownPct: 0.2,
  maxLeverage: 5,
  maxTradesPerDay: 6,
  maxConsecutiveLosses: 3,
};
const schedule = { workStart: '08:30', workEnd: '21:30', timezone: 'Asia/Shanghai' };
const at = (iso) => new Date(iso);

test('时间窗口：日内时段内允许，边界外拒绝', () => {
  assert.equal(isWithinWorkWindow(at('2026-12-02T09:00:00+08:00'), schedule), true);
  assert.equal(isWithinWorkWindow(at('2026-12-02T08:29:00+08:00'), schedule), false);
  assert.equal(isWithinWorkWindow(at('2026-12-02T21:30:00+08:00'), schedule), false);
  assert.equal(isWithinWorkWindow(at('2026-12-02T21:29:00+08:00'), schedule), true);
  assert.equal(isWithinWorkWindow(at('2026-12-02T02:00:00+08:00'), schedule), false);
});

test('时间窗口：夏令时期间以目标时区为准（纽约时区配置）', () => {
  const ny = { workStart: '09:30', workEnd: '16:00', timezone: 'America/New_York' };
  // 2026-07-01 是纽约夏令时(UTC-4)，北京 21:00 = 纽约 09:00，应在窗口外
  assert.equal(isWithinWorkWindow(at('2026-07-01T21:00:00+08:00'), ny), false);
  // 北京 22:00 = 纽约 10:00，应在窗口内
  assert.equal(isWithinWorkWindow(at('2026-07-01T22:00:00+08:00'), ny), true);
});

test('仓位计算：1% 风险对应正确的止损距离', () => {
  const e = new RiskEngine(risk, schedule);
  const s = e.positionSize({ equity: 1000, entryPrice: 100, stopPrice: 98 });
  // 风险金额 10 USDT，每单位亏 2，数量 5
  assert.equal(Math.round(s.qty), 5);
  assert.equal(Math.round(s.notional), 500);
});

test('仓位计算：杠杆上限生效', () => {
  const e = new RiskEngine(risk, schedule);
  const s = e.positionSize({ equity: 100, entryPrice: 100, stopPrice: 99.99 });
  // 无上限时数量极大，必须被 5x 截断
  assert.equal(s.capped, true);
  assert.ok(s.notional <= 100 * risk.maxLeverage + 1e-9);
});

test('仓位计算：止损等于入场价时拒绝', () => {
  const e = new RiskEngine(risk, schedule);
  assert.throws(() => e.positionSize({ equity: 100, entryPrice: 100, stopPrice: 100 }), RiskBlocked);
});

test('闸门：时段外拒绝', () => {
  const e = new RiskEngine(risk, schedule);
  assert.throws(
    () => e.assertCanTrade({ equity: 30, notional: 5, now: at('2026-12-02T23:00:00+08:00') }),
    (err) => err instanceof RiskBlocked && err.code === 'OUTSIDE_WINDOW',
  );
});

test('闸门：已有持仓拒绝叠单', () => {
  const e = new RiskEngine(risk, schedule);
  assert.throws(
    () => e.assertCanTrade({ equity: 30, notional: 5, now: at('2026-12-02T10:00:00+08:00'), hasOpenPosition: true }),
    (err) => err.code === 'POSITION_OPEN',
  );
});

test('闸门：杠杆超限拒绝', () => {
  const e = new RiskEngine(risk, schedule);
  assert.throws(
    () => e.assertCanTrade({ equity: 30, notional: 300, now: at('2026-12-02T10:00:00+08:00') }),
    (err) => err.code === 'LEVERAGE_LIMIT',
  );
});

test('闸门：当日亏损超限拒绝', () => {
  const e = new RiskEngine(risk, schedule);
  e.rollDay(100, at('2026-12-02T09:00:00+08:00'));
  e.state.dayStartEquity = 100;
  assert.throws(
    () => e.assertCanTrade({ equity: 96, notional: 5, now: at('2026-12-02T10:00:00+08:00') }),
    (err) => err.code === 'DAILY_LOSS_LIMIT',
  );
});

test('闸门：连续亏损后冷却', () => {
  const e = new RiskEngine(risk, schedule);
  e.state.consecutiveLosses = 3;
  assert.throws(
    () => e.assertCanTrade({ equity: 30, notional: 5, now: at('2026-12-02T10:00:00+08:00') }),
    (err) => err.code === 'LOSS_STREAK',
  );
  e.recordTradeClose({ pnl: 1, equity: 31, now: at('2026-12-02T10:00:00+08:00') });
  assert.equal(e.state.consecutiveLosses, 0, '盈利一笔应清零连亏计数');
});

test('闸门：总回撤触发永久停机', () => {
  const e = new RiskEngine(risk, schedule);
  e.updateEquity(100, at('2026-12-02T09:00:00+08:00'));
  const { drawdown } = e.updateEquity(79, at('2026-12-02T10:00:00+08:00'));
  assert.ok(drawdown >= 0.2 - 1e-9);
  assert.equal(e.state.halted, true);
  // 即使时间/杠杆都合法，也必须拒绝
  assert.throws(
    () => e.assertCanTrade({ equity: 79, notional: 5, now: at('2026-12-02T11:00:00+08:00') }),
    (err) => err.code === 'HALTED',
  );
});

test('闸门：每日开仓次数上限', () => {
  const e = new RiskEngine(risk, schedule);
  e.state.dayTrades = 6;
  assert.throws(
    () => e.assertCanTrade({ equity: 30, notional: 5, now: at('2026-12-02T10:00:00+08:00') }),
    (err) => err.code === 'DAY_TRADE_LIMIT',
  );
});

test('跨日：统计自动滚动，不会把昨天的亏损算到今天', () => {
  const e = new RiskEngine(risk, schedule);
  e.updateEquity(100, at('2026-12-02T10:00:00+08:00'));
  e.state.dayStartEquity = 100;
  e.state.dayTrades = 4;
  e.rollDay(90, at('2026-12-03T09:00:00+08:00'));
  assert.equal(e.state.dayStartEquity, 90);
  assert.equal(e.state.dayTrades, 0);
  assert.equal(dayKey(at('2026-12-03T09:00:00+08:00')), '2026-12-03');
});

test('指标：EMA 与 SMA 的端点正确', () => {
  const v = [1, 2, 3, 4, 5];
  assert.deepEqual(sma(v, 3), [null, null, 2, 3, 4]);
  const e = ema(v, 3);
  assert.equal(e[1], null);
  assert.equal(e[2], 2);
  assert.equal(e[4], 4);
});

test('指标：ATR 对已知序列给出正确值', () => {
  const candles = [
    { o: 10, h: 12, l: 9, c: 11 },
    { o: 11, h: 13, l: 10, c: 12 },
    { o: 12, h: 14, l: 11, c: 13 },
  ];
  const a = atr(candles, 2);
  // TR: [3, max(3, |13-11|=2, |10-11|=1)=3, max(3,|14-12|=2,|11-12|=1)=3]
  assert.equal(Math.round(a[1] * 100) / 100, 3);
  assert.equal(Math.round(a[2] * 100) / 100, 3);
});

test('指标：RSI 在单边上涨时为 100', () => {
  const v = Array.from({ length: 20 }, (_, i) => 100 + i);
  const r = rsi(v, 14);
  assert.equal(r.at(-1), 100);
});
