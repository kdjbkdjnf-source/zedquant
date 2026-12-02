#!/usr/bin/env node
/**
 * 最终版策略：两级判断，只用被验证有效的条件。
 *
 * 验证结论（来自逐条件检验）：
 *   ✅ 与 EMA50 同向  → 均收益 +0.36，胜率 50.2%（唯一有效）
 *   ○  波动率 < 1.2%  → 轻微改善（-0.14 vs -0.22）
 *   ❌ 上根不反向     → 有害
 *   ❌ 止损<1.5ATR    → 有害
 *
 * 所以最终只用「与 EMA50 同向」+「波动率过滤」。
 */
import { fetchHistory } from '../src/backtest.mjs';
import { gate } from '../src/gate.mjs';
import { ema, rsi, atr, closes as toCloses } from '../src/indicators.mjs';

const MAX_HOLD = 24;
const WEEK = 168;
const TARGET_MULT = 1.5;

function buildCtx(candles) {
  const c = toCloses(candles);
  return { candles, c, e20: ema(c, 20), e50: ema(c, 50), e200: ema(c, 200), r14: rsi(c, 14), a14: atr(candles, 14) };
}

/** 第一级：方向初筛（多因子投票） */
function firstScreen(ctx, i) {
  const { c, e20, e50, e200, r14 } = ctx;
  if (e20[i] === null || e50[i] === null) return null;
  let score = 0;
  score += e20[i] > e50[i] ? 1 : -1;
  if (e200[i] !== null) score += c[i] > e200[i] ? 1 : -1;
  if (i >= 5) score += c[i] > c[i - 5] ? 1 : -1;
  const r = r14[i];
  if (r !== null) { if (r < 30) score += 1; else if (r > 70) score -= 1; }
  if (score === 0) return null;
  return score > 0 ? 'long' : 'short';
}

/** 第二级：入场确认（只用验证有效的条件） */
function confirmEntry(ctx, i, dir) {
  const { c, e50, a14 } = ctx;
  if (!a14[i]) return false;
  // 条件1：与 EMA50 同向（唯一被证实有效的）
  if (e50[i] === null) return false;
  if (dir === 'long' && c[i] < e50[i]) return false;
  if (dir === 'short' && c[i] > e50[i]) return false;
  // 条件2：波动率过滤（轻微有效）
  if (a14[i] / c[i] > 0.012) return false;
  return true;
}

function oneTrade(ctx, i, dir, { lev, stopPct, takePct, fee }) {
  const { candles } = ctx;
  const entry = candles[i].c;
  const sm = stopPct / lev / 100;
  const tm = takePct / lev / 100;
  const stop = dir === 'long' ? entry * (1 - sm) : entry * (1 + sm);
  const take = dir === 'long' ? entry * (1 + tm) : entry * (1 - tm);
  for (let j = i + 1; j <= i + MAX_HOLD && j < candles.length; j += 1) {
    const b = candles[j];
    if (dir === 'long' ? b.l <= stop : b.h >= stop) return { pnlPct: -stopPct, exitAt: j };
    if (dir === 'long' ? b.h >= take : b.l <= take) return { pnlPct: takePct, exitAt: j };
  }
  const last = candles[Math.min(i + MAX_HOLD, candles.length - 1)].c;
  const mv = dir === 'long' ? last / entry - 1 : 1 - last / entry;
  return { pnlPct: mv * lev * 100 - fee * 2 * lev * 100, exitAt: Math.min(i + MAX_HOLD, candles.length - 1) };
}

function runWeek(ctx, startIdx, params) {
  let equity = 1; let i = startIdx; const end = startIdx + WEEK;
  let trades = 0; let waits = 0;
  while (i < end && i < ctx.candles.length - 2) {
    if (equity >= TARGET_MULT) break;
    if (equity <= 0.05) break;
    const dir = firstScreen(ctx, i);
    if (!dir || !confirmEntry(ctx, i, dir)) { i += 1; waits += 1; continue; }
    const r = oneTrade(ctx, i, dir, params);
    equity *= (1 + r.pnlPct / 100);
    trades += 1;
    i = r.exitAt + 1;
  }
  return { finalEquity: equity, trades, hit: equity >= TARGET_MULT, waits };
}

