#!/usr/bin/env node
/**
 * 修正目标理解：
 *   期限 = 1 周（总时间窗）
 *   单笔持仓 = 1 天（24 小时），可过夜也可日内
 *   一周内可下多笔 → 止损有意义了，因为还有下一次机会
 *
 * 这把问题从"一次性二元赌局"变成"重复博弈"。
 * 关键变化：
 *   - 可以带止损，输了还有下一笔
 *   - 目标 +50% 可以分多次达成
 *   - 需要找的是"单笔 1 天的正期望策略"
 */
import { fetchHistory } from '../src/backtest.mjs';
import { gate } from '../src/gate.mjs';
import { ema, rsi, atr, closes as toCloses } from '../src/indicators.mjs';

const HOLD_HOURS = 24;   // 单笔持仓 1 天
const WEEK_HOURS = 168;  // 总期限 1 周
const TARGET_MULT = 1.5; // 总目标 +50%

/**
 * 单笔交易模拟：持仓最多 24 小时。
 * @returns {{pnlPct:number, outcome:string, hours:number}}
 */
function trade24(candles, i, dir, lev, stopPct, takePct, mmr, fee) {
  const entry = candles[i].c;
  const stopMove = stopPct / lev;      // 止损对应的标的移动
  const takeMove = takePct / lev;      // 止盈对应的标的移动

  const stop = dir === 'long' ? entry * (1 - stopMove) : entry * (1 + stopMove);
  const take = dir === 'long' ? entry * (1 + takeMove) : entry * (1 - takeMove);

  for (let j = i + 1; j <= i + HOLD_HOURS && j < candles.length; j += 1) {
    const b = candles[j];
    const hitStop = dir === 'long' ? b.l <= stop : b.h >= stop;
    const hitTake = dir === 'long' ? b.h >= take : b.l <= take;
    if (hitStop && hitTake) return { pnlPct: -stopPct, outcome: 'stop', hours: j - i };
    if (hitStop) return { pnlPct: -stopPct, outcome: 'stop', hours: j - i };
    if (hitTake) return { pnlPct: takePct, outcome: 'take', hours: j - i };
  }
  // 到期按收盘结算
  const last = candles[Math.min(i + HOLD_HOURS, candles.length - 1)].c;
  const move = dir === 'long' ? last / entry - 1 : 1 - last / entry;
  const pnl = move * lev * 100 - fee * 2 * lev * 100;
  return { pnlPct: pnl, outcome: 'expire', hours: HOLD_HOURS };
}

/** 一周内滚动交易，直到达到目标或次数用尽 */
function simulateWeek(candles, startIdx, opts) {
  const { lev, stopPct, takePct, mmr, fee, dir } = opts;
  let equity = 1.0;
  let i = startIdx;
  const weekEnd = startIdx + WEEK_HOURS;
  const trades = [];

  while (i < weekEnd && i < candles.length - HOLD_HOURS) {
    if (equity >= TARGET_MULT) break;
    if (equity <= 0.05) break;
    const r = trade24(candles, i, dir, lev, stopPct, takePct, mmr, fee);
    // 收益按当前权益比例计算
    equity *= (1 + r.pnlPct / 100);
    if (equity <= 0) { equity = 0; break; }
    trades.push(r);
    i += HOLD_HOURS; // 一天一笔
  }
  return { finalEquity: equity, trades: trades.length, hit: equity >= TARGET_MULT };
}

/** 用信号决定方向（不使用未来数据） */
function buildSignal(candles) {
  const c = toCloses(candles);
  const e20 = ema(c, 20);
  const e50 = ema(c, 50);
  const e200 = ema(c, 200);
  const r14 = rsi(c, 14);
  return (i) => {
    let score = 0;
    if (e20[i] !== null && e50[i] !== null) score += e20[i] > e50[i] ? 1 : -1;
    if (e200[i] !== null) score += c[i] > e200[i] ? 1 : -1;
    if (i >= 5) score += c[i] > c[i - 5] ? 1 : -1;
    const r = r14[i];
    if (r !== null) {
      if (r < 30) score += 1;
      else if (r > 70) score -= 1;
    }
    return score > 0 ? 'long' : score < 0 ? 'short' : null;
  };
}

