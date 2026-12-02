/**
 * 资金可行性检查：在真实交易所规格下，给定本金能做什么、不能做什么。
 *
 * 这是本项目"防止自欺"的核心工具。200 RMB ≈ 28 USDT 的账户，
 * 绝大部分标的和策略在数学上就是不可行的，必须先算清楚再谈策略。
 */
import { config } from './config.mjs';
import { gate } from './gate.mjs';

const FX_USD_CNY = Number(process.env.FX_USD_CNY || 6.68);

/** 把人民币换算成 USDT（近似 1 USDT ≈ 1 USD）。 */
export const cnyToUsdt = (cny) => cny / FX_USD_CNY;

/**
 * 计算给定标的的最小可行规模。
 * @param {object} spec Gate 合约规格
 * @returns 合约张数、最小名义价值、在给定权益下的最小杠杆
 */
export function minOrderInfo(spec, price) {
  const multiplier = Number(spec.quanto_multiplier);
  const minSize = Number(spec.order_size_min) || 1;
  const minNotional = minSize * multiplier * price;
  return { multiplier, minSize, minNotional };
}

/** 现货最小下单检查。 */
export function spotMinInfo(pair, price) {
  const minQuote = Number(pair.min_quote_amount);
  return { minQuote, minNotional: minQuote };
}

/**
 * 对一个权益水平，评估某个合约能否承载"风险 1%"的标准仓位。
 * 关键结论：最小名义价值 / 权益 = 你能做到的最小杠杆。
 * 如果这个数已经超过风控上限，说明该标的对当前本金不可交易。
 */
export function assessContract({ equity, spec, price, riskPerTradePct, maxLeverage, realisticStopPct = 1.5 }) {
  const { minNotional, minSize } = minOrderInfo(spec, price);
  const minLeverage = minNotional / equity;
  const riskAmount = equity * riskPerTradePct;
  // 用"最小 1 张"建仓时，价格反向多少百分比就会吃满单笔风险预算。
  const stopOutPctIfMinSize = minNotional > 0 ? (riskAmount / minNotional) * 100 : 0;
  // 可交易判据：最小仓位所需的止损距离，不能小于标的一根 K 线的合理波动。
  // 止损放得比波动还近，等于必然被打掉——这比杠杆超限更致命。
  const tradable = minLeverage <= maxLeverage && stopOutPctIfMinSize >= realisticStopPct;
  return {
    equity,
    price,
    minNotional,
    minSize,
    minLeverage,
    riskAmount,
    realisticStopPct,
    stopOutPctIfMinSize,
    tradable,
  };
}

export function formatAssess(name, a, leverageMax, riskPct) {
  const lines = [];
  lines.push(`标的 ${name}`);
  lines.push(`  价格            ${a.price.toLocaleString(undefined, { maximumFractionDigits: 4 })}`);
  lines.push(`  最小 1 张名义   ${a.minNotional.toFixed(2)} USDT  → 占用杠杆 ${a.minLeverage.toFixed(2)}x（交易所上限 ${leverageMax}x）`);
  lines.push(`  单笔风险预算    ${a.riskAmount.toFixed(3)} USDT（${(riskPct * 100).toFixed(1)}%）`);
  lines.push(
    `  只能放在        ${a.stopOutPctIfMinSize.toFixed(2)}% 处止损`
    + `—— 想只亏 ${(riskPct * 100).toFixed(1)}%，价格反向超过这个数就爆掉预算`,
  );
  return lines.join('\n');
}

/** CLI：打印给定本金下的可行性矩阵。 */
export async function runDoctor({ cny = 200 } = {}) {
  const equity = cnyToUsdt(cny);
  const { riskPerTradePct, maxLeverage } = config.risk;
  console.log('='.repeat(72));
  console.log(`本金 ${cny} RMB ≈ ${equity.toFixed(2)} USDT（按 1 USD = ${FX_USD_CNY} CNY）`);
  console.log(`单笔风险 ${(riskPerTradePct * 100).toFixed(1)}%，风控杠杆上限 ${maxLeverage}x`);
  console.log('='.repeat(72));

  const symbols = ['BTC_USDT', 'ETH_USDT', 'SOL_USDT', 'DOGE_USDT', 'XRP_USDT'];
  const results = [];
  for (const symbol of symbols) {
    try {
      const spec = await gate.contract(symbol);
      const price = Number(spec.last_price);
      const a = assessContract({ equity, spec, price, riskPerTradePct, maxLeverage });
      console.log('\n' + formatAssess(`${symbol} 永续`, a, spec.leverage_max, riskPerTradePct));
      const verdict = a.tradable
        ? '✅ 可以交易（止损距离尚在合理区间）'
        : a.minLeverage > maxLeverage
          ? '❌ 1 张都开不起（超出风控杠杆上限）'
          : `❌ 不可交易：止损被迫放在 ${a.stopOutPctIfMinSize.toFixed(2)}%，比正常波动还近，必然被扫损`;
      console.log(`  结论            ${verdict}`);
      results.push({ symbol, ...a, verdict });
    } catch (err) {
      console.log(`\n${symbol}: 获取规格失败 ${err.message}`);
    }
  }

  console.log('\n' + '-'.repeat(72));
  console.log('手续费对比（决定小资金能不能活）');
  for (const symbol of ['BTC_USDT', 'SOL_USDT']) {
    try {
      const spec = await gate.contract(symbol);
      const taker = Number(spec.taker_fee_rate) * 100;
      const maker = Number(spec.maker_fee_rate) * 100;
      console.log(`  ${symbol} 永续: taker ${taker.toFixed(3)}% / maker ${maker.toFixed(3)}%  → 开平往返成本 ≈ ${(taker * 2).toFixed(3)}%`);
    } catch { /* 忽略 */ }
  }
  try {
    const pair = await gate.spotPair('SOL_USDT');
    console.log(`  SOL_USDT 现货: ${Number(pair.fee).toFixed(3)}% 单边 → 往返 ≈ ${(Number(pair.fee) * 2).toFixed(3)}%`);
  } catch { /* 忽略 */ }

  console.log('\n' + '-'.repeat(72));
  console.log('核心结论');
  const viable = results.filter((r) => r.tradable);
  if (viable.length === 0) {
    console.log('  在"单笔风险 1%、单次只亏 1%"的前提下，这个本金做不了任何一个主流标的：');
    console.log('  交易所的最小下单量已经把风险预算撑爆了。想继续，就必须放宽单笔风险，');
    console.log('  而那意味着更快的亏损速度——这正是资金归零的机制。');
  } else {
    console.log('  可交易标的: ' + viable.map((v) => `${v.symbol}(止损 ${v.stopOutPctIfMinSize.toFixed(2)}%)`).join(', '));
  }
  console.log('');
  console.log(`  200 RMB = ${equity.toFixed(2)} USDT。每周翻倍的前提是每周 +100%，`);
  console.log('  在 0.15% 往返手续费下，这需要每周稳定赚到本金的 100% —— 详见 reports/ 里的回测。');
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}`) {
  runDoctor({ cny: Number(process.argv[2] || 200) }).catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
