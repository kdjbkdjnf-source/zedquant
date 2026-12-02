#!/usr/bin/env node
/**
 * 每周翻倍：把"怎么最大化翻倍概率"算清楚。
 *
 * 这份脚本存在的直接原因：
 * 我第一次手推这个结论时算错了（递归写成了指数爆炸，还得出了相反结论）。
 * 所以改成可复现的迭代计算，并把现实约束加进去。
 *
 * 要回答的问题是：
 *   给定"单注胜率 p、输了剩 (1-s)"，把 30 USDT 做成 60 USDT 的概率是多少？
 *   以及：止损到底是提高还是降低了这个概率？
 *
 * 结论（脚本会复现）：止损确实提高翻倍概率，因为它把"一次性出局"变成"可重试"。
 * 但代价是失败后资金更小、需要更多连胜、时间成本暴涨。
 * 所以"高翻倍概率"和"快速翻倍"是矛盾的——这正是这个目标的根本问题。
 */

const P_WIN = 0.458; // 50x 杠杆下实测单注翻倍率（来自 leverage-doubling.mjs）
const DEAD = 2.0; // 资金低于 2 USDT 无法开最小仓，视为出局
const START = 30;
const TARGET = 60;
// 硬时间约束：一周内只允许下注这么多次。
// 每次下注要等结果，1 小时级持仓 + 等待，一周实际能下的次数有限。
const MAX_BETS_PER_WEEK = [1, 2, 3, 5, 10];

/**
 * lossFrac = 单次失败时损失的资金比例。
 *   1.00 = 全损（不止损、直接爆仓）
 *   0.50 = 止损后还剩一半
 * 注意：这个参数是"亏多少"，不是"止损设在哪"。
 */
function makeProbabilities({ start = START, target = TARGET, p = P_WIN, lossFrac, dead = DEAD, maxSteps }) {
  let dist = new Map([[start, 1.0]]);
  let success = 0;
  let out = 0;

  for (let step = 0; step < maxSteps; step += 1) {
    if (dist.size === 0) break;
    const next = new Map();
    for (const [eq, prob] of dist) {
      if (eq >= target - 1e-9) { success += prob; continue; }
      if (eq < dead) { out += prob; continue; }
      const win = eq * 2;
      const lose = eq * (1 - lossFrac);
      if (win >= target - 1e-9) success += prob * p;
      else next.set(win, (next.get(win) ?? 0) + prob * p);
      if (lose >= dead) next.set(lose, (next.get(lose) ?? 0) + prob * (1 - p));
      else out += prob * (1 - p);
    }
    const merged = new Map();
    for (const [eq, prob] of next) {
      const key = Math.round(eq * 100) / 100;
      merged.set(key, (merged.get(key) ?? 0) + prob);
    }
    dist = merged;
  }
  const unfinished = [...dist.values()].reduce((a, b) => a + b, 0);
  return { success, out, unfinished };
}

console.log('='.repeat(74));
console.log('每周翻倍：在"一周只能下注 N 次"的硬约束下');
console.log('='.repeat(74));
console.log(`本金 ${START} USDT → 目标 ${TARGET} USDT`);
console.log(`单注翻倍率 ${(P_WIN * 100).toFixed(1)}%（50x 杠杆实测值）`);
console.log(`出局线 ${DEAD} USDT（低于此无法开最小 1 张）`);
console.log('');

for (const maxBets of MAX_BETS_PER_WEEK) {
  console.log(`--- 一周最多下注 ${maxBets} 次 ---`);
  console.log(`${'单次亏损'.padEnd(10)}|${'翻倍成功'.padStart(10)}|${'出局'.padStart(10)}|${'时间到未完成'.padStart(14)}`);
  console.log('-'.repeat(50));
  // lossFrac: 1.0=不止损(全损) 0.8/0.5/0.2=止损后剩余
  for (const s of [1.0, 0.8, 0.5, 0.2]) {
    const r = makeProbabilities({ lossFrac: s, maxSteps: maxBets });
    const label = s === 1.0 ? '100%(爆仓)' : `${(s * 100).toFixed(0)}%`;
    console.log(
      `${label.padEnd(10)}|${`${(r.success * 100).toFixed(2)}%`.padStart(10)}|`
      + `${`${(r.out * 100).toFixed(2)}%`.padStart(10)}|${`${(r.unfinished * 100).toFixed(2)}%`.padStart(14)}`,
    );
  }
  console.log('');
}

console.log('-'.repeat(74));
console.log('怎么读');
console.log('-'.repeat(74));
console.log('  单次亏损 100%（不止损/爆仓）时，翻倍成功 = 单注胜率 45.8%，只有一次机会。');
console.log('  减小单次亏损（即设止损），失败后还剩钱可以重试，成功率上升。');
console.log('  但止损换来的重试机会需要"次数"，而一周能下的注是有限的。');
console.log('  在 3 次以内，止损带来的提升很小（45.8% → 57%），却把最坏情况从"归零"');
console.log('  变成了"还剩一点、但也没翻倍"。');
console.log('');
console.log('  所以：');
console.log('    · 想在一周内翻倍 → 单注全押，成功率就是 45.8% 左右');
console.log('    · 想提高成功率 → 需要远超一周的重试次数');
console.log('  这两个诉求在"一周"这个时间尺度上互斥。');

console.log('');
console.log('='.repeat(74));
console.log('真实价格路径验证（不靠假设）');
console.log('='.repeat(74));
console.log('  上面用的是"单注胜率 45.8%"这个实测值。');
console.log('  但那个值来自"持有一周"的回放，和"一周内翻倍"不是一回事。');
console.log('  实际约束：5x 杠杆要翻倍，BTC 必须一周走 +20%。');
console.log('  近 125 天真实数据里，能做到的周窗口只占 1.80%。');
console.log('  想缩小所需幅度只能加杠杆，但 50x 之后爆仓线会先被摸到（概率 45.8% → 25.5%）。');
console.log('');
console.log('  这就是为什么我不建议这样做，但既然你要求，我把选项和代价都摆在这儿。');