async function main() {
  console.log('='.repeat(80));
  console.log('修正：期限 1 周 / 单笔 1 天 / 可多笔交易');
  console.log('='.repeat(80));

  const candles = await fetchHistory({ symbol: 'BTC_USDT', interval: '1h', bars: 8000 });
  const spec = await gate.contract('BTC_USDT');
  const mmr = Number(spec.maintenance_rate);
  const fee = Math.abs(Number(spec.taker_fee_rate));
  const signal = buildSignal(candles);

  console.log(`样本 ${candles.length} 根 1h（${(candles.length / 24).toFixed(0)} 天）`);
  console.log(`单笔持仓 ${HOLD_HOURS}h，总期限 ${WEEK_HOURS}h（${WEEK_HOURS / 24} 天），目标 +50%`);
  console.log('');

  // 扫描参数组合
  const start = 220;
  const weekStarts = [];
  for (let i = start; i + WEEK_HOURS < candles.length; i += WEEK_HOURS) weekStarts.push(i);

  console.log(`可用的周窗口：${weekStarts.length} 个`);
  console.log('');

  console.log('-'.repeat(80));
  console.log('参数扫描：不同的止损/止盈组合，一周内达成 +50% 的概率');
  console.log('-'.repeat(80));
  console.log(`${'杠杆'.padEnd(6)}|${'止损%'.padStart(7)}|${'止盈%'.padStart(7)}|${'达成率'.padStart(9)}|${'平均笔数'.padStart(10)}|${'爆仓率'.padStart(9)}`);
  console.log('-'.repeat(58));

  const results = [];
  for (const lev of [5, 10, 15, 20, 25]) {
    for (const stopPct of [20, 30, 40, 50]) {
      for (const takePct of [15, 20, 25, 30]) {
        let hit = 0; let blown = 0; let totalTrades = 0;
        for (const ws of weekStarts) {
          const dir = signal(ws) ?? 'short';
          const r = simulateWeek(candles, ws, { lev, stopPct, takePct, mmr, fee, dir });
          if (r.hit) hit += 1;
          if (r.finalEquity <= 0.05) blown += 1;
          totalTrades += r.trades;
        }
        const n = weekStarts.length;
        results.push({ lev, stopPct, takePct, hitRate: hit / n, avgTrades: totalTrades / n, blownRate: blown / n });
      }
    }
  }

  // 按达成率排序，展示前 20
  results.sort((a, b) => b.hitRate - a.hitRate);
  for (const r of results.slice(0, 20)) {
    console.log(
      `${`${r.lev}x`.padEnd(6)}|${String(r.stopPct).padStart(7)}|${String(r.takePct).padStart(7)}|`
      + `${`${(r.hitRate * 100).toFixed(1)}%`.padStart(9)}|${r.avgTrades.toFixed(1).padStart(10)}|`
      + `${`${(r.blownRate * 100).toFixed(1)}%`.padStart(9)}`,
    );
  }

  console.log('');
  console.log('-'.repeat(80));
  console.log('最优参数');
  console.log('-'.repeat(80));
  const best = results[0];
  console.log(`  ${best.lev}x 杠杆，止损 ${best.stopPct}%，止盈 ${best.takePct}%`);
  console.log(`  一周达成 +50% 的概率：${(best.hitRate * 100).toFixed(1)}%`);
  console.log(`  平均交易 ${best.avgTrades.toFixed(1)} 笔/周`);
  console.log(`  归零概率：${(best.blownRate * 100).toFixed(1)}%`);

  console.log('');
  console.log('  对比：满仓 25x 一笔定生死 = 42.8%（翻倍）/ 69.0%（+50%）');
}

main().catch((e) => { console.error('失败:', e.message); process.exit(1); });
