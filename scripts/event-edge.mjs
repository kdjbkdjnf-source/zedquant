#!/usr/bin/env node
/**
 * 事件类产品的赔率分析：
 *   1. Gate 期权（公开 API，可直接下单）
 *   2. Gate 事件合约 / 预测市场（需要账户鉴权，这里给出决策框架）
 *
 * 目的：把"每周翻倍"换成可检验的赔率问题——
 *   要让 30 USDT 一周变 60 USDT，你必须在 24 次连续全胜，
 *   或找到胜率高于赔率所隐含概率的赌注。这个工具就是用来找后者的。
 *
 * 用法: node scripts/event-edge.mjs [标的] [权益USDT]
 */
import { gate } from '../src/gate.mjs';
import { fetchOptionChain, optionPayoff, scenarioTable, payoffAtExpiry, probITM } from '../src/options.mjs';

const underlying = (process.argv[2] || 'BTC_USDT').toUpperCase();
const equity = Number(process.argv[3] || 30);

const pct = (x) => `${(x * 100).toFixed(2)}%`;
const usd = (x) => `${x.toFixed(2)} USDT`;

async function main() {
  console.log('='.repeat(80));
  console.log(`事件类产品赔率分析：${underlying} | 权益 ${equity} USDT`);
  console.log('='.repeat(80));

  const chain = await fetchOptionChain(gate, underlying);
  if (!chain.length) {
    console.log('没有可用的期权合约。');
    return;
  }
  const spot = chain[0].spot;
  console.log(`标的指数价 ${spot} | 合约数 ${chain.length}`);

  const expiries = [...new Set(chain.map((c) => c.expiry))].sort((a, b) => a - b);
  console.log(`\n可用到期日：${expiries.slice(0, 5).map((e) => `${new Date(e * 1000).toISOString().slice(0, 10)}`).join(' | ')}`);

  // 用最近一个到期日（日内/次日）
  const target = expiries[0];
  const grp = chain.filter((c) => c.expiry === target);
  console.log(`\n${'-'.repeat(80)}`);
  console.log(`最近到期：${new Date(target * 1000).toISOString().replace('T', ' ').slice(0, 16)} UTC（${grp[0].daysToExpiry.toFixed(2)} 天）`);
  console.log('-'.repeat(80));

  // 寻找"小成本、高赔率"的合约：成本 <= 权益 5%，且隐含波动率可解
  const affordable = grp.filter((c) => c.askCost > 0 && c.askCost <= equity * 0.15 && c.iv !== null);
  if (!affordable.length) {
    console.log(`在这个到期日上，没有成本 ≤ ${usd(equity * 0.15)} 的可买合约。`);
  } else {
    affordable.sort((a, b) => Math.abs(a.strike / spot - 1) - Math.abs(b.strike / spot - 1));
    console.log(`\n可选合约（成本 ≤ 权益 15% 即 ${usd(equity * 0.15)}），按距现价远近排序：`);
    console.log(`${'合约'.padEnd(28)}|${'方向'.padStart(4)}|${'距现价'.padStart(8)}|${'成本/张'.padStart(10)}|${'IV'.padStart(8)}|${'市场隐含ITM'.padStart(12)}`);
    console.log('-'.repeat(88));
    for (const c of affordable.slice(0, 12)) {
      console.log(
        `${c.name.padEnd(28)}|${(c.isCall ? '看涨' : '看跌').padStart(4)}|${pct(c.strike / spot - 1).padStart(8)}|`
        + `${usd(c.askCost).padStart(10)}|${(c.iv * 100).toFixed(1).padStart(7)}%|${pct(probITM({ S: spot, K: c.strike, T: c.T, sigma: c.iv, isCall: c.isCall })).padStart(12)}`,
      );
    }
  }

  // 重点：便宜彩票的赔率结构
  console.log(`\n${'-'.repeat(80)}`);
  console.log('重点分析：小成本「彩票」型合约（虚值 2%~8%，权利金便宜）');
  console.log('-'.repeat(80));

  // 彩票 = 虚值 + 成本低。平值合约成本高、杠杆小，不符合"小博大"。
  const lottery = grp
    .filter((c) => c.askCost > 0 && c.askCost <= equity * 0.10 && c.iv !== null)
    .filter((c) => {
      const dist = c.isCall ? c.strike / spot - 1 : 1 - c.strike / spot;
      return dist > 0.02 && dist < 0.08;
    })
    .sort((a, b) => a.askCost - b.askCost);

  if (!lottery.length) {
    console.log(`这个到期日上，虚值 2%~8% 的合约里没有成本 ≤ ${usd(equity * 0.10)} 的。`);
    console.log('（说明短周期期权的彩票非常便宜，但也意味着市场认为它几乎不可能发生。）');
  } else {
    const pick = lottery[0];
    const n = Math.max(1, Math.floor(equity / pick.askCost));
    console.log(`选取：${pick.name}`);
    console.log(`  成本/张       ${usd(pick.askCost)}   → ${equity} USDT 最多买 ${n} 张`);
    console.log(`  标的现价      ${spot}`);
    console.log(`  行权价        ${pick.strike}（${pick.isCall ? '看涨' : '看跌'}，距现价 ${pct(pick.strike / spot - 1)}）`);
    console.log(`  到期          ${new Date(pick.expiry * 1000).toISOString().slice(0, 16)} UTC`);
    console.log(`  隐含波动率    ${(pick.iv * 100).toFixed(1)}%`);

    const po = optionPayoff({ option: pick, contracts: n, spot });
    console.log(`  总成本        ${usd(po.cost)}（这就是最大亏损）`);
    console.log(`  名义敞口      ${usd(po.notional)}`);
    console.log(`  盈亏平衡价    ${po.breakeven.toFixed(0)}（到期需移动 ${po.requiredMovePct.toFixed(2)}%）`);
    console.log(`  市场隐含概率  到期变为实值 ${pct(po.pITM)}（这是市场认为的概率）`);
    console.log(`  注意：短周期虚值期权的 IV 曲线很陡，报价可能失真，实盘前必须核对盘口`);

    console.log(`\n  到期情景（买 ${n} 张，总成本 ${usd(po.cost)}）：`);
    console.log(`  ${'标的涨跌'.padEnd(10)}|${'到期价'.padStart(10)}|${'净盈亏'.padStart(12)}|${'回本倍数'.padStart(10)}`);
    console.log('  ' + '-'.repeat(48));
    for (const s of scenarioTable(pick, spot, n)) {
      console.log(`  ${pct(s.move).padEnd(10)}|${s.spot.toFixed(0).padStart(10)}|${usd(s.pnl).padStart(12)}|${(s.multiple).toFixed(2).padStart(9)}x`);
    }

    // 达到每周翻倍所需的准确率
    console.log(`\n${'-'.repeat(80)}`);
    console.log('要达到每周翻倍的数学要求');
    console.log('-'.repeat(80));
    const cost = po.cost;
    // 方向化：看涨靠上涨获利，看跌靠下跌获利
    const fav = (m) => (pick.isCall ? spot * (1 + m) : spot * (1 - m));
    const dirWord = pick.isCall ? '涨' : '跌';
    console.log(`  若把 ${usd(equity)} 全部押在这种合约上：`);
    console.log(`    不利情形：-${usd(cost)}（100% 损失）`);
    const winPnl = payoffAtExpiry(pick, n, fav(0.05));
    const winPnl10 = payoffAtExpiry(pick, n, fav(0.10));
    const b = (winPnl + cost) / cost;
    console.log(`    若到期${dirWord} 5%：${usd(winPnl)}，回收 ${b.toFixed(2)}x`);
    console.log(`    若到期${dirWord} 10%：${usd(winPnl10)}，回收 ${((winPnl10 + cost) / cost).toFixed(2)}x`);
    console.log(`  要每周翻倍（2x），在「赢 ${b.toFixed(2)}x / 输 1x」的赔率下：`);
    if (b <= 1) {
      console.log(`    ⚠️ 即使${dirWord} 5% 也无法回本，这笔赌注在任何胜率下都是负期望。`);
      console.log('    说明这张合约的定价对买方极不利（时间价值太高或盘口太宽），直接放弃。');
    } else {
      const requiredHit = 1 / b;
      console.log(`    盈亏平衡所需胜率 = 1/${b.toFixed(2)} = ${pct(requiredHit)}`);
      console.log(`    而市场给出的隐含概率只有 ${pct(po.pITM)}`);
      if (po.pITM < requiredHit) {
        console.log(`    ⚠️ 真实胜率必须比市场隐含概率高 ${(requiredHit / Math.max(po.pITM, 1e-9)).toFixed(1)} 倍，才只是不亏；`);
        console.log('       市场定价本就无偏，这个空间通常不存在。');
      }
    }
  }

  console.log(`\n${'='.repeat(80)}`);
  console.log('关于「事件合约 / 预测市场」');
  console.log('='.repeat(80));
  console.log('  Gate 的事件合约（5/15/60/240 分钟涨跌）和预测市场（Polymarket 集成）');
  console.log('  都用 /prediction/* 接口，需要账户鉴权才能读写，本机未配置 key 所以只能推理结构：');
  console.log('  · 每份份额价格 0.01~0.99 USDT，猜对赔 1 USDT，猜错归零');
  console.log('  · 无杠杆、无强平，最大亏损 = 投入本金');
  console.log('  · 5 分钟周期每天有几百次机会，但也意味着每天几百次负期望抽样');
  console.log('  · 平台通常收 1~5% 抽水，等价于把赔率从 1:1 降到约 0.95:1');
  console.log('  结论：在 0.95:1 的赔率下，要每周翻倍需要连续 24 次全胜（约 3.2e-25 概率）。');
  console.log('  这类产品适合「小注博波动」，不适合「稳定翻倍」。');
}

main().catch((e) => { console.error('分析失败:', e.message); process.exit(1); });
