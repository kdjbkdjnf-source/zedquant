#!/usr/bin/env node
/**
 * 修正版：期限 1 周 / 单笔 ≤1 天 / 平仓后可立即再开
 *
 * 上一版的问题：固定"每 24 小时一笔"，导致参数扫描全部同值。
 * 真实情况是：一笔平掉后可以马上开下一笔，一周内能做的笔数取决于行情。
 */
import { fetchHistory } from '../src/backtest.mjs';
import { gate } from '../src/gate.mjs';
import { ema, rsi, closes as toCloses } from '../src/indicators.mjs';

const MAX_HOLD = 24;
const WEEK = 168;
const TARGET_MULT = 1.5;

function buildSignal(candles) {
  const c = toCloses(candles);
  const e20 = ema(c, 20); const e50 = ema(c, 50); const e200 = ema(c, 200); const r14 = rsi(c, 14);
  return (i) => {
    let s = 0;
    if (e20[i] !== null && e50[i] !== null) s += e20[i] > e50[i] ? 1 : -1;
    if (e200[i] !== null) s += c[i] > e200[i] ? 1 : -1;
    if (i >= 5) s += c[i] > c[i - 5] ? 1 : -1;
    const r = r14[i];
    if (r !== null) { if (r < 30) s += 1; else if (r > 70) s -= 1; }
    return s > 0 ? 'long' : s < 0 ? 'short' : null;
  };
}

/** 单笔：持仓最多 MAX_HOLD 小时，止损/止盈触发即平。 */
function oneTrade(candles, i, dir, { lev, stopPct, takePct, fee }) {
  const entry = candles[i].c;
  const stopMove = stopPct / lev / 100;
  const takeMove = takePct / lev / 100;
  const stop = dir === 'long' ? entry * (1 - stopMove) : entry * (1 + stopMove);
  const take = dir === 'long' ? entry * (1 + takeMove) : entry * (1 - takeMove);

  for (let j = i + 1; j <= i + MAX_HOLD && j < candles.length; j += 1) {
    const b = candles[j];
    const hs = dir === 'long' ? b.l <= stop : b.h >= stop;
    const ht = dir === 'long' ? b.h >= take : b.l <= take;
    if (hs && ht) return { pnlPct: -stopPct, exitAt: j, reason: 'stop' };
    if (hs) return { pnlPct: -stopPct, exitAt: j, reason: 'stop' };
    if (ht) return { pnlPct: takePct, exitAt: j, reason: 'take' };
  }
  const last = candles[Math.min(i + MAX_HOLD, candles.length - 1)].c;
  const mv = dir === 'long' ? last / entry - 1 : 1 - last / entry;
  return { pnlPct: mv * lev * 100 - fee * 2 * lev * 100, exitAt: Math.min(i + MAX_HOLD, candles.length - 1), reason: 'expire' };
}

function runWeek(candles, startIdx, signal, params) {
  let equity = 1;
  let i = startIdx;
  const end = startIdx + WEEK;
  let trades = 0;
  const log = [];

  while (i < end && i < candles.length - 2) {
    if (equity >= TARGET_MULT) break;
    if (equity <= 0.05) break;
    const dir = signal(i);
    if (!dir) { i += 1; continue; }
    const r = oneTrade(candles, i, dir, params);
    equity *= (1 + r.pnlPct / 100);
    if (equity <= 0) { equity = 0; break; }
    trades += 1;
    log.push(r);
    i = r.exitAt + 1; // 平仓后立刻可以再开
  }
  return { finalEquity: equity, trades, hit: equity >= TARGET_MULT, log };
}

async function main() {
  console.log('='.repeat(82));
  console.log('期限1周 / 单笔≤1天 / 平仓即再开（修正版）');
  console.log('='.repeat(82));

  const candles = await fetchHistory({ symbol: 'BTC_USDT', interval: '1h', bars: 8000 });
  const spec = await gate.contract('BTC_USDT');
  const fee = Math.abs(Number(spec.taker_fee_rate));
  const signal = buildSignal(candles);

  const start = 220;
  const weekStarts = [];
  for (let i = start; i + WEEK < candles.length; i += WEEK) weekStarts.push(i);

  console.log(`样本 ${candles.length} 根 1h，可用周窗口 ${weekStarts.length} 个`);
  console.log('');

  console.log(`${'杠杆'.padEnd(6)}|${'止损%'.padStart(7)}|${'止盈%'.padStart(7)}|${'达成率'.padStart(9)}|${'平均笔数'.padStart(10)}|${'归零率'.padStart(9)}|${'平均终值'.padStart(10)}`);
  console.log('-'.repeat(68));

  const rows = [];
  for (const lev of [5, 10, 15, 20, 25]) {
    for (const stopPct of [15, 20, 30, 40, 50]) {
      for (const takePct of [10, 15, 20, 25, 30]) {
        let hit = 0; let blown = 0; let totalTrades = 0; let sumEq = 0;
        for (const ws of weekStarts) {
          const r = runWeek(candles, ws, signal, { lev, stopPct, takePct, fee });
          if (r.hit) hit += 1;
          if (r.finalEquity <= 0.05) blown += 1;
          totalTrades += r.trades;
          sumEq += r.finalEquity;
        }
        const n = weekStarts.length;
        rows.push({ lev, stopPct, takePct, hitRate: hit / n, avgTrades: totalTrades / n, blownRate: blown / n, avgEq: sumEq / n });
      }
    }
  }

  rows.sort((a, b) => b.hitRate - a.hitRate);
  for (const r of rows.slice(0, 15)) {
    console.log(
      `${`${r.lev}x`.padEnd(6)}|${String(r.stopPct).padStart(7)}|${String(r.takePct).padStart(7)}|`
      + `${`${(r.hitRate * 100).toFixed(1)}%`.padStart(9)}|${r.avgTrades.toFixed(1).padStart(10)}|`
      + `${`${(r.blownRate * 100).toFixed(1)}%`.padStart(9)}|${r.avgEq.toFixed(2).padStart(10)}`,
    );
  }

  console.log('');
  console.log('-'.repeat(82));
  console.log('按平均终值排序（更看重整体收益而非偶尔达成）');
  console.log('-'.repeat(82));
  const byEq = [...rows].sort((a, b) => b.avgEq - a.avgEq);
  for (const r of byEq.slice(0, 10)) {
    console.log(
      `${`${r.lev}x`.padEnd(6)}|止损${String(r.stopPct).padStart(3)}% |止盈${String(r.takePct).padStart(3)}% |`
      + `达成 ${(r.hitRate * 100).toFixed(1).padStart(5)}% |平均终值 ${r.avgEq.toFixed(2)}x |归零 ${(r.blownRate * 100).toFixed(0)}%`,
    );
  }

  console.log('');
  const best = rows[0];
  console.log('='.repeat(82));
  console.log(`最优（达成率）：${best.lev}x / 止损${best.stopPct}% / 止盈${best.takePct}%`);
  console.log(`  一周达成 +50%：${(best.hitRate * 100).toFixed(1)}%，平均 ${best.avgTrades.toFixed(1)} 笔，归零 ${(best.blownRate * 100).toFixed(1)}%`);
  console.log('='.repeat(82));
}

main().catch((e) => { console.error('失败:', e.message); process.exit(1); });
