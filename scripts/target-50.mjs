#!/usr/bin/env node
/**
 * 目标改为：一周 +50%（30 → 45 USDT）
 *
 * 目标降低后，一系列约束都会松动：
 *   - 需要的杠杆更低 → 爆仓距离更远
 *   - 可以分批下注 → 不必一单定生死
 *   - 翻倍所需的价格幅度减半
 *
 * 关键问题变成：在"一周 +50%"这个目标下，最优杠杆和注码是多少？
 */
import { fetchHistory } from '../src/backtest.mjs';
import { gate } from '../src/gate.mjs';

const SYMBOL = 'BTC_USDT';
const TARGET_MULT = 1.5; // +50%

/** 模拟：满仓 L 倍杠杆，看标的需要走多少，以及爆仓距离 */
function planFor(lev, mmr, fee) {
  const needMove = (TARGET_MULT - 1) / lev; // 需要标的方向有利移动比例
  const liqMove = 1 / lev - mmr - fee * 2; // 反向多少爆仓
  return { needMove, liqMove, ratio: needMove / liqMove };
}

function playBet(candles, i, dir, upMove, downMove, horizon = 168) {
  const entry = candles[i].c;
  const up = entry * (1 + upMove);
  const down = entry * (1 - downMove);
  for (let j = i + 1; j <= i + horizon && j < candles.length; j += 1) {
    const b = candles[j];
    const hitUp = b.h >= up;
    const hitDown = b.l <= down;
    if (dir === 'long') {
      if (hitDown && hitUp) return 'lose';
      if (hitUp) return 'win';
      if (hitDown) return 'lose';
    } else {
      if (hitDown && hitUp) return 'lose';
      if (hitDown) return 'win';
      if (hitUp) return 'lose';
    }
  }
  return 'undecided';
}

const stat = (arr) => {
  const w = arr.filter((x) => x === 'win').length;
  const l = arr.filter((x) => x === 'lose').length;
  return { w, l, n: w + l, rate: w + l ? w / (w + l) : 0 };
};

async function main() {
  console.log('='.repeat(80));
  console.log('目标改为：一周 +50%（30 → 45 USDT）');
  console.log('='.repeat(80));

  const candles = await fetchHistory({ symbol: SYMBOL, interval: '1h', bars: 8000 });
  const spec = await gate.contract(SYMBOL);
  const mmr = Number(spec.maintenance_rate);
  const fee = Math.abs(Number(spec.taker_fee_rate));

  console.log(`样本 ${candles.length} 根 1h（${(candles.length / 24 / 7).toFixed(1)} 周）`);
  console.log('');

  console.log('-'.repeat(80));
  console.log('第一层：不同杠杆下，一周 +50% 需要标的正向走多少');
  console.log('-'.repeat(80));
  console.log(`${'杠杆'.padEnd(8)}|${'需正向移动'.padStart(12)}|${'爆仓距离'.padStart(12)}|${'需赢/输距离比'.padStart(14)}`);
  console.log('-'.repeat(52));

  const levs = [2, 3, 5, 8, 10, 15, 20, 25, 50];
  const plans = [];
  for (const lev of levs) {
    const p = planFor(lev, mmr, fee);
    if (p.liqMove <= 0) continue;
    plans.push({ lev, ...p });
    console.log(
      `${`${lev}x`.padEnd(8)}|${`${(p.needMove * 100).toFixed(2)}%`.padStart(12)}|`
      + `${`${(p.liqMove * 100).toFixed(2)}%`.padStart(12)}|${p.ratio.toFixed(2).padStart(14)}`,
    );
  }

  // 用真实数据检验各杠杆的胜率
  console.log('');
  console.log('-'.repeat(80));
  console.log('第二层：真实数据检验——一周内先到 +50% 还是先爆仓');
  console.log('-'.repeat(80));
  console.log(`${'杠杆'.padEnd(8)}|${'做多胜率'.padStart(10)}|${'做空胜率'.padStart(10)}|${'样本'.padStart(8)}`);
  console.log('-'.repeat(44));

  const start = 220;
  const end = candles.length - 168;
  const stride = 5;

  for (const lev of [5, 10, 15, 20, 25]) {
    const p = planFor(lev, mmr, fee);
    const longs = []; const shorts = [];
    for (let i = start; i < end; i += stride) {
      longs.push(playBet(candles, i, 'long', p.needMove, p.liqMove));
      shorts.push(playBet(candles, i, 'short', p.needMove, p.liqMove));
    }
    const L = stat(longs); const S = stat(shorts);
    console.log(
      `${`${lev}x`.padEnd(8)}|${`${(L.rate * 100).toFixed(1)}%`.padStart(10)}|`
      + `${`${(S.rate * 100).toFixed(1)}%`.padStart(10)}|${String(L.n).padStart(8)}`,
    );
  }

  console.log('');
  console.log('-'.repeat(80));
  console.log('第三层：+50% 目标下，能否"分批"（这是关键差别）');
  console.log('-'.repeat(80));
  console.log('  满仓 25x 时：+50% 只需标的走 2%，爆仓要走 3.55%');
  console.log('  → 赢的距离比输的距离近！这与"翻倍"目标正好相反。');
  console.log('  这意味着：+50% 目标下，胜率结构对买方更有利。');
  console.log('');

  // 分批模型：每次押 f 比例，赢 +50%（该部分），输 -f
  function rolling({ p, betFrac, maxBets, target, dead = 0.1 }) {
    let dist = new Map([[1.0, 1.0]]);
    let success = 0; let out = 0;
    for (let s = 0; s < maxBets; s += 1) {
      if (dist.size === 0) break;
      const next = new Map();
      for (const [eq, prob] of dist) {
        if (eq >= target - 1e-9) { success += prob; continue; }
        if (eq <= dead) { out += prob; continue; }
        const win = eq * (1 + betFrac);
        const lose = eq * (1 - betFrac);
        if (win >= target - 1e-9) success += prob * p;
        else next.set(win, (next.get(win) ?? 0) + prob * p);
        if (lose <= dead) out += prob * (1 - p);
        else next.set(lose, (next.get(lose) ?? 0) + prob * (1 - p));
      }
      const merged = new Map();
      for (const [eq, prob] of next) {
        const k = Math.round(eq * 1000) / 1000;
        merged.set(k, (merged.get(k) ?? 0) + prob);
      }
      dist = merged;
    }
    const unf = [...dist.values()].reduce((a, b) => a + b, 0);
    return { success, out, unf };
  }

  console.log(`${'每次押'.padEnd(10)}|${'注数'.padStart(6)}|${'达成+50%'.padStart(11)}|${'归零'.padStart(9)}|${'未完成'.padStart(9)}`);
  console.log('-'.repeat(50));
  const PROB = 0.53;
  for (const betFrac of [1.0, 0.5, 0.34, 0.25]) {
    for (const maxBets of [1, 2, 3, 5, 8]) {
      const r = rolling({ p: PROB, betFrac, maxBets, target: TARGET_MULT });
      console.log(
        `${`${(betFrac * 100).toFixed(0)}%`.padEnd(10)}|${String(maxBets).padStart(6)}|`
        + `${`${(r.success * 100).toFixed(2)}%`.padStart(11)}|${`${(r.out * 100).toFixed(2)}%`.padStart(9)}|`
        + `${`${(r.unf * 100).toFixed(2)}%`.padStart(9)}`,
      );
    }
    console.log('');
  }
}

main().catch((e) => { console.error('失败:', e.message); process.exit(1); });
