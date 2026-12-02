#!/usr/bin/env node
/**
 * 手续费优化：降低交易频率 + 放大单笔幅度
 *
 * 核心矛盾：
 *   高频 → 手续费累积（19 笔/周 = 8.55% 权益）
 *   低频 → 但每笔要赚更多，需要更大的价格波动
 *
 * 目标：一周后 >= 本金。需要一个"手续费占比低 + 单笔期望正"的配置。
 *
 * 关键洞察：手续费 = 0.075% × 2 × 仓位倍数
 *   仓位倍数 = 单笔风险% / 止损距离%
 *   所以：止损距离越大，仓位越小，手续费越低！
 *        （因为同样的风险预算，止损放远一点，仓位就轻了）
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

/**
 * @param {number} riskPct 单笔最大亏损占权益百分比
 * @param {number} stopMovePct 止损对应的标的移动百分比
 * @param {number} takeMovePct 止盈对应的标的移动百分比
 * @param {number} maxHoldHours 最长持仓
 */
function oneTrade(ctx, i, dir, { riskPct, stopMovePct, takeMovePct, maxHoldHours, fee }) {
  const { candles } = ctx;
  const entry = candles[i].c;
  const stop = dir === 'long' ? entry * (1 - stopMovePct / 100) : entry * (1 + stopMovePct / 100);
  const take = dir === 'long' ? entry * (1 + takeMovePct / 100) : entry * (1 - takeMovePct / 100);
  const posMultiple = riskPct / stopMovePct;
  const feeCostPct = fee * 2 * posMultiple * 100;

  for (let j = i + 1; j <= i + maxHoldHours && j < candles.length; j += 1) {
    const b = candles[j];
    if (dir === 'long' ? b.l <= stop : b.h >= stop) {
      return { equityPct: -riskPct - feeCostPct, exitAt: j, reason: 'stop' };
    }
    if (dir === 'long' ? b.h >= take : b.l <= take) {
      return { equityPct: riskPct * (takeMovePct / stopMovePct) - feeCostPct, exitAt: j, reason: 'take' };
    }
  }
  const last = candles[Math.min(i + maxHoldHours, candles.length - 1)].c;
  const move = dir === 'long' ? last / entry - 1 : 1 - last / entry;
  const pnl = (move * 100 / stopMovePct) * riskPct - feeCostPct;
  return { equityPct: Math.max(pnl, -riskPct * 3), exitAt: Math.min(i + maxHoldHours, candles.length - 1), reason: 'expire' };
}

function runWeek(ctx, startIdx, params) {
  let equity = 1;
  let i = startIdx;
  const end = startIdx + WEEK;
  let trades = 0;
  let minEq = 1;

  while (i < end && i < ctx.candles.length - 2) {
    if (equity <= 0.05) break;
    const dir = firstScreen(ctx, i);
    if (!dir || !confirmEntry(ctx, i, dir)) { i += 1; continue; }
    const r = oneTrade(ctx, i, dir, params);
    equity *= (1 + r.equityPct / 100);
    if (equity < minEq) minEq = equity;
    trades += 1;
    // 冷却：平仓后至少等 cooldown 小时，避免高频摩擦
    i = r.exitAt + (params.cooldownHours ?? 0);
  }
  return { finalEquity: equity, trades, survived: equity >= 1.0, maxDD: 1 - minEq };
}

async function main() {
  console.log('='.repeat(86));
  console.log('降低手续费 + 提高单笔质量：寻找"一周不亏"的最优配置');
  console.log('='.repeat(86));

  const candles = await fetchHistory({ symbol: 'BTC_USDT', interval: '1h', bars: 8000 });
  const spec = await gate.contract('BTC_USDT');
  const fee = Math.abs(Number(spec.taker_fee_rate));
  const ctx = buildCtx(candles);

  const start = 240;
  const weeks = [];
  for (let i = start; i + WEEK < candles.length; i += WEEK) weeks.push(i);

  console.log(`${weeks.length} 个周窗口 | taker ${(fee * 100).toFixed(3)}%/边`);
  console.log('');

  // 扫描：止损距离越大 → 仓位越轻 → 手续费越低
  console.log('-'.repeat(86));
  console.log('关键：止损距离 vs 手续费（同样的风险预算，止损放远仓位就轻）');
  console.log('-'.repeat(86));
  console.log(`${'风险'.padEnd(6)}|${'止损距离'.padStart(9)}|${'仓位倍数'.padStart(9)}|${'往返费'.padStart(8)}|${'均笔数'.padStart(8)}|${'不亏'.padStart(8)}|${'均终值'.padStart(9)}|${'均回撤'.padStart(8)}`);
  console.log('-'.repeat(78));

  const rows = [];
  for (const riskPct of [2, 3, 5]) {
    for (const stopMovePct of [1, 2, 3, 5]) {
      for (const takeMovePct of [stopMovePct, stopMovePct * 2]) {
        let surv = 0; let sumEq = 0; let sumDD = 0; let sumT = 0;
        for (const ws of weeks) {
          const r = runWeek(ctx, ws, { riskPct, stopMovePct, takeMovePct, maxHoldHours: 72, fee, cooldownHours: 6 });
          if (r.survived) surv += 1;
          sumEq += r.finalEquity;
          sumDD += r.maxDD;
          sumT += r.trades;
        }
        const n = weeks.length;
        const row = { riskPct, stopMovePct, takeMovePct, survive: surv / n, avgEq: sumEq / n, avgDD: sumDD / n, avgT: sumT / n };
        rows.push(row);
        const posMult = riskPct / stopMovePct;
        const feePct = fee * 2 * posMult * 100;
        console.log(
          `${`${riskPct}%`.padEnd(6)}|${`${stopMovePct}%`.padStart(9)}|${posMult.toFixed(1).padStart(9)}|`
          + `${`${feePct.toFixed(2)}%`.padStart(8)}|${row.avgT.toFixed(1).padStart(8)}|`
          + `${`${(row.survive * 100).toFixed(1)}%`.padStart(8)}|${row.avgEq.toFixed(3).padStart(9)}|`
          + `${`${(row.avgDD * 100).toFixed(1)}%`.padStart(8)}`,
        );
      }
    }
  }

  console.log('');
  console.log('='.repeat(86));
  console.log('结论');
  console.log('='.repeat(86));
  const best = [...rows].sort((a, b) => b.survive - a.survive)[0];
  const bestEq = [...rows].sort((a, b) => b.avgEq - a.avgEq)[0];
  console.log(`  不亏概率最高：${(best.survive * 100).toFixed(1)}%`);
  console.log(`    风险${best.riskPct}% / 止损${best.stopMovePct}% / 止盈${best.takeMovePct}%，均笔数 ${best.avgT.toFixed(1)}，均终值 ${best.avgEq.toFixed(3)}x`);
  console.log(`  平均终值最高：${bestEq.avgEq.toFixed(3)}x`);
  console.log(`    风险${bestEq.riskPct}% / 止损${bestEq.stopMovePct}% / 止盈${bestEq.takeMovePct}%，不亏 ${(bestEq.survive * 100).toFixed(1)}%`);
  console.log('');
  console.log(`  参考：不交易 → 不亏 100%，终值 1.000x`);
}

main().catch((e) => { console.error('失败:', e.message); process.exit(1); });
