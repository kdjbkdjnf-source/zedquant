#!/usr/bin/env node
/**
 * 正期望策略探索：从"高胜率小赚"转向"低胜率大赚"
 *
 * 前面的失败根源：
 *   胜率 50.2%，赔率 1:1，扣手续费后期望为负。
 *   再怎么调参，都跳不出这个结构。
 *
 * 真正可能有效的是相反的方向：
 *   低胜率（20~35%）+ 高赔率（3:1~6:1）
 *   → 只要赔率足够高，低胜率也能有正期望
 *   → 而且交易次数少，手续费影响小
 *
 * 具体做法：波动率收缩后的突破（经典的"挤压突破"）
 *   1. 识别低波动期（布林带收窄 / ATR 处于低位）
 *   2. 等待突破
 *   3. 用宽止损避免被噪音扫掉，用远止盈吃大行情
 */
import { fetchHistory } from '../src/backtest.mjs';
import { gate } from '../src/gate.mjs';
import { ema, atr, closes as toCloses, sma } from '../src/indicators.mjs';

const MAX_HOLD = 72; // 允许持有 3 天吃趋势

function buildCtx(candles) {
  const c = toCloses(candles);
  const a14 = atr(candles, 14);
  const e20 = ema(c, 20);
  const e50 = ema(c, 50);
  // 布林带宽度
  const bbWidth = new Array(c.length).fill(null);
  const bbUp = new Array(c.length).fill(null);
  const bbDn = new Array(c.length).fill(null);
  const period = 20;
  for (let i = period - 1; i < c.length; i += 1) {
    let sum = 0;
    for (let j = i - period + 1; j <= i; j += 1) sum += c[j];
    const mean = sum / period;
    let varr = 0;
    for (let j = i - period + 1; j <= i; j += 1) varr += (c[j] - mean) ** 2;
    const sd = Math.sqrt(varr / period);
    bbUp[i] = mean + 2 * sd;
    bbDn[i] = mean - 2 * sd;
    bbWidth[i] = mean > 0 ? (4 * sd) / mean : 0;
  }
  return { candles, c, a14, e20, e50, bbUp, bbDn, bbWidth };
}

/** 低波动（挤压）状态判定：布林带宽度处于过去 N 根的低位 */
function isSqueeze(ctx, i, lookback = 100, pctile = 0.25) {
  const { bbWidth } = ctx;
  if (i < lookback || bbWidth[i] === null) return false;
  const hist = [];
  for (let j = i - lookback; j < i; j += 1) {
    if (bbWidth[j] !== null) hist.push(bbWidth[j]);
  }
  if (hist.length < 50) return false;
  hist.sort((a, b) => a - b);
  const threshold = hist[Math.floor(hist.length * pctile)];
  return bbWidth[i] <= threshold;
}

/** 突破信号：价格突破布林带边界，且处于挤压状态 */
function breakoutSignal(ctx, i) {
  const { c, bbUp, bbDn, e50 } = ctx;
  if (i < 120 || bbUp[i] === null || e50[i] === null) return null;
  if (!isSqueeze(ctx, i)) return null;
  if (c[i] > bbUp[i]) return 'long';
  if (c[i] < bbDn[i]) return 'short';
  return null;
}

function oneTrade(ctx, i, dir, { riskPct, stopAtrMult, takeRr, fee }) {
  const { candles, a14, c } = ctx;
  if (!a14[i]) return null;
  const entry = c[i];
  const stopMove = (a14[i] * stopAtrMult) / entry; // ATR 止损
  const takeMove = stopMove * takeRr;
  const stop = dir === 'long' ? entry * (1 - stopMove) : entry * (1 + stopMove);
  const take = dir === 'long' ? entry * (1 + takeMove) : entry * (1 - takeMove);
  const posMultiple = riskPct / (stopMove * 100);
  const feeCostPct = fee * 2 * posMultiple * 100;

  for (let j = i + 1; j <= i + MAX_HOLD && j < candles.length; j += 1) {
    const b = candles[j];
    if (dir === 'long' ? b.l <= stop : b.h >= stop) return { equityPct: -riskPct - feeCostPct, exitAt: j, r: 'stop', stopMove };
    if (dir === 'long' ? b.h >= take : b.l <= take) return { equityPct: riskPct * takeRr - feeCostPct, exitAt: j, r: 'take', stopMove };
  }
  const last = candles[Math.min(i + MAX_HOLD, candles.length - 1)].c;
  const move = dir === 'long' ? last / entry - 1 : 1 - last / entry;
  return { equityPct: (move * 100 / (stopMove * 100)) * riskPct - feeCostPct, exitAt: Math.min(i + MAX_HOLD, candles.length - 1), r: 'expire', stopMove };
}

