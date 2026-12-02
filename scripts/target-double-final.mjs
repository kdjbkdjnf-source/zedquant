#!/usr/bin/env node
/**
 * 最终目标：一周后权益 >= 2 倍本金（60 USDT），中途允许任意回撤。
 *
 * 与前几版的区别：
 *   - 不要求"某时刻达到 +100%"，只要求"第 7 天结束时 >= 2x"
 *   - 允许中途回撤（甚至可以亏到 50% 再涨回来）
 *   - 允许自由交易多笔，不限次数
 *
 * 这放宽了两个约束，理论上更容易达成。
 *
 * 关键：要做的是让"第 7 天收盘时的权益"最大化，
 *       而不是让"路径中途的峰值"最大化。
 *       这两者的策略完全不同——前者需要正期望的累积，
 *       后者只需要一次暴涨。
 */
import { fetchHistory } from '../src/backtest.mjs';
import { gate } from '../src/gate.mjs';
import { ema, rsi, atr, closes as toCloses } from '../src/indicators.mjs';

const WEEK = 168;

function buildCtx(candles) {
  const c = toCloses(candles);
  return { candles, c, e20: ema(c, 20), e50: ema(c, 50), e200: ema(c, 200), r14: rsi(c, 14), a14: atr(candles, 14) };
}

function firstScreen(ctx, i) {
  const { c, e20, e50, e200, r14 } = ctx;
  if (e20[i] === null || e50[i] === null) return null;
  let score = 0;
  score += e20[i] > e50[i] ? 1 : -1;
  if (e200[i] !== null) score += c[i] > e200[i] ? 1 : -1;
  if (i >= 5) score += c[i] > c[i - 5] ? 1 : -1;
  const r = r14[i];
  if (r !== null) { if (r < 30) score += 1; else if (r > 70) score -= 1; }
  return score === 0 ? null : score > 0 ? 'long' : 'short';
}

function confirmEntry(ctx, i, dir) {
  const { c, e50, a14 } = ctx;
  if (!a14[i] || e50[i] === null) return false;
  if (dir === 'long' && c[i] < e50[i]) return false;
  if (dir === 'short' && c[i] > e50[i]) return false;
  return true;
}

function oneTrade(ctx, i, dir, { riskPct, stopMovePct, takeMovePct, maxHoldHours, fee }) {
  const { candles } = ctx;
  const entry = candles[i].c;
  const stop = dir === 'long' ? entry * (1 - stopMovePct / 100) : entry * (1 + stopMovePct / 100);
  const take = dir === 'long' ? entry * (1 + takeMovePct / 100) : entry * (1 - takeMovePct / 100);
  const posMultiple = riskPct / stopMovePct;
  const feeCostPct = fee * 2 * posMultiple * 100;

  for (let j = i + 1; j <= i + maxHoldHours && j < candles.length; j += 1) {
    const b = candles[j];
    if (dir === 'long' ? b.l <= stop : b.h >= stop) return { equityPct: -riskPct - feeCostPct, exitAt: j };
    if (dir === 'long' ? b.h >= take : b.l <= take) return { equityPct: riskPct * (takeMovePct / stopMovePct) - feeCostPct, exitAt: j };
  }
  const last = candles[Math.min(i + maxHoldHours, candles.length - 1)].c;
  const move = dir === 'long' ? last / entry - 1 : 1 - last / entry;
  return { equityPct: (move * 100 / stopMovePct) * riskPct - feeCostPct, exitAt: Math.min(i + maxHoldHours, candles.length - 1) };
}

function runWeek(ctx, startIdx, params) {
  let equity = 1;
  let i = startIdx;
  const end = startIdx + WEEK;
  let trades = 0;
  let minEq = 1;

  while (i < end && i < ctx.candles.length - 2) {
    if (equity <= 0.01) break;
    const dir = firstScreen(ctx, i);
    if (!dir || !confirmEntry(ctx, i, dir)) { i += 1; continue; }
    const r = oneTrade(ctx, i, dir, params);
    equity *= (1 + r.equityPct / 100);
    if (equity < minEq) minEq = equity;
    trades += 1;
    i = r.exitAt;
  }
  return { finalEquity: equity, trades, hit: equity >= 2.0, maxDD: 1 - minEq };
}

