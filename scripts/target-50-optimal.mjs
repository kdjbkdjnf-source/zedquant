#!/usr/bin/env node
/**
 * 目标 +50%：寻找最优执行方案
 *
 * 已确认的关键事实：
 *   1. 目标降到 +50% 后，"需要走的距离"短于"爆仓距离"（比值 0.51~0.56）
 *      → 赔率结构第一次对我们有利
 *   2. 真实数据：10x 做多一周内摸到 +5% 的概率 71.1%
 *   3. 但"摸到"不等于"锁定"——必须止盈，否则会跌回去
 *
 * 本脚本对比三种执行方式：
 *   A. 满仓一次，止盈 +50%，否则持有到爆仓/周末
 *   B. 半仓两次机会
 *   C. 带追踪止盈
 */
import { fetchHistory } from '../src/backtest.mjs';
import { gate } from '../src/gate.mjs';

const TARGET = 0.5; // +50%

/** 模拟一注：到达目标即止盈，触及强平价即爆仓，否则周五收盘。 */
function trade(candles, i, dir, lev, mmr, fee, horizon = 168, trail = 0) {
  const entry = candles[i].c;
  const needMove = TARGET / lev;
  const liqMove = 1 / lev - mmr - fee * 2;

  const target = dir === 'long' ? entry * (1 + needMove) : entry * (1 - needMove);
  const liq = dir === 'long' ? entry * (1 - liqMove) : entry * (1 + liqMove);

  let peak = entry;
  for (let j = i + 1; j <= i + horizon && j < candles.length; j += 1) {
    const b = candles[j];
    // 追踪止盈：从最高点回撤 trail 比例就出
    if (trail > 0) {
      if (dir === 'long') {
        if (b.h > peak) peak = b.h;
        const stop = peak * (1 - trail);
        if (b.l <= stop) {
          const pnl = (stop / entry - 1) * lev - fee * 2 * lev;
          return { outcome: pnl > 0 ? 'win' : 'lose', pnl };
        }
      } else {
        if (b.l < peak) peak = b.l;
        const stop = peak * (1 + trail);
        if (b.h >= stop) {
          const pnl = (1 - stop / entry) * lev - fee * 2 * lev;
          return { outcome: pnl > 0 ? 'win' : 'lose', pnl };
        }
      }
    }

    const hitTarget = dir === 'long' ? b.h >= target : b.l <= target;
    const hitLiq = dir === 'long' ? b.l <= liq : b.h >= liq;

    if (hitLiq && hitTarget) return { outcome: 'lose', pnl: -1 };
    if (hitLiq) return { outcome: 'lose', pnl: -1 };
    if (hitTarget) return { outcome: 'win', pnl: TARGET };
  }

  // 周末到期：按收盘价结算
  const last = candles[Math.min(i + horizon, candles.length - 1)].c;
  const move = dir === 'long' ? last / entry - 1 : 1 - last / entry;
  const pnl = move * lev - fee * 2 * lev;
  return { outcome: pnl > 0 ? 'win' : 'lose', pnl, expired: true };
}

async function main() {
  console.log('='.repeat(80));
  console.log('目标 +50%：三种执行方式对比（真实数据）');
  console.log('='.repeat(80));

  const candles = await fetchHistory({ symbol: 'BTC_USDT', interval: '1h', bars: 8000 });
  const spec = await gate.contract('BTC_USDT');
  const mmr = Number(spec.maintenance_rate);
  const fee = Math.abs(Number(spec.taker_fee_rate));

  const start = 220;
  const end = candles.length - 168;

  console.log(`样本 ${candles.length} 根 1h，区间 ${new Date(candles[start].t * 1000).toISOString().slice(0, 10)} → ${new Date(candles[end].t * 1000).toISOString().slice(0, 10)}`);
  console.log('');

  // 各杠杆 × 方向 × 执行方式
  const configs = [];
  for (const lev of [5, 10, 15, 20, 25]) {
    for (const dir of ['long', 'short']) {
      for (const trail of [0, 0.02]) {
        const results = [];
        for (let i = start; i < end; i += 5) {
          results.push(trade(candles, i, dir, lev, mmr, fee, 168, trail));
        }
        const wins = results.filter((r) => r.outcome === 'win').length;
        const total = results.length;
        // 期望收益：赢 +50%，输 -100%（满仓）
        const avgPnl = results.reduce((a, r) => a + (r.outcome === 'win' ? TARGET : -1), 0) / total;
        configs.push({ lev, dir, trail, winRate: wins / total, n: total, ev: avgPnl });
      }
    }
  }

  console.log(`${'杠杆'.padEnd(6)}|${'方向'.padEnd(6)}|${'追踪'.padEnd(6)}|${'达标率'.padStart(9)}|${'样本'.padStart(7)}|${'单注期望'.padStart(10)}`);
  console.log('-'.repeat(56));
  for (const c of configs.filter((x) => x.trail === 0)) {
    console.log(
      `${`${c.lev}x`.padEnd(6)}|${(c.dir === 'long' ? '做多' : '做空').padEnd(6)}|${'无'.padEnd(6)}|`
      + `${`${(c.winRate * 100).toFixed(1)}%`.padStart(9)}|${String(c.n).padStart(7)}|`
      + `${`${(c.ev * 100).toFixed(1)}%`.padStart(10)}`,
    );
  }

  console.log('');
  console.log('带 2% 追踪止盈：');
  console.log(`${'杠杆'.padEnd(6)}|${'方向'.padEnd(6)}|${'达标率'.padStart(9)}|${'单注期望'.padStart(10)}`);
  console.log('-'.repeat(36));
  for (const c of configs.filter((x) => x.trail === 0.02)) {
    console.log(
      `${`${c.lev}x`.padEnd(6)}|${(c.dir === 'long' ? '做多' : '做空').padEnd(6)}|`
      + `${`${(c.winRate * 100).toFixed(1)}%`.padStart(9)}|${`${(c.ev * 100).toFixed(1)}%`.padStart(10)}`,
    );
  }

  console.log('');
  console.log('-'.repeat(80));
  console.log('最优配置');
  console.log('-'.repeat(80));
  const best = configs.reduce((a, b) => (b.ev > a.ev ? b : a), configs[0]);
  console.log(`  ${best.lev}x ${best.dir === 'long' ? '做多' : '做空'}${best.trail ? ` + ${(best.trail * 100).toFixed(0)}% 追踪止盈` : ''}`);
  console.log(`  达标率 ${(best.winRate * 100).toFixed(1)}%，单注期望 ${(best.ev * 100).toFixed(1)}%`);

  const positive = configs.filter((c) => c.ev > 0).sort((a, b) => b.ev - a.ev);
  console.log('');
  console.log(`  正期望的配置有 ${positive.length} 个：`);
  for (const c of positive.slice(0, 8)) {
    console.log(`    ${c.lev}x ${c.dir === 'long' ? '做多' : '做空'}${c.trail ? '+追踪' : ''} → 达标 ${(c.winRate * 100).toFixed(1)}%，期望 ${(c.ev * 100).toFixed(1)}%`);
  }
}

main().catch((e) => { console.error('失败:', e.message); process.exit(1); });