async function main() {
  console.log('='.repeat(80));
  console.log('最终策略：初筛 + EMA50 确认（只用有效条件）');
  console.log('='.repeat(80));

  const candles = await fetchHistory({ symbol: 'BTC_USDT', interval: '1h', bars: 8000 });
  const spec = await gate.contract('BTC_USDT');
  const fee = Math.abs(Number(spec.taker_fee_rate));
  const ctx = buildCtx(candles);

  const start = 240;
  const weeks = [];
  for (let i = start; i + WEEK < candles.length; i += WEEK) weeks.push(i);

  console.log(`样本 ${candles.length} 根 1h，周窗口 ${weeks.length} 个`);
  console.log(`单笔最大持仓 ${MAX_HOLD}h，目标 +50%`);
  console.log('');

  console.log(`${'参数'.padEnd(18)}|${'达成'.padStart(8)}|${'均笔数'.padStart(8)}|${'归零'.padStart(7)}|${'均终值'.padStart(8)}|${'中位终值'.padStart(10)}`);
  console.log('-'.repeat(68));

  const rows = [];
  for (const lev of [10, 15, 20, 25]) {
    for (const stopPct of [15, 20, 30, 40, 50]) {
      for (const takePct of [10, 15, 20, 25]) {
        const eqs = [];
        let hit = 0; let blown = 0; let tt = 0;
        for (const ws of weeks) {
          const r = runWeek(ctx, ws, { lev, stopPct, takePct, fee });
          eqs.push(r.finalEquity);
          if (r.hit) hit += 1;
          if (r.finalEquity <= 0.05) blown += 1;
          tt += r.trades;
        }
        eqs.sort((a, b) => a - b);
        rows.push({
          lev, stopPct, takePct,
          hitRate: hit / weeks.length,
          avgTrades: tt / weeks.length,
          blownRate: blown / weeks.length,
          avgEq: eqs.reduce((a, b) => a + b, 0) / eqs.length,
          medEq: eqs[Math.floor(eqs.length / 2)],
        });
      }
    }
  }

  const topByEq = [...rows].sort((a, b) => b.avgEq - a.avgEq).slice(0, 12);
  for (const r of topByEq) {
    console.log(
      `${`${r.lev}x/${r.stopPct}/${r.takePct}`.padEnd(18)}|${`${(r.hitRate * 100).toFixed(1)}%`.padStart(8)}|`
      + `${r.avgTrades.toFixed(1).padStart(8)}|${`${(r.blownRate * 100).toFixed(0)}%`.padStart(7)}|`
      + `${r.avgEq.toFixed(2).padStart(8)}|${r.medEq.toFixed(2).padStart(10)}`,
    );
  }

  console.log('');
  const best = topByEq[0];
  const bestHit = [...rows].sort((a, b) => b.hitRate - a.hitRate)[0];

  console.log('='.repeat(80));
  console.log('结论');
  console.log('='.repeat(80));
  console.log(`  最高平均终值：${best.lev}x / 止损${best.stopPct}% / 止盈${best.takePct}%`);
  console.log(`    均终值 ${best.avgEq.toFixed(2)}x，达成 ${(best.hitRate * 100).toFixed(1)}%，归零 ${(best.blownRate * 100).toFixed(0)}%`);
  console.log(`  最高达成率：${bestHit.lev}x / 止损${bestHit.stopPct}% / 止盈${bestHit.takePct}%`);
  console.log(`    达成 ${(bestHit.hitRate * 100).toFixed(1)}%，均终值 ${bestHit.avgEq.toFixed(2)}x`);

  console.log('');
  console.log('  对比基准（无二次确认，定时开仓）：52.2% 达成 / 0.96x 终值');
}

main().catch((e) => { console.error('失败:', e.message); process.exit(1); });
