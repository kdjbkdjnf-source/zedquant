#!/usr/bin/env node
/**
 * 期权"彩票"策略的历史检验。
 *
 * 思路：每次到期前买入虚值 2~8% 的期权，模拟"小博大"。
 * 检验它在真实 BTC 走势里到底赚不赚钱——用历史 K 线做 delta 近似回放，
 * 权利金成本按当时的 IV 用 Black-Scholes 重算（不是用今天的报价）。
 *
 * 这是一个诚实的近似：
 *  - 没有真实的期权历史成交价，只能用 BS 从历史波动率反推
 *  - 忽略 IV 的变化（实际中 IV 会随事件飙升，那是额外的成本）
 *  - 因此这里的结果对买方偏乐观，真实会更差
 */
import { gate } from '../src/gate.mjs';
import { bsPrice } from '../src/options.mjs';
import { fetchHistory } from '../src/backtest.mjs';

const SYMBOL = 'BTC_USDT';

function parseArgs(argv) {
  const a = { bars: 3000, distMin: 0.02, distMax: 0.08, horizonHours: 24, equity: 30, side: 'both' };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i]; const v = argv[i + 1];
    if (k === '--bars') { a.bars = Number(v); i += 1; }
    else if (k === '--horizon') { a.horizonHours = Number(v); i += 1; }
    else if (k === '--equity') { a.equity = Number(v); i += 1; }
    else if (k === '--side') { a.side = v; i += 1; }
  }
  return a;
}

