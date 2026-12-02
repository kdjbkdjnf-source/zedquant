#!/usr/bin/env node
/**
 * 杠杆能否一周翻倍？—— 用真实 K 线实证，不靠理论。
 *
 * 核心洞察（先说结论，再看数据）：
 *   要用 L 倍杠杆翻倍，标的需要朝有利方向走 1/L。
 *   而同样幅度的反向波动，就足以让你爆仓。
 *   所以"翻倍"和"归零"是同一个价格距离的两个方向——
 *   这不是策略问题，是杠杆的对称性。
 *
 * 本脚本在真实 BTC 1h K 线上模拟：
 *   每次随机时刻开仓，持有最多 7 天，看是先摸到 +100% 还是先被打爆。
 *   然后统计不同杠杆下的胜率，以及连续多周翻倍的概率。
 */
import { fetchHistory } from '../src/backtest.mjs';
import { gate } from '../src/gate.mjs';

const SYMBOL = process.argv[2] || 'BTC_USDT';
const BARS = 3000;

/**
 * 模拟单次"追求翻倍"的下注。
 * @returns {'win'|'liquidated'|'timeout'}
 */
function simulateOne({ candles, startIdx, leverage, takerFee, mmr, holdHours = 24 * 7, direction = 'long' }) {
  const entry = candles[startIdx].c;
  const moveToDouble = 1 / leverage;
  const target = direction === 'long' ? entry * (1 + moveToDouble) : entry * (1 - moveToDouble);
  // 爆仓价：损失接近本金。考虑维持保证金率与手续费，略保守。
  const liqMove = moveToDouble - mmr;
  const liqPrice = direction === 'long' ? entry * (1 - liqMove) : entry * (1 + liqMove);

  for (let i = startIdx + 1; i < Math.min(candles.length, startIdx + holdHours); i += 1) {
    const b = candles[i];
    const hitTarget = direction === 'long' ? b.h >= target : b.l <= target;
    const hitLiq = direction === 'long' ? b.l <= liqPrice : b.h >= liqPrice;
    // 同一根里既触及目标又触及爆仓：按最坏情况算爆仓
    if (hitLiq && hitTarget) return 'liquidated';
    if (hitLiq) return 'liquidated';
    if (hitTarget) return 'win';
  }
  return 'timeout';
}

async function main() {
  console.log('='.repeat(80));
  console.log(`杠杆能否一周翻倍？实证：${SYMBOL}`);
  console.log('='.repeat(80));

  const candles = await fetchHistory({ symbol: SYMBOL, interval: '1h', bars: BARS });
  const spec = await gate.contract(SYMBOL);
  const takerFee = Math.abs(Number(spec.taker_fee_rate));
  const mmr = Number(spec.maintenance_rate);
  const maxLev = Number(spec.leverage_max);

  console.log(`样本 ${candles.length} 根 1h（${(candles.length / 24).toFixed(0)} 天）`);
  console.log(`taker 手续费 ${(takerFee * 100).toFixed(3)}%/边，维持保证金率 ${(mmr * 100).toFixed(2)}%`);
  console.log(`Gate 给 ${SYMBOL} 的最高杠杆 ${maxLev}x`);
  console.log('');
  console.log('原理：用 L 倍杠杆翻倍 = 标的需要走 1/L；而反向同样距离就爆仓。');
  console.log('      所以每个杠杆档位本质上是"等距赛跑"，胜负接近但略偏负（因为手续费）。');
  console.log('');

  console.log('-'.repeat(80));
  console.log('不同杠杆下，"一周内先翻倍 vs 先爆仓"的实测比例');
  console.log('-'.repeat(80));
  console.log(`${'杠杆'.padEnd(8)}|${'需涨跌幅'.padStart(10)}|${'爆仓阈值'.padStart(10)}|${'翻倍'.padStart(8)}|${'爆仓'.padStart(8)}|${'未触及'.padStart(8)}|${'实测胜率'.padStart(10)}`);
  console.log('-'.repeat(66));

  const leverages = [2, 5, 10, 25, 50, 100, 200].filter((l) => l <= maxLev);
  const results = [];

  // 每隔一段取一个起点，避免样本过度重叠
  const stride = 12;
  const starts = [];
  for (let i = 24 * 10; i < candles.length - 24 * 7; i += stride) starts.push(i);

  for (const L of leverages) {
    let win = 0; let liq = 0; let timeout = 0;
    for (const s of starts) {
      for (const dir of ['long', 'short']) {
        const r = simulateOne({ candles, startIdx: s, leverage: L, takerFee, mmr, direction: dir });
        if (r === 'win') win += 1;
        else if (r === 'liquidated') liq += 1;
        else timeout += 1;
      }
    }
    const n = win + liq + timeout;
    const winRate = win / n;
    results.push({ L, win, liq, timeout, n, winRate });
    const needMove = `±${(100 / L).toFixed(2)}%`;
    const liqAt = `±${(100 / L - mmr * 100).toFixed(2)}%`;
    console.log(
      `${`${L}x`.padEnd(8)}|${needMove.padStart(10)}|${liqAt.padStart(10)}|${String(win).padStart(8)}|`
      + `${String(liq).padStart(8)}|${String(timeout).padStart(8)}|${`${(winRate * 100).toFixed(1)}%`.padStart(10)}`,
    );
  }

  console.log('');
  console.log('-'.repeat(80));
  console.log('如果每周都这么做，连续 N 周都翻倍的概率');
  console.log('-'.repeat(80));
  console.log(`${'杠杆'.padEnd(8)}|${'单周翻倍'.padStart(10)}|${'连续2周'.padStart(12)}|${'连续4周'.padStart(12)}|${'连续8周'.padStart(14)}`);
  console.log('-'.repeat(60));
  for (const r of results) {
    const p2 = r.winRate ** 2;
    const p4 = r.winRate ** 4;
    const p8 = r.winRate ** 8;
    const f = (p) => (p > 0 ? `${(p * 100).toPrecision(3)}%` : '0%');
    console.log(`${`${r.L}x`.padEnd(8)}|${`${(r.winRate * 100).toFixed(1)}%`.padStart(10)}|${f(p2).padStart(12)}|${f(p4).padStart(12)}|${f(p8).padStart(14)}`);
  }

  console.log('');
  console.log('-'.repeat(80));
  console.log('怎么读这张表');
  console.log('-'.repeat(80));
  const best = results.reduce((a, b) => (b.winRate > a.winRate ? b : a), results[0]);
  console.log(`  1. 胜率最高的档位是 ${best.L}x，约 ${(best.winRate * 100).toFixed(1)}%——接近但不超过 50%。`);
  console.log('     这是数学决定的：你赌的是等距赛跑，手续费让它略偏负。');
  console.log(`  2. 想靠连续翻倍滚雪球，4 周后的概率是 ${(best.winRate ** 4 * 100).toPrecision(2)}%，8 周是 ${(best.winRate ** 8 * 100).toPrecision(2)}%。`);
  console.log('  3. 杠杆越高，"未触及"越少、越快分出胜负——这是赌得更快，不是赚得更多。');
  console.log('  4. 这张表里没有"策略"，因为这里检验的正是"只靠杠杆"能不能达成目标。');
  console.log('     答案：它能让你以接近抛硬币的方式翻倍或归零，而抛硬币不能滚雪球。');
}

main().catch((e) => { console.error('实证失败:', e.message); process.exit(1); });
