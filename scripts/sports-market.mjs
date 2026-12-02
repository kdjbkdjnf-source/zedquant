#!/usr/bin/env node
/**
 * 体育/电竞预测市场：30 USDT 能做什么，以及为什么"公平赔率"不等于"能赚钱"。
 *
 * 已知真实规则（来自 Gate/Polymarket 官方文档）：
 *   - 份额价格 0.01~0.99 USDT，猜对赔 1 USDT，猜错归零
 *   - 体育/电竞 taker 费率 0.75%（50 美分价位时）
 *   - 费率公式：fee = rate × shares × price × (1 - price)
 *   - 挂单（maker）0 费率，且有返佣
 *   - 单笔最小 5 USDT
 *   - 可以在比赛期间按市价卖出
 *
 * 关键洞察：费率在 50% 概率处最高，在极端价位趋近于零。
 * 这意味着"买冷门"的手续费占比更高，"买大热门"的手续费占比更低。
 */

const FEE_RATE = 0.0075; // 0.75%
const MIN_ORDER = 5;

/** 计算一笔交易的实际成本与收益 */
function analyze({ price, shares, feeRate = FEE_RATE }) {
  const cost = shares * price;
  const fee = shares * feeRate * price * (1 - price); // Polymarket 公式
  const totalCost = cost + fee;
  const payoutIfWin = shares * 1.0;
  const profitIfWin = payoutIfWin - totalCost;
  const lossIfLose = totalCost;
  // 盈亏平衡所需的真实胜率
  const breakevenProb = lossIfLose / (profitIfWin + lossIfLose);
  // 市场隐含概率
  const impliedProb = price;
  // 有效赔率（扣费后）
  const decimalOdds = payoutIfWin / totalCost;
  return {
    price, shares, cost, fee, totalCost,
    profitIfWin, lossIfLose,
    breakevenProb, impliedProb,
    edge: impliedProb - breakevenProb, // >0 表示有优势
    decimalOdds,
  };
}

function pct(x) { return `${(x * 100).toFixed(2)}%`; }
function usd(x) { return `${x.toFixed(3)} USDT`; }

console.log('='.repeat(80));
console.log('体育/电竞预测市场：30 USDT 的可行性分析');
console.log('='.repeat(80));
console.log(`费率 ${pct(FEE_RATE)}（体育/电竞）；单笔最小 ${MIN_ORDER} USDT`);
console.log('');

// ---- 1. 不同价位下，你需要多准 ----
console.log('-'.repeat(80));
console.log('1) 核心问题：每个价位上，你至少要多准才能不亏');
console.log('-'.repeat(80));
console.log(`${'买入价'.padEnd(10)}|${'隐含概率'.padStart(10)}|${'手续费占比'.padStart(11)}|${'不亏所需胜率'.padStart(13)}|${'需要超额'.padStart(10)}`);
console.log('-'.repeat(56));

for (const price of [0.10, 0.20, 0.30, 0.40, 0.50, 0.60, 0.70, 0.80, 0.90]) {
  const shares = MIN_ORDER / price;
  const a = analyze({ price, shares });
  const feeRatio = a.fee / a.totalCost;
  console.log(
    `${price.toFixed(2).padEnd(10)}|${pct(price).padStart(10)}|${pct(feeRatio).padStart(11)}|`
    + `${pct(a.breakevenProb).padStart(13)}|${pct(a.impliedProb - a.breakevenProb).padStart(10)}`,
  );
}

console.log('');
console.log('  读法："不亏所需胜率" = 考虑到手续费后，你判断正确的概率至少要多少。');
console.log('  "需要超额" = 市场隐含概率 − 不亏胜率。正数表示市场价已经"便宜到"');
console.log('  即使你没有信息优势也可能赚钱（极罕见）；负数表示你必须比市场更准。');

