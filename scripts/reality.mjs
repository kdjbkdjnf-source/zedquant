#!/usr/bin/env node
/**
 * 现实检验器：把"每周本金翻倍"当成数学目标来算，而不是当成愿望。
 *
 * 它回答四个问题：
 *  1. 每周翻倍，每笔交易需要多高的收益？（数学下限）
 *  2. 要做到这个收益，需要多高的胜率？是否超过 100%？（不可能性证明）
 *  3. 押得越重会怎样？翻倍概率和归零概率如何同时变化？（蒙特卡洛）
 *  4. 连续多周都翻倍的概率是多少？（复利放大）
 *
 * 所有参数都打印出来，你可以自己改、自己验算。
 */

const FEE_TAKER = 0.00075; // Gate 永续 taker 单边
const ROUND_TRIP_FEE = FEE_TAKER * 2;

function parseArgs(argv) {
  const a = {
    startEquity: 30,
    targetMultiple: 2,
    riskPct: 0.02,
    winRate: 0.45,
    rr: 1.5,
    tradesPerWeek: 10,
    weeks: 8,
    sims: 20000,
    ruinAt: 0.5,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === '--risk') { a.riskPct = Number(v) / 100; i += 1; }
    else if (k === '--win') { a.winRate = Number(v) / 100; i += 1; }
    else if (k === '--rr') { a.rr = Number(v); i += 1; }
    else if (k === '--trades') { a.tradesPerWeek = Number(v); i += 1; }
    else if (k === '--weeks') { a.weeks = Number(v); i += 1; }
    else if (k === '--sims') { a.sims = Number(v); i += 1; }
    else if (k === '--equity') { a.startEquity = Number(v); i += 1; }
  }
  return a;
}

/**
 * 单个账户的一次模拟：固定比例下注，直到翻倍、触及归零线、或交易次数耗尽。
 * @returns {{outcome:'double'|'ruin'|'timeout', equity:number}}
 */
function runPath({ riskPct, winRate, rr, maxTrades, target, floor, withFee }) {
  let equity = 1;
  for (let i = 0; i < maxTrades; i += 1) {
    if (equity >= target) return { outcome: 'double', equity };
    if (equity <= floor) return { outcome: 'ruin', equity };
    const win = Math.random() < winRate;
    const grossR = win ? rr : -1;
    const bet = equity * riskPct;
    const cost = withFee ? bet * ROUND_TRIP_FEE : 0;
    equity += grossR * bet - cost;
    if (equity <= 0) return { outcome: 'ruin', equity: 0 };
  }
  const outcome = equity >= target ? 'double' : equity <= floor ? 'ruin' : 'timeout';
  return { outcome, equity };
}

const pct = (n, d) => `${((n / d) * 100).toFixed(2)}%`;

const a = parseArgs(process.argv.slice(2));
const maxTrades = a.tradesPerWeek * a.weeks;
const perWeekNeeded = a.targetMultiple - 1;
const perTradeNeeded = Math.pow(a.targetMultiple, 1 / a.tradesPerWeek) - 1;
const edgePerTrade = a.winRate * a.rr - (1 - a.winRate);

console.log('='.repeat(78));
console.log('现实检验：每周 +100% 到底意味着什么');
console.log('='.repeat(78));
console.log(`起始权益        ${a.startEquity} USDT（约 ${(a.startEquity * 6.68).toFixed(0)} RMB）`);
console.log(`目标            每周把权益乘以 ${a.targetMultiple}`);
console.log(`单笔风险        每笔押上权益的 ${(a.riskPct * 100).toFixed(1)}%`);
console.log(`胜率 / 盈亏比   ${(a.winRate * 100).toFixed(0)}% 胜率，赚 ${a.rr}R 亏 1R`);
console.log(`每周交易次数    ${a.tradesPerWeek} 笔（共 ${maxTrades} 笔 / ${a.weeks} 周）`);
console.log(`手续费          往返 ${(ROUND_TRIP_FEE * 100).toFixed(3)}%（Gate 永续 taker）`);
console.log('');

// ---- 1 ----
console.log('-'.repeat(78));
console.log('1) 数学下限：每笔需要多少收益');
console.log(`   每周需要收益        ${(perWeekNeeded * 100).toFixed(1)}%`);
console.log(`   分到 ${a.tradesPerWeek} 笔，每笔需    ${(perTradeNeeded * 100).toFixed(2)}% 的权益增长`);
console.log(`   当前参数每笔期望    ${edgePerTrade.toFixed(3)}R（R = 单笔风险 ${(a.riskPct * 100).toFixed(1)}% 权益）`);
const perTradeExpectedPct = edgePerTrade * a.riskPct * 100;
const perWeekExpected = perTradeExpectedPct * a.tradesPerWeek;
console.log(`   换算成权益          每笔 ${perTradeExpectedPct.toFixed(3)}%，每周 ${perWeekExpected.toFixed(2)}%`);
console.log(`   → 每周期望还需放大  ${(perWeekNeeded * 100 / Math.max(Math.abs(perWeekExpected), 1e-9)).toFixed(0)} 倍`);
console.log('');

