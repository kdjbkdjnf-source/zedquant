#!/usr/bin/env node
/**
 * 服务器能做的策略：资金费率套利（delta 中性）。
 *
 * 原理：
 *   永续合约每 8 小时结算一次资金费。
 *   费率为正 → 多头付钱给空头 → 你可以「现货买入 + 永续做空」收钱
 *   费率为负 → 空头付钱给多头 → 可以「现货做空 + 永续做多」（需借币，门槛高）
 *
 * 因为是 delta 中性（现货多头抵消永续空头），价格涨跌基本不影响权益，
 * 收益来源是资金费本身。这是真正的低风险正期望策略。
 *
 * 但它有两个硬性要求：
 *   1. 需要现货 + 合约两边同时持仓 → 资金要分两份
 *   2. 收益极低（年化通常 5~20%），且需要 7×24 小时运行（这正是服务器的价值）
 *
 * 本脚本用真实资金费率历史评估：30 USDT 能不能做，年化多少。
 */
import { fetchHistory } from '../src/backtest.mjs';
import { gate } from '../src/gate.mjs';

const SYMBOL = 'BTC_USDT';

/**
 * 拉取历史资金费率。Gate 的 /futures/{settle}/funding_rate 返回历史记录。
 */
async function fetchFundingHistory(contract, limit = 1000) {
  const data = await gate._raw('GET', `/futures/${gate.settle ?? 'usdt'}/funding_rate`, {
    params: { contract, limit },
  });
  return Array.isArray(data) ? data : [];
}

async function main() {
  console.log('='.repeat(80));
  console.log('资金费率套利：服务器能做、且期望为正的策略');
  console.log('='.repeat(80));

  const spec = await gate.contract(SYMBOL);
  const price = Number(spec.last_price);
  const curRate = Number(spec.funding_rate);

  console.log(`标的 ${SYMBOL} | 现价 ${price}`);
  console.log(`当前资金费率 ${(curRate * 100).toFixed(5)}% / ${8} 小时`);
  console.log(`年化（若维持）${(curRate * 3 * 365 * 100).toFixed(2)}%`);
  console.log('');

  // 拉历史资金费率
  let history = [];
  try {
    history = await fetchFundingHistory(SYMBOL, 1000);
    console.log(`历史资金费率记录：${history.length} 条`);
  } catch (e) {
    console.log(`历史费率获取失败: ${e.message}`);
  }

  if (history.length > 0) {
    const rates = history.map((h) => Number(h.r ?? h.funding_rate ?? 0)).filter((x) => Number.isFinite(x));
    const positive = rates.filter((r) => r > 0).length;
    const avg = rates.reduce((a, b) => a + b, 0) / rates.length;
    console.log(`  正费率占比 ${((positive / rates.length) * 100).toFixed(1)}%`);
    console.log(`  平均费率 ${(avg * 100).toFixed(5)}%（每 8 小时）`);
    console.log(`  年化 ${(avg * 3 * 365 * 100).toFixed(2)}%`);
    console.log(`  费率范围 ${(Math.min(...rates) * 100).toFixed(4)}% ~ ${(Math.max(...rates) * 100).toFixed(4)}%`);
    console.log('');
  }

  // ---- 30 USDT 的可行性 ----
  console.log('-'.repeat(80));
  console.log('30 USDT 做资金费率套利的现实约束');
  console.log('-'.repeat(80));

  const spotMin = 3; // 现货最小下单 3 USDT
  const futMinNotional = 1 * Number(spec.quanto_multiplier) * price; // 1 张的名义

  console.log(`  现货最小下单：${spotMin} USDT`);
  console.log(`  永续最小 1 张：${futMinNotional.toFixed(2)} USDT 名义`);
  console.log('');
  console.log('  Delta 中性需要两边金额相等：');
  console.log(`    现货买入 ≈ 永续做空名义`);
  console.log(`    若永续开 1 张（${futMinNotional.toFixed(2)}），现货也要买 ${futMinNotional.toFixed(2)}`);
  console.log(`    总占用 ≈ ${(futMinNotional * 2).toFixed(2)} USDT`);
  console.log('');

  // 若用 1 张 + 等额现货
  const pairSize = futMinNotional;
  const marginNeeded = pairSize / 5; // 假设 5x 杠杆，逐仓保证金
  const total = pairSize + marginNeeded;
  console.log(`  更省的做法：永续用杠杆降低保证金占用`);
  console.log(`    现货 ${pairSize.toFixed(2)} + 永续保证金 ${marginNeeded.toFixed(2)}（5x）= ${total.toFixed(2)} USDT`);

  if (history.length > 0) {
    const rates = history.map((h) => Number(h.r ?? h.funding_rate ?? 0));
    const avg = rates.reduce((a, b) => a + b, 0) / rates.length;
    // 收益 = 名义 × 平均费率 × 每天3次 × 天数
    const dailyIncome = pairSize * avg * 3;
    const monthlyIncome = dailyIncome * 30;
    console.log('');
    console.log(`  按平均费率 ${(avg * 100).toFixed(5)}% 计算：`);
    console.log(`    每天收 ${dailyIncome.toFixed(4)} USDT`);
    console.log(`    每月收 ${monthlyIncome.toFixed(3)} USDT`);
    console.log(`    相对 30 USDT 本金，月化 ${((monthlyIncome / 30) * 100).toFixed(2)}%`);
  }

  console.log('');
  console.log('='.repeat(80));
  console.log('结论');
  console.log('='.repeat(80));
  console.log('  资金费率套利是真实的、正期望的、服务器适合做的策略。');
  console.log('  但 30 USDT 本金下，每月收益只有几分钱。');
  console.log('  它的价值在于：本金越大收益越大，且几乎不承担价格风险。');
}

main().catch((e) => { console.error('失败:', e.message); process.exit(1); });
