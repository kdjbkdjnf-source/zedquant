#!/usr/bin/env node
/**
 * 期权"彩票"策略的稳健性检验。
 *
 * 为什么必须做这一步：
 * 上一版回测给出"净赚 103%"，看起来像找到了每周翻倍的钥匙。
 * 但那份回测用"历史波动率"给期权定价，而真实市场按"隐含波动率"报价。
 * 如果真实 IV 比历史波动率高，权利金就会更贵，"利润"可能瞬间消失。
 *
 * 本脚本做三件事：
 *  1. 用不同 sigma 倍数（模拟定价误差 / 真实 IV 溢价）重跑，看利润在哪消失
 *  2. 检查利润集中度：去掉最好的几笔后还剩什么
 *  3. 用真实盘口的隐含波动率重新定价，给出现实版本
 */
import { gate } from '../src/gate.mjs';
import { fetchHistory } from '../src/backtest.mjs';
import { bsPrice, impliedVol } from '../src/options.mjs';

const SYMBOL = 'BTC_USDT';
const STRIKE_STEP = 500;

function histVol(closes, i, n = 168) {
  if (i < n + 1) return null;
  const rets = [];
  for (let j = i - n + 1; j <= i; j += 1) rets.push(Math.log(closes[j] / closes[j - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varr = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(varr * 24 * 365);
}

/** 单次回放，sigma 由调用方决定，返回逐笔明细。 */
function runOnce(closes, { mult, T, step, sigmaMult, contractsPerTrade = 1 }) {
  const trades = [];
  for (let i = 24 * 14; i < closes.length - step; i += step) {
    const S = closes[i];
    const hv = histVol(closes, i);
    if (!hv) continue;
    const sigma = hv * sigmaMult;
    for (const isCall of [true, false]) {
      const mid = 0.05;
      const targetStrike = isCall ? S * (1 + mid) : S * (1 - mid);
      const K = Math.round(targetStrike / STRIKE_STEP) * STRIKE_STEP;
      const dist = isCall ? K / S - 1 : 1 - K / S;
      if (dist < 0.02 || dist > 0.08) continue;

      const premium = bsPrice({ S, K, T, sigma, isCall });
      const cost = premium * mult;
      if (!(cost > 0)) continue;
      const S_end = closes[i + step];
      const intrinsic = (isCall ? Math.max(S_end - K, 0) : Math.max(K - S_end, 0)) * mult;
      trades.push({ cost: cost * contractsPerTrade, payoff: intrinsic * contractsPerTrade, pnl: (intrinsic - cost) * contractsPerTrade, isCall });
    }
  }
  return trades;
}

const summarize = (trades) => {
  const cost = trades.reduce((a, t) => a + t.cost, 0);
  const payoff = trades.reduce((a, t) => a + t.payoff, 0);
  return { n: trades.length, cost, payoff, net: payoff - cost, roi: cost > 0 ? (payoff / cost - 1) * 100 : 0 };
};

async function main() {
  console.log('='.repeat(80));
  console.log('期权彩票策略 —— 稳健性检验（这个策略"看起来能翻倍"，所以要重点验伪）');
  console.log('='.repeat(80));

  const candles = await fetchHistory({ symbol: SYMBOL, interval: '1h', bars: 3000 });
  const closes = candles.map((c) => c.c);
  const chain = await gate._raw('GET', '/options/contracts', { params: { underlying: SYMBOL } });
  const underlyings = await gate._raw('GET', '/options/underlyings', {});
  const spot = Number(underlyings.find((u) => u.name === SYMBOL).index_price);
  const mult = Number(chain[0].multiplier);

  // 真实市场隐含波动率（近月、平值附近取中位数）
  const ivs = [];
  for (const c of chain) {
    if (!c.is_active) continue;
    const K = Number(c.strike_price);
    const mark = Number(c.mark_price) * mult;
    const T = Math.max((Number(c.expiration_time) - Date.now() / 1000) / 86400 / 365, 0);
    if (!(mark > 0) || T <= 0) continue;
    if (Math.abs(K / spot - 1) > 0.10) continue;
    const iv = impliedVol({ price: mark, S: spot, K, T, isCall: c.is_call === true });
    if (iv && iv > 0.01 && iv < 3) ivs.push(iv);
  }
  ivs.sort((a, b) => a - b);
  const medIV = ivs.length ? ivs[Math.floor(ivs.length / 2)] : null;
  const reals = [0.03, 0.05, 0.10, 0.30].map((d) => histVol(closes, closes.length - 1, Math.round(d * 24 * 7))).filter(Boolean);

  console.log(`样本 ${closes.length} 根 1h（${(closes.length / 24).toFixed(0)} 天）| 期权乘数 ${mult} BTC/张`);
  console.log(`真实市场隐含波动率中位数 ${medIV ? (medIV * 100).toFixed(1) + '%' : 'n/a'}（基于 ${ivs.length} 个近月平值合约）`);
  console.log(`历史波动率（3/5/10/30 天）: ${reals.map((r) => (r * 100).toFixed(1) + '%').join(' / ')}`);
  console.log('');

  const T = 1 / 365;
  const step = 24;

  console.log('-'.repeat(80));
  console.log('1) 定价敏感性：越接近真实报价（sigma 越高），利润还剩多少');
  console.log('-'.repeat(80));
  console.log(`${'sigma 倍数'.padEnd(12)}|${'笔数'.padStart(6)}|${'权利金'.padStart(10)}|${'回收'.padStart(10)}|${'净结果'.padStart(11)}|${'回报率'.padStart(10)}`);
  console.log('-'.repeat(62));

  const baseVol = reals[1] ?? 0.45;
  const rows = [];
  for (const m of [1.0, 1.1, 1.2, 1.3, 1.5, 1.8, 2.2]) {
    const trades = runOnce(closes, { mult, T, step, sigmaMult: m });
    const s = summarize(trades);
    rows.push({ m, ...s, trades });
    console.log(
      `${(`${m.toFixed(1)}x`).padEnd(12)}|${String(s.n).padStart(6)}|${s.cost.toFixed(2).padStart(10)}|`
      + `${s.payoff.toFixed(2).padStart(10)}|${s.net.toFixed(2).padStart(11)}|${`${s.roi.toFixed(1)}%`.padStart(10)}`,
    );
  }

  // 用真实市场 IV 定价——但只有当它和样本波动率量级相当时才有意义
  if (medIV) {
    const ratio = medIV / baseVol;
    if (ratio < 0.8 || ratio > 3) {
      console.log(`${'真实IV'.padEnd(12)}|  ⚠️ 市场标记价推出的隐波(${(medIV * 100).toFixed(1)}%)与样本历史波动率(${(baseVol * 100).toFixed(1)}%)量级不符，`);
      console.log(`              盘口标记价不可靠（低流动性行权价常见），此列不作结论。`);
    } else {
      const trades = runOnce(closes, { mult, T, step, sigmaMult: ratio });
      const s = summarize(trades);
      console.log(`${`真实IV ${ratio.toFixed(2)}x`.padEnd(12)}|${String(s.n).padStart(6)}|${s.cost.toFixed(2).padStart(10)}|${s.payoff.toFixed(2).padStart(10)}|${s.net.toFixed(2).padStart(11)}|${`${s.roi.toFixed(1)}%`.padStart(10)}`);
    }
  }

  console.log('');
  console.log('-'.repeat(80));
  console.log('2) 利润集中度：这笔"收益"是不是靠一两笔撞大运');
  console.log('-'.repeat(80));
  const baseline = rows[0];
  const pnls = baseline.trades.map((t) => t.pnl).sort((a, b) => b - a);
  const top1 = pnls[0] ?? 0;
  const top3 = pnls.slice(0, 3).reduce((a, b) => a + b, 0);
  console.log(`  总净收益 ${baseline.net.toFixed(2)} USDT`);
  console.log(`  单笔最大盈利 ${top1.toFixed(2)} USDT（占总收益 ${((top1 / baseline.net) * 100).toFixed(0)}%）`);
  console.log(`  最好 3 笔合计 ${top3.toFixed(2)} USDT（占 ${((top3 / baseline.net) * 100).toFixed(0)}%）`);
  console.log(`  去掉最好 3 笔后的净收益：${(baseline.net - top3).toFixed(2)} USDT`);

  console.log('');
  console.log('-'.repeat(80));
  console.log('3) 结论');
  console.log('-'.repeat(80));
  const realistic = rows.filter((r) => r.m >= 1.3);
  const allLose = realistic.every((r) => r.net <= 0);
  if (allLose) {
    console.log('  一旦把 sigma 调到更接近真实报价的水平（1.3x 以上），利润就消失了。');
    console.log('  说明之前那个"103%"不是市场给你的机会，而是我定价太便宜造成的假象。');
    console.log('  真实期权还要付买卖价差（bid-ask 通常 10~30%），实盘会更差。');
  } else {
    console.log('  即使在较高 sigma 下仍有正收益，但请检查利润集中度和样本量。');
    console.log('  一两个撞大运的极端行情不能当作可重复的优势。');
  }
  console.log('');
  console.log('  这就是为什么我不把"每周翻倍"包装成策略：算法能算出漂亮的回测，');
  console.log('  但漂亮的数字往往来自定价假设，而不是市场本身。');
}

main().catch((e) => { console.error('检验失败:', e.message); process.exit(1); });