// ---- 2. 30 USDT 能下几注 ----
console.log('');
console.log('-'.repeat(80));
console.log('2) 30 USDT 本金的实际配置');
console.log('-'.repeat(80));
const bankroll = 30;
console.log(`  单笔最小 ${MIN_ORDER} USDT → 最多下 ${Math.floor(bankroll / MIN_ORDER)} 注（全部押上）`);
console.log(`  若每注押 ${MIN_ORDER}，可下 ${Math.floor(bankroll / MIN_ORDER)} 注`);
console.log('');
console.log('  这意味着：30 USDT 只够下 6 注。');
console.log('  而体育赛事的胜负本身有随机性——6 注样本不足以体现任何"判断力"。');

// ---- 3. 关键：能不能靠"高胜率低价买入"赚钱 ----
console.log('');
console.log('-'.repeat(80));
console.log('3) 策略设想：买"大热门"（价格 0.85~0.95）是否更划算');
console.log('-'.repeat(80));
console.log('  逻辑：热门胜率高，且手续费随价格接近 1 而趋近于零。');
console.log('');
console.log(`${'买入价'.padEnd(9)}|${'押注额'.padStart(9)}|${'手续费'.padStart(9)}|${'赢时净赚'.padStart(10)}|${'不亏胜率'.padStart(10)}|${'市场隐含'.padStart(9)}`);
console.log('-'.repeat(58));

for (const price of [0.80, 0.85, 0.90, 0.92, 0.95]) {
  const shares = MIN_ORDER / price;
  const a = analyze({ price, shares });
  console.log(
    `${price.toFixed(2).padEnd(9)}|${usd(MIN_ORDER).padStart(9)}|${usd(a.fee).padStart(9)}|`
    + `${usd(a.profitIfWin).padStart(10)}|${pct(a.breakevenProb).padStart(10)}|${pct(price).padStart(9)}`,
  );
}

console.log('');
console.log('  关键：即使买 0.90 的大热门，赢一注只赚约 0.5 USDT，输一注亏 5.1 USDT。');
console.log('  10 注里错 1 注，就把 9 注的利润全部吐回去。');

// ---- 4. 期望值模拟 ----
console.log('');
console.log('-'.repeat(80));
console.log('4) 期望值：假设你的判断和"真实概率"完全一致（无信息优势）');
console.log('-'.repeat(80));
console.log(`${'买入价'.padEnd(9)}|${'真实胜率'.padStart(10)}|${'每注期望'.padStart(10)}|${'下6注期望'.padStart(11)}|${'结论'.padStart(8)}`);
console.log('-'.repeat(52));

for (const price of [0.20, 0.35, 0.50, 0.65, 0.80, 0.90]) {
  const shares = MIN_ORDER / price;
  const a = analyze({ price, shares });
  // 期望 = 真实胜率 × 赢利 - (1-真实胜率) × 亏损
  // 当真实胜率 = 隐含概率（无优势）时：
  const ev = price * a.profitIfWin - (1 - price) * a.lossIfLose;
  console.log(
    `${price.toFixed(2).padEnd(9)}|${pct(price).padStart(10)}|${usd(ev).padStart(10)}|`
    + `${usd(ev * 6).padStart(11)}|${(ev < 0 ? '负期望' : '正期望').padStart(8)}`,
  );
}

console.log('');
console.log('  结论：没有信息优势时，每注期望都是负的——负的正好是手续费。');
console.log('  这就是"公平赔率"的真相：公平指的是赔率，不包括手续费。');

// ---- 5. 需要的超额胜率 ----
console.log('');
console.log('-'.repeat(80));
console.log('5) 要在体育市场盈利，你需要比市场准多少');
console.log('-'.repeat(80));
for (const price of [0.30, 0.50, 0.70]) {
  const shares = 100 / price;
  const a = analyze({ price, shares });
  const needEdge = a.breakevenProb - price;
  console.log(`  在 ${price.toFixed(2)} 价位买入：市场认为 ${pct(price)}，你需要真实胜率达到 ${pct(a.breakevenProb)}`);
  console.log(`    高出 ${(needEdge * 100).toFixed(2)} 个百分点才有正期望`);
}
console.log('');
console.log('  0.75% 的手续费，需要大约 0.4~0.8 个百分点的超额判断力来覆盖。');
console.log('  这比加密市场（1.8% 费率，需要 1~2 个百分点）低，但仍然需要真实的优势。');