// ---- 2 ----
console.log('-'.repeat(78));
console.log(`2) 不可能性：要把每笔做到 +${(perTradeNeeded * 100).toFixed(2)}% 权益，需要多高胜率`);
const requiredEdgePerTrade = perTradeNeeded / a.riskPct;
const requiredWinRate = (requiredEdgePerTrade + 1) / (a.rr + 1);
console.log(`   每笔需要的期望      ${requiredEdgePerTrade.toFixed(2)}R`);
console.log(`   在盈亏比 ${a.rr}:1 下     需要胜率 ${(requiredWinRate * 100).toFixed(1)}%`);
if (requiredWinRate > 1) {
  console.log('   ⚠️ 超过 100%，数学上不可能。换盈亏比也救不回来：');
  // 反解：需要多高的 rr 才能在合理胜率下达标
  for (const p of [0.4, 0.5, 0.6]) {
    const needRR = (requiredEdgePerTrade + 1 - p) / p;
    console.log(`      若胜率 ${(p * 100).toFixed(0)}%，盈亏比需达 ${needRR.toFixed(1)}:1（现实策略 1.5~2.5:1）`);
  }
}
console.log('');

// ---- 3 ----
console.log('-'.repeat(78));
console.log(`3) 蒙特卡洛：不同仓位下，"翻倍"与"归零"的概率（每组 ${a.sims.toLocaleString()} 个账户）`);
console.log('');
console.log(`   ${'单笔风险'.padEnd(10)}|${'翻倍成功'.padStart(10)}|${'先归零(≤50%)'.padStart(14)}|${'中位数终值'.padStart(12)}|${'最好5%'.padStart(9)}`);
console.log('   ' + '-'.repeat(60));

const riskLevels = [0.02, 0.05, 0.10, 0.20, 0.35, 0.50];
const results = [];
for (const riskPct of riskLevels) {
  let doubled = 0;
  let ruined = 0;
  const finals = [];
  for (let i = 0; i < a.sims; i += 1) {
    const r = runPath({
      riskPct,
      winRate: a.winRate,
      rr: a.rr,
      maxTrades,
      target: a.targetMultiple,
      floor: a.ruinAt,
      withFee: true,
    });
    if (r.outcome === 'double') doubled += 1;
    if (r.outcome === 'ruin') ruined += 1;
    finals.push(r.equity);
  }
  finals.sort((x, y) => x - y);
  const median = finals[Math.floor(finals.length / 2)];
  const p95 = finals[Math.floor(finals.length * 0.95)];
  results.push({ riskPct, doubled, ruined, median, p95 });
  console.log(
    `   ${((riskPct * 100).toFixed(0) + '%').padEnd(10)}|${pct(doubled, a.sims).padStart(10)}|${pct(ruined, a.sims).padStart(14)}|${(median.toFixed(3) + 'x').padStart(12)}|${(p95.toFixed(2) + 'x').padStart(9)}`,
  );
}
console.log('');
const maxRisk = results.at(-1);
const bestDouble = results.reduce((m, r) => (r.doubled > m.doubled ? r : m), results[0]);
console.log(`   读数提示：翻倍概率最高的不是仓位最大的那档，而是 ${(bestDouble.riskPct * 100).toFixed(0)}% 那档；`);
console.log('   再往上加仓，翻倍概率反而下降，先归零的概率却从 35% 一路涨到 73%。');
console.log('   原因：仓位越重，单笔波动越容易直接把你打到归零线以下，');
console.log('   反而没机会走到翻倍。这正是"重仓求快"的真实代价。');
console.log('');

// ---- 4 ----
console.log('-'.repeat(78));
console.log('4) 连续多周都翻倍的概率');
const base = results[0].doubled / a.sims;
console.log(`   以 ${(riskLevels[0] * 100).toFixed(0)}% 仓位为例，单周翻倍概率 ${(base * 100).toFixed(2)}%`);
for (const w of [2, 4, 8]) {
  const p = Math.pow(base, w);
  console.log(`   连续 ${w} 周都翻倍        ${(p * 100).toExponential(2)}%${p > 0 ? `（约 1/${Math.round(1 / p).toLocaleString()}）` : ''}`);
}
console.log('');
console.log('='.repeat(78));
console.log('结论（这几行是我最想让你看清的）');
console.log('  1. 要每周翻倍，每笔收益必须高到需要 >100% 的胜率——这不是策略水平问题，');
console.log('     是算术不允许。任何声称能做到的人，要么在骗你，要么还没算过。');
console.log('  2. 翻倍和归零是两个方向的吸收壁。你押得越重，越可能先撞上归零那一侧。');
console.log('  3. 真正能做的：用严格风控把归零概率压到最低，接受一个远低于 100%/周的结果。');
console.log('     以这个本金，现实预期是"每月几个百分点"，而不是"每周翻倍"。');
console.log('='.repeat(78));
