#!/usr/bin/env node
/**
 * 关键洞察：目标是一周内翻倍，不是一单翻倍。
 *
 * 之前所有分析都假设"一单定生死"（满仓 25x，赢 2x 输 0）。
 * 但一周内可以多次下注、分批滚动，这会让最优策略完全不同。
 *
 * 要比较的策略族：
 *   A. 一单全押（旧方案）：42.79% 翻倍 / 57.21% 归零
 *   B. 分批滚：每次只用部分资金，赢了继续，输了还有机会
 *   C. 固定注码多轮：每轮押固定比例，累计到翻倍
 *   D. 凯利式：按优势调整注码
 *
 * 核心变量：单注胜率 p（实测约 0.52~0.54）和每周可下注次数 n。
 */
import { fetchHistory } from '../src/backtest.mjs';
import { gate } from '../src/gate.mjs';

const TARGET_MULT = 2.0; // 翻倍

/**
 * 计算"分批下注"的翻倍概率。
 * @param {number} p 单注胜率
 * @param {number} betFrac 每次押上当前资金的多少（1.0 = 全押）
 * @param {number} payWin 赢时资金乘以多少（满仓 25x 赢 = 2.0；半仓赢 = 1+betFrac）
 * @param {number} maxBets 一周最多下几注
 * @param {number} dead 资金低于此视为出局
 */
function rollingProb({ p, betFrac, maxBets, deadFrac = 0.06, evPerBet }) {
  // 每次下注：押 betFrac 比例。赢 → 该部分翻倍（+betFrac×本金）；输 → 该部分归零。
  // 若带止损，输只亏部分。这里先算"赢翻倍、输全损该部分"的基准。
  let dist = new Map([[1.0, 1.0]]);
  let success = 0;
  let dead = 0;

  for (let step = 0; step < maxBets; step += 1) {
    if (dist.size === 0) break;
    const next = new Map();
    for (const [eq, prob] of dist) {
      if (eq >= TARGET_MULT - 1e-9) { success += prob; continue; }
      if (eq <= deadFrac) { dead += prob; continue; }

      // 赢：押注部分翻倍
      const win = eq * (1 + betFrac);
      // 输：押注部分损失
      const lose = eq * (1 - betFrac);

      if (win >= TARGET_MULT - 1e-9) success += prob * p;
      else next.set(win, (next.get(win) ?? 0) + prob * p);

      if (lose <= deadFrac) dead += prob * (1 - p);
      else next.set(lose, (next.get(lose) ?? 0) + prob * (1 - p));
    }
    const merged = new Map();
    for (const [eq, prob] of next) {
      const key = Math.round(eq * 1000) / 1000;
      merged.set(key, (merged.get(key) ?? 0) + prob);
    }
    dist = merged;
  }
  const unfinished = [...dist.values()].reduce((a, b) => a + b, 0);
  return { success, dead, unfinished };
}

console.log('='.repeat(82));
console.log('一周内翻倍：一单全押 vs 分批滚动');
console.log('='.repeat(82));
console.log('');

const p = 0.53; // 实测单注胜率（正向组合三标的均值）
console.log(`单注胜率 p = ${(p * 100).toFixed(0)}%（实测值，不是假设）`);
console.log(`目标：资金 ×${TARGET_MULT}，出局线：资金剩 ${(6)}% 以下`);
console.log('');

// ---- 方案 A：一单全押 ----
console.log('-'.repeat(82));
console.log('方案 A：一单全押（原方案）');
console.log('-'.repeat(82));
const A = rollingProb({ p, betFrac: 1.0, maxBets: 1 });
console.log(`  下注 1 次，押 100% 资金`);
console.log(`  翻倍 ${(A.success * 100).toFixed(2)}% / 归零 ${(A.dead * 100).toFixed(2)}% / 未决 ${(A.unfinished * 100).toFixed(2)}%`);
console.log('');

// ---- 方案 B：分批滚 ----
console.log('-'.repeat(82));
console.log('方案 B：把资金分成 N 份，每次押一份，赢了把该份翻倍后继续');
console.log('-'.repeat(82));
console.log(`${'每次押注'.padEnd(10)}|${'周内下注次数'.padStart(12)}|${'翻倍'.padStart(9)}|${'归零'.padStart(9)}|${'未决'.padStart(9)}`);
console.log('-'.repeat(54));

const results = [];
for (const betFrac of [1.0, 0.5, 0.33, 0.25, 0.2, 0.1]) {
  for (const maxBets of [1, 2, 3, 5, 8, 12, 20]) {
    const r = rollingProb({ p, betFrac, maxBets });
    results.push({ betFrac, maxBets, ...r });
    if (maxBets <= 12) {
      console.log(
        `${`${(betFrac * 100).toFixed(0)}%`.padEnd(10)}|${String(maxBets).padStart(12)}|`
        + `${`${(r.success * 100).toFixed(2)}%`.padStart(9)}|${`${(r.dead * 100).toFixed(2)}%`.padStart(9)}|`
        + `${`${(r.unfinished * 100).toFixed(2)}%`.padStart(9)}`,
      );
    }
  }
  console.log('');
}

// ---- 找最优 ----
const best = results.reduce((a, b) => (b.success > a.success ? b : a), results[0]);
console.log('-'.repeat(82));
console.log('最优方案');
console.log('-'.repeat(82));
console.log(`  每次押 ${(best.betFrac * 100).toFixed(0)}% 资金，一周内最多 ${best.maxBets} 注`);
console.log(`  翻倍概率 ${(best.success * 100).toFixed(2)}%`);
console.log(`  归零概率 ${(best.dead * 100).toFixed(2)}%`);
console.log(`  未完成 ${(best.unfinished * 100).toFixed(2)}%`);
console.log('');

// 升序展示最优的几组
console.log('  翻倍概率最高的 5 组：');
const top5 = [...results].sort((a, b) => b.success - a.success).slice(0, 5);
for (const r of top5) {
  console.log(`    押 ${(r.betFrac * 100).toFixed(0).padStart(3)}% × ${String(r.maxBets).padStart(2)} 注 → 翻倍 ${(r.success * 100).toFixed(2)}%，归零 ${(r.dead * 100).toFixed(2)}%`);
}

console.log('');
console.log('='.repeat(82));
console.log('重要说明');
console.log('='.repeat(82));
console.log('  这个模型假设：每注赢则"押注部分翻倍"，输则"押注部分全损"。');
console.log('  在真实 25x 杠杆下，赢 2x 输 0 就是这个结构。');
console.log('  但如果每次只押 25% 资金且用 25x，实际是：赢→总资金+25%×2，输→总资金-25%。');
console.log('  这等价于"押 25% 但赔率 2:1 的公平赌局"再打折。');
console.log('');
console.log('  关键结论请看下面：分批是否真的优于全押。');
