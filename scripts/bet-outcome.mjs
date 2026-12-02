#!/usr/bin/env node
/**
 * 50x 满仓赌翻倍：用真实 BTC 1 分钟级价格路径，算出这一注的结局分布。
 *
 * 这是给"就是赌"这个决定做的最后一次实证。它回答一个问题：
 *   在这个价位开 50x，BTC 要多久才会先碰 +2%（翻倍）还是先碰 -2%（爆仓）？
 *
 * 方法：
 *   - 用真实 1h K 线的最高/最低价，判断同一根内是先摸到目标还是先爆仓
 *   - 同一根内两者都触及，按"先爆仓"计（对多头最坏假设）
 *   - 统计：翻倍、爆仓、或者一直没结果的比例
 */
import { fetchHistory } from '../src/backtest.mjs';
import { gate } from '../src/gate.mjs';

const SYMBOL = 'BTC_USDT';
const LEVERAGE = Number(process.argv[2] || 50);

/** 爆仓距离：1/杠杆 减去维持保证金率，再留一点手续费缓冲。 */
function thresholds(lev, mmr, fee) {
  const raw = 1 / lev;
  const liq = raw - mmr - fee * 2;
  return { target: raw, liq };
}

async function main() {
  console.log('='.repeat(78));
  console.log(`50x 满仓赌翻倍 —— 真实价格路径结局分布`);
  console.log('='.repeat(78));

  const candles = await fetchHistory({ symbol: SYMBOL, interval: '1h', bars: 3000 });
  const spec = await gate.contract(SYMBOL);
  const mmr = Number(spec.maintenance_rate);
  const fee = Math.abs(Number(spec.taker_fee_rate));
  const { target, liq } = thresholds(LEVERAGE, mmr, fee);

  console.log(`样本 ${candles.length} 根 1h K 线 | 维持保证金率 ${(mmr * 100).toFixed(2)}% | taker ${(fee * 100).toFixed(3)}%/边`);
  console.log(`杠杆 ${LEVERAGE}x → 需要朝有利方向走 ${(target * 100).toFixed(2)}% 翻倍`);
  console.log(`            反向走 ${(liq * 100).toFixed(2)}% 即爆仓`);
  console.log('');

  // 在任意时刻开仓，看向上/向下哪个先被触及
  const horizons = [6, 12, 24, 48, 168]; // 小时
  console.log(`${'观察窗口'.padEnd(10)}|${'翻倍'.padStart(8)}|${'爆仓'.padStart(8)}|${'未决'.padStart(8)}|${'翻倍占比(已决)'.padStart(16)}`);
  console.log('-'.repeat(60));

  const results = [];
  for (const h of horizons) {
    let win = 0; let lose = 0; let undecided = 0;

    for (let i = 0; i < candles.length - h; i += 1) {
      const entry = candles[i].c;
      const up = entry * (1 + target);
      const down = entry * (1 - liq);
      let outcome = null;

      for (let j = i + 1; j <= i + h; j += 1) {
        const b = candles[j];
        const hitUp = b.h >= up;
        const hitDown = b.l <= down;
        // 同一根内都触及：按先爆仓（保守）
        if (hitDown && hitUp) { outcome = 'lose'; break; }
        if (hitUp) { outcome = 'win'; break; }
        if (hitDown) { outcome = 'lose'; break; }
      }

      if (outcome === 'win') win += 1;
      else if (outcome === 'lose') lose += 1;
      else undecided += 1;
    }

    const n = win + lose + undecided;
    const decided = win + lose;
    const pct = (x, d) => `${((x / Math.max(d, 1)) * 100).toFixed(2)}%`;
    console.log(
      `${`${h}h`.padEnd(10)}|${String(win).padStart(8)}|${String(lose).padStart(8)}|${String(undecided).padStart(8)}|`
      + `${pct(win, decided).padStart(16)}`,
    );
    results.push({ h, win, lose, undecided, n, winRate: decided ? win / decided : 0 });
  }

  console.log('');
  console.log('-'.repeat(78));
  console.log('怎么读');
  console.log('-'.repeat(78));
  const best = results.reduce((a, b) => (b.winRate > a.winRate ? b : a), results[0]);
  console.log(`  在 ${best.h}h 观察窗口内，一旦分出胜负，翻倍占比 ${(best.winRate * 100).toFixed(2)}%。`);
  console.log('  "未决"意味着这段时间内既没翻倍也没爆仓——仓位还在，可以继续等。');
  console.log('');
  console.log('  关键：单次押注一旦开出，结局由价格决定，与策略无关。');
  console.log('  你能够选择的只有：杠杆（决定 ±多少触发）和方向。');
  console.log('');
  console.log('  50x 满仓意味着：');
  console.log(`    · BTC 反向走 ${(liq * 100).toFixed(2)}%（约 ${(60000 * liq).toFixed(0)} 美元）就爆仓`);
  console.log(`    · BTC 正向走 ${(target * 100).toFixed(2)}%（约 ${(60000 * target).toFixed(0)} 美元）就翻倍`);
  console.log('  这两个距离几乎相同，所以结局接近抛硬币，且手续费让硬币略偏反面。');
}

main().catch((e) => { console.error('分析失败:', e.message); process.exit(1); });
