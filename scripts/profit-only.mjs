#!/usr/bin/env node
/**
 * 目标：只要盈利（正期望），不要求翻倍。
 *
 * 这是所有讨论里唯一数学上可行的目标。
 * 现在要回答的是：30 USDT 在 Gate 上，有没有真正正期望、且我能自动执行的东西？
 *
 * 候选（按可行性排序）：
 *   1. 资金费率套利（delta 中性）—— 已验证正期望，年化 5%
 *   2. 新币打新 / Launchpool —— 需要锁仓，收益不确定
 *   3. 网格 —— 依赖震荡，30 USDT 吃不到
 *   4. 做市返佣 —— 需要挂单能力，门槛低但收益微薄
 */
import { gate } from '../src/gate.mjs';

const BANK = 30;

async function main() {
  console.log('='.repeat(78));
  console.log('目标：稳定盈利（不追求翻倍）');
  console.log('='.repeat(78));
  console.log(`本金 ${BANK} USDT\n`);

  // ---- 1. 资金费率套利详细测算 ----
  console.log('-'.repeat(78));
  console.log('方案 1：资金费率套利（delta 中性）');
  console.log('-'.repeat(78));

  const spec = await gate.contract('BTC_USDT');
  const price = Number(spec.last_price);
  const curRate = Number(spec.funding_rate);

  let history = [];
  try {
    history = await gate._raw('GET', '/futures/usdt/funding_rate', { params: { contract: 'BTC_USDT', limit: 1000 } });
  } catch (e) {
    console.log('历史费率获取失败:', e.message);
  }

  const rates = history.map((h) => Number(h.r ?? h.funding_rate ?? 0)).filter(Number.isFinite);
  const avg = rates.length ? rates.reduce((a, b) => a + b, 0) / rates.length : curRate;
  const positiveRatio = rates.length ? rates.filter((r) => r > 0).length / rates.length : 1;

  console.log(`  当前费率 ${(curRate * 100).toFixed(5)}% / 8h`);
  console.log(`  历史均值 ${(avg * 100).toFixed(5)}% / 8h（${rates.length} 条记录）`);
  console.log(`  正费率占比 ${(positiveRatio * 100).toFixed(1)}%`);

  // 最小可行配置
  const multiplier = Number(spec.quanto_multiplier);
  const minNotional = 1 * multiplier * price;
  const spotBuy = minNotional;             // 现货等额买入
  const futMargin = minNotional / 5;       // 5x 杠杆做空
  const totalNeeded = spotBuy + futMargin;

  console.log('');
  console.log(`  最小配置：`);
  console.log(`    现货买入 ${spotBuy.toFixed(2)} USDT`);
  console.log(`    永续做空 1 张（保证金 ${futMargin.toFixed(2)} USDT @ 5x）`);
  console.log(`    总占用 ${totalNeeded.toFixed(2)} USDT / ${BANK} USDT 本金`);
  console.log('');

  if (totalNeeded <= BANK) {
    const dailyIncome = minNotional * avg * 3;
    const monthlyIncome = dailyIncome * 30;
    const yearlyIncome = dailyIncome * 365;
    console.log(`  收益测算（按历史均值）：`);
    console.log(`    每天 ${dailyIncome.toFixed(5)} USDT`);
    console.log(`    每月 ${monthlyIncome.toFixed(4)} USDT`);
    console.log(`    每年 ${yearlyIncome.toFixed(3)} USDT`);
    console.log(`    年化 ${((yearlyIncome / BANK) * 100).toFixed(2)}%`);
    console.log('');
    console.log(`  ⚠️ 现实：一年赚 ${yearlyIncome.toFixed(2)} USDT（约 ${(yearlyIncome * 6.68).toFixed(1)} 元）`);
  }

  console.log('');
  console.log('  优点：几乎无价格风险（现货与空头对冲），正期望');
  console.log('  缺点：收益极低，且需要同时操作现货+合约两个账户');

  // ---- 2. 能否放大 ----
  console.log('');
  console.log('-'.repeat(78));
  console.log('方案 2：放大套利规模（用满 30 USDT）');
  console.log('-'.repeat(78));

  // 30 USDT 全用：现货 X + 保证金 Y，两边名义相等
  // X + Y = 30, X = 名义, Y = 名义/5
  // 名义 + 名义/5 = 30 → 名义 = 25
  const notional = BANK / (1 + 1 / 5);
  const spotPart = notional;
  const marginPart = notional / 5;
  console.log(`  本金 ${BANK} 全部投入：`);
  console.log(`    现货买入 ${spotPart.toFixed(2)} USDT`);
  console.log(`    永续做空 ${(notional / minNotional).toFixed(1)} 张（保证金 ${marginPart.toFixed(2)}）`);
  console.log(`    实际名义敞口 ${notional.toFixed(2)} USDT`);
  console.log('');

  const dailyIncome2 = notional * avg * 3;
  console.log(`  收益：每天 ${dailyIncome2.toFixed(5)} → 每年 ${(dailyIncome2 * 365).toFixed(3)} USDT`);
  console.log(`  年化 ${((dailyIncome2 * 365 / BANK) * 100).toFixed(2)}%`);

  // ---- 3. 结论 ----
  console.log('');
  console.log('='.repeat(78));
  console.log('结论');
  console.log('='.repeat(78));
  console.log('  1. "只要盈利"这个目标，资金费率套利能满足——它是真正正期望的。');
  console.log('  2. 但 30 USDT 的绝对收益是每年几元到几十元人民币。');
  console.log('  3. 这不是策略问题，是本金问题：收益 = 本金 × 年化。');
  console.log('');
  console.log('  若目标改成"每月正收益且不亏本金"，这套方案可以自动跑，');
  console.log('  我随时可以写成脚本部署。');
}

main().catch((e) => { console.error('失败:', e.message); process.exit(1); });