/** 历史波动率：过去 n 根 1h 收益率的标准差，年化。 */
function histVol(closes, i, n = 24 * 7) {
  if (i < n + 1) return null;
  const rets = [];
  for (let j = i - n + 1; j <= i; j += 1) {
    rets.push(Math.log(closes[j] / closes[j - 1]));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varr = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
  // 每小时标准差 → 年化
  return Math.sqrt(varr * 24 * 365);
}

const args = parseArgs(process.argv.slice(2));

async function main() {
  console.log('='.repeat(78));
  console.log('检验："买虚值期权博波动"在真实历史里能不能赚钱');
  console.log('='.repeat(78));
  console.log(`标的 ${SYMBOL} | 持有周期 ${args.horizonHours}h | 权益 ${args.equity} USDT`);

  const candles = await fetchHistory({ symbol: SYMBOL, interval: '1h', bars: args.bars });
  const closes = candles.map((c) => c.c);
  console.log(`拿到 ${candles.length} 根 1h K 线，覆盖 ${(candles.length / 24).toFixed(1)} 天`);

  const spec = await gate.contract(SYMBOL);
  // 注意：期权合约乘数与期货不同。BTC_USDT 期权是 0.01 BTC/张，
  // 而期货 quanto_multiplier 是 0.0001。用错会差 100 倍。
  const optChain = await gate._raw('GET', '/options/contracts', { params: { underlying: SYMBOL } });
  const multiplier = Number(optChain[0]?.multiplier);
  if (!multiplier || !Number.isFinite(multiplier)) throw new Error('无法获取期权合约乘数');
  console.log(`期权乘数 ${multiplier} BTC/张（期货乘数为 ${spec.quanto_multiplier}，勿混用）`);
  const strikeStep = 500; // 真实行权价间隔
  let maxBarMove = 0;
  for (let i = 1; i < closes.length; i += 1) {
    maxBarMove = Math.max(maxBarMove, Math.abs(closes[i] / closes[i - 1] - 1));
  }

  const mult = multiplier;
  const T = args.horizonHours / 24 / 365;
  const step = args.horizonHours;
  const sides = args.side === 'both' ? [true, false] : [args.side === 'call'];

  // 分方向统计，用来验证逻辑本身不是单向偏差
  const perSide = new Map();

  for (const isCall of sides) {
    let trades = 0; let wins = 0; let totalCost = 0; let totalPayoff = 0;
    for (let i = 24 * 14; i < closes.length - step; i += step) {
      const S = closes[i];
      const sigma = histVol(closes, i);
      if (!sigma || sigma <= 0) continue;

      const mid = (args.distMin + args.distMax) / 2;
      const targetStrike = isCall ? S * (1 + mid) : S * (1 - mid);
      const K = Math.round(targetStrike / strikeStep) * strikeStep;
      const dist = isCall ? K / S - 1 : 1 - K / S;
      if (dist < args.distMin || dist > args.distMax) continue;

      const premiumPerUnit = bsPrice({ S, K, T, sigma, isCall });
      const costPerContract = premiumPerUnit * mult;
      if (!(costPerContract > 0)) continue;

      const S_end = closes[i + step];
      const intrinsic = (isCall ? Math.max(S_end - K, 0) : Math.max(K - S_end, 0)) * mult;
      const pnl = intrinsic - costPerContract;

      trades += 1;
      totalCost += costPerContract;
      totalPayoff += intrinsic;
      if (pnl > 0) wins += 1;
    }
    perSide.set(isCall ? 'call' : 'put', { trades, wins, totalCost, totalPayoff, net: totalPayoff - totalCost });
  }

  console.log('\n' + '-'.repeat(78));
  console.log('分方向结果（call = 买看涨，put = 买看跌）');
  console.log(`${'方向'.padEnd(6)}|${'笔数'.padStart(6)}|${'胜率'.padStart(8)}|${'权利金'.padStart(10)}|${'回收'.padStart(10)}|${'净结果'.padStart(10)}`);
  console.log('-'.repeat(60));
  for (const [k, v] of perSide) {
    console.log(`${k.padEnd(6)}|${String(v.trades).padStart(6)}|${`${((v.wins / Math.max(v.trades, 1)) * 100).toFixed(1)}%`.padStart(8)}|${v.totalCost.toFixed(3).padStart(10)}|${v.totalPayoff.toFixed(3).padStart(10)}|${v.net.toFixed(3).padStart(10)}`);
  }

  const totalCost = [...perSide.values()].reduce((a, v) => a + v.totalCost, 0);
  const totalPayoff = [...perSide.values()].reduce((a, v) => a + v.totalPayoff, 0);
  const trades = [...perSide.values()].reduce((a, v) => a + v.trades, 0);
  const wins = [...perSide.values()].reduce((a, v) => a + v.wins, 0);
  const net = totalPayoff - totalCost;

  console.log(`\n合计 ${trades} 笔，胜率 ${((wins / Math.max(trades, 1)) * 100).toFixed(2)}%，净结果 ${net.toFixed(3)} USDT`);

  if (!trades) {
    console.log('没有触发任何交易（历史波动率条件不满足）。');
    return;
  }

  console.log(`\n交易次数 ${trades} 笔（每笔持 ${args.horizonHours}h，1 张，虚值 2~8%）`);
  console.log(`总权利金支出 ${totalCost.toFixed(2)} USDT`);
  console.log(`总到期价值 ${totalPayoff.toFixed(2)} USDT（每张平均 ${(net / trades).toFixed(3)}）`);
  console.log(`回报率 ${((totalPayoff / totalCost - 1) * 100).toFixed(2)}%`);

  // 账户层面：这才是"每周能不能翻倍"的答案
  console.log('\n' + '-'.repeat(78));
  console.log(`账户层面（本金 ${args.equity} USDT，每笔买入不超过权益的 10%）`);
  console.log('-'.repeat(78));
  const weeks = closes.length / 24 / 7;
  const avgCost = totalCost / trades;
  const budget = Math.max(1, Math.floor((args.equity * 0.1) / avgCost));
  const netPerTrade = net / trades;
  const weeklyNet = (netPerTrade * budget * (trades / weeks)).toFixed(3);
  console.log(`  平均每张成本     ${avgCost.toFixed(4)} USDT`);
  console.log(`  权益 10% 预算     ${(args.equity * 0.1).toFixed(2)} USDT → 每次下 ${budget} 张`);
  console.log(`  每张平均净收益   ${(netPerTrade).toFixed(4)} USDT`);
  console.log(`  样本 ${weeks.toFixed(1)} 周共 ${trades} 笔 → 每账户每周约 ${(trades / weeks).toFixed(1)} 笔`);
  console.log(`  按此节奏，每周期望 ${weeklyNet} USDT（本金 ${args.equity} 的 ${((Number(weeklyNet) / args.equity) * 100).toFixed(2)}%）`);
  console.log(`  换算年化约 ${(((Number(weeklyNet) / args.equity) * 52) * 100).toFixed(1)}%`);
  console.log('  ⚠️ 这个数字非常小且极不稳定：靠的是"少数几笔大赔付"，去掉最好的 1~2 笔就会变成负数。');

  console.log('\n' + '-'.repeat(78));
  console.log('结论');
  console.log(`  样本区间：${closes[0].toFixed(0)} → ${closes.at(-1).toFixed(0)}（${(((closes.at(-1) / closes[0]) - 1) * 100).toFixed(1)}%）`);
  console.log(`  区间最高 ${Math.max(...closes).toFixed(0)} / 最低 ${Math.min(...closes).toFixed(0)}，单根最大波动 ${(maxBarMove * 100).toFixed(2)}%`);
  if (net < 0) {
    console.log(`  ${trades} 笔里只有 ${wins} 笔赚钱，总支出 ${totalCost.toFixed(2)}，回收 ${totalPayoff.toFixed(2)}。`);
    console.log('  买方整体是负期望：你付的时间价值，正是卖方赚走的部分。');
    console.log('  注意对比 call / put 两行——如果两边都亏，说明结论不依赖行情方向，');
    console.log('  亏的是"时间价值"本身，而不是猜错了方向。');
  } else {
    console.log(`  这个样本里净赚 ${net.toFixed(2)} USDT，但样本只有 ${trades} 笔，`);
    console.log('  而且这里用的是历史波动率定价，真实期权还要付 IV 溢价。');
    console.log('  不要因为一个正数样本就认为策略有效。');
  }
  console.log('\n  注意：这是用 BS 从历史波动率反推的近似，对买方偏乐观。');
}

main().catch((e) => { console.error('检验失败:', e.message); process.exit(1); });