async function main() {
  console.log('='.repeat(86));
  console.log('目标：第 7 天收盘 >= 2 倍本金（中途允许回撤）');
  console.log('='.repeat(86));

  const candles = await fetchHistory({ symbol: 'BTC_USDT', interval: '1h', bars: 8000 });
  const spec = await gate.contract('BTC_USDT');
  const fee = Math.abs(Number(spec.taker_fee_rate));
  const ctx = buildCtx(candles);

  const start = 240;
  const weeks = [];
  for (let i = start; i + WEEK < candles.length; i += WEEK) weeks.push(i);

  console.log(`${weeks.length} 个周窗口 | 单笔持仓上限 72h（允许跨日）`);
  console.log('');

  console.log('-'.repeat(86));
  console.log('扫描：单笔风险 × 止损距离 × 盈亏比');
  console.log('-'.repeat(86));
  console.log(`${'风险'.padEnd(6)}|${'止损'.padStart(7)}|${'止盈'.padStart(7)}|${'胜率'.padStart(8)}|${'笔数'.padStart(6)}|${'达成2x'.padStart(9)}|${'均终值'.padStart(9)}|${'中位'.padStart(8)}|${'爆仓'.padStart(7)}`);
  console.log('-'.repeat(76));

  const rows = [];
  for (const riskPct of [2, 3, 5, 8, 12, 20]) {
    for (const stopMovePct of [2, 3, 5, 8]) {
      for (const rr of [1, 1.5, 2]) {
        const takeMovePct = stopMovePct * rr;
        const eqs = [];
        let hit = 0; let blown = 0; let tt = 0; let sumDD = 0;
        for (const ws of weeks) {
          const r = runWeek(ctx, ws, { riskPct, stopMovePct, takeMovePct, maxHoldHours: 72, fee });
          eqs.push(r.finalEquity);
          if (r.hit) hit += 1;
          if (r.finalEquity <= 0.05) blown += 1;
          tt += r.trades;
          sumDD += r.maxDD;
        }
        eqs.sort((a, b) => a - b);
        const row = {
          riskPct, stopMovePct, takeMovePct, rr,
          hitRate: hit / weeks.length,
          avgT: tt / weeks.length,
          avgEq: eqs.reduce((a, b) => a + b, 0) / eqs.length,
          medEq: eqs[Math.floor(eqs.length / 2)],
          blownRate: blown / weeks.length,
          avgDD: sumDD / weeks.length,
        };
        rows.push(row);
      }
    }
  }

  // 按达成率排序，展示前 15
  rows.sort((a, b) => b.hitRate - a.hitRate);
  for (const r of rows.slice(0, 15)) {
    console.log(
      `${`${r.riskPct}%`.padEnd(6)}|${`${r.stopMovePct}%`.padStart(7)}|${`${r.takeMovePct}%`.padStart(7)}|`
      + `${`${(r.rr).toFixed(1)}R`.padStart(8)}|${r.avgT.toFixed(0).padStart(6)}|`
      + `${`${(r.hitRate * 100).toFixed(1)}%`.padStart(9)}|${r.avgEq.toFixed(2).padStart(9)}|`
      + `${r.medEq.toFixed(2).padStart(8)}|${`${(r.blownRate * 100).toFixed(0)}%`.padStart(7)}`,
    );
  }

  console.log('');
  console.log('-'.repeat(86));
  console.log('按平均终值排序（真正决定长期结果）');
  console.log('-'.repeat(86));
  const byEq = [...rows].sort((a, b) => b.avgEq - a.avgEq);
  for (const r of byEq.slice(0, 10)) {
    console.log(
      `  风险${String(r.riskPct).padStart(2)}% / 止损${String(r.stopMovePct).padStart(2)}% / 止盈${String(r.takeMovePct).padStart(2)}% `
      + `→ 达成 ${(r.hitRate * 100).toFixed(1).padStart(5)}%，均终值 ${r.avgEq.toFixed(2)}x，回撤 ${(r.avgDD * 100).toFixed(0)}%`,
    );
  }

  console.log('');
  console.log('='.repeat(86));
  console.log('结论');
  console.log('='.repeat(86));
  const bestHit = rows[0];
  const bestEq = byEq[0];
  console.log(`  达成 2x 概率最高：${(bestHit.hitRate * 100).toFixed(1)}%`);
  console.log(`    风险${bestHit.riskPct}% / 止损${bestHit.stopMovePct}% / 止盈${bestHit.takeMovePct}%，均终值 ${bestHit.avgEq.toFixed(2)}x`);
  console.log(`  平均终值最高：${bestEq.avgEq.toFixed(2)}x`);
  console.log(`    风险${bestEq.riskPct}% / 止损${bestEq.stopMovePct}% / 止盈${bestEq.takeMovePct}%，达成 ${(bestEq.hitRate * 100).toFixed(1)}%`);
  console.log('');
  console.log('  对照：满仓 25x 单笔定生死 = 42.8% 达成，但失败率为 57.2%');
}

main().catch((e) => { console.error('失败:', e.message); process.exit(1); });