async function main() {
  console.log('='.repeat(86));
  console.log('正期望探索：挤压突破 + 不对称赔率（低胜率大赚）');
  console.log('='.repeat(86));

  const candles = await fetchHistory({ symbol: 'BTC_USDT', interval: '1h', bars: 8000 });
  const spec = await gate.contract('BTC_USDT');
  const fee = Math.abs(Number(spec.taker_fee_rate));
  const ctx = buildCtx(candles);

  // 统计挤压突破信号频率
  let signals = 0;
  for (let i = 120; i < candles.length - MAX_HOLD; i += 1) {
    if (breakoutSignal(ctx, i)) signals += 1;
  }
  console.log(`样本 ${candles.length} 根 1h（${(candles.length / 24).toFixed(0)} 天）`);
  console.log(`挤压突破信号数：${signals}（频率 ${(signals / (candles.length / 24)).toFixed(2)} 次/天）`);
  console.log('');

  console.log('-'.repeat(86));
  console.log('单笔交易统计（不含仓位管理，只看信号质量）');
  console.log('-'.repeat(86));
  console.log(`${'止损ATR'.padEnd(9)}|${'盈亏比'.padStart(7)}|${'交易数'.padStart(8)}|${'胜率'.padStart(8)}|${'平均R'.padStart(9)}|${'期望R'.padStart(9)}`);
  console.log('-'.repeat(56));

  const paramGrid = [];
  for (const stopAtrMult of [1.5, 2, 2.5, 3, 4]) {
    for (const takeRr of [2, 3, 4, 6, 8]) {
      let n = 0; let wins = 0; let sumR = 0;
      for (let i = 120; i < candles.length - MAX_HOLD; i += 1) {
        const dir = breakoutSignal(ctx, i);
        if (!dir) continue;
        const r = oneTrade(ctx, i, dir, { riskPct: 1, stopAtrMult, takeRr, fee });
        if (!r) continue;
        n += 1;
        const rMult = r.equityPct > 0 ? takeRr : -1;
        sumR += rMult;
        if (r.equityPct > 0) wins += 1;
      }
      if (n < 10) continue;
      const winRate = wins / n;
      const avgR = sumR / n;
      paramGrid.push({ stopAtrMult, takeRr, n, winRate, avgR });
      console.log(
        `${`${stopAtrMult}×ATR`.padEnd(9)}|${`1:${takeRr}`.padStart(7)}|${String(n).padStart(8)}|`
        + `${`${(winRate * 100).toFixed(1)}%`.padStart(8)}|${avgR.toFixed(2).padStart(9)}|`
        + `${(avgR > 0 ? '+' : '') + avgR.toFixed(2).padStart(8)}`,
      );
    }
  }

  console.log('');
  const positive = paramGrid.filter((p) => p.avgR > 0).sort((a, b) => b.avgR - a.avgR);
  console.log('='.repeat(86));
  console.log('结果');
  console.log('='.repeat(86));
  if (positive.length === 0) {
    console.log('  ❌ 没有任何参数组合产生正期望（平均 R > 0）。');
    console.log('  这意味着"挤压突破"在 BTC 上不存在可用的不对称优势。');
  } else {
    console.log(`  ✅ 找到 ${positive.length} 个正期望组合：`);
    for (const p of positive.slice(0, 8)) {
      console.log(`     ${p.stopAtrMult}×ATR 止损，1:${p.takeRr} 盈亏比 → 胜率 ${(p.winRate * 100).toFixed(1)}%，平均 ${p.avgR.toFixed(2)}R（${p.n} 笔）`);
    }
    console.log('');
    console.log('  注意：这些是样本内结果。参数越多，越可能过拟合。');
    console.log('  判断依据：胜率是否与理论值吻合（1/(1+RR)），偏离越大越可疑。');
    for (const p of positive.slice(0, 5)) {
      const theoretical = 1 / (1 + p.takeRr);
      const deviation = p.winRate - theoretical;
      console.log(`     1:${p.takeRr} 理论胜率需 ${(theoretical * 100).toFixed(1)}%，实测 ${(p.winRate * 100).toFixed(1)}%，超额 ${(deviation * 100).toFixed(1)}pp`);
    }
  }
}

main().catch((e) => { console.error('失败:', e.message); process.exit(1); });
