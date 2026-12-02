#!/usr/bin/env node
/**
 * 目标修正：一周结束后 权益 >= 初始本金（允许中途回撤）
 *
 * 这与之前所有版本的本质区别：
 *   之前：追求"一周内某时刻达到 +50%"，是一笔高风险赌注
 *   现在：只需要"七天后不比现在少"，是一个生存问题
 *
 * 数学上的关键变化：
 *   追求大收益 → 必须重仓 → 方差巨大 → 容易归零
 *   追求不亏钱 → 应该轻仓 → 方差小 → 靠正期望慢慢赚
 *
 * 本脚本要回答：什么样的参数组合，能让"七天后不亏"的概率最高？
 *
 * 注意一个陷阱：如果不交易，胜率是 100%。所以要找的是
 * "在真正交易的前提下，不亏钱概率最高"的配置。
 */
import { fetchHistory } from '../src/backtest.mjs';
import { gate } from '../src/gate.mjs';
import { ema, rsi, atr, closes as toCloses } from '../src/indicators.mjs';

const WEEK = 168;       // 7 天
const MAX_HOLD = 24;    // 单笔最多持有 24 小时

function buildCtx(candles) {
  const c = toCloses(candles);
  return { candles, c, e20: ema(c, 20), e50: ema(c, 50), e200: ema(c, 200), r14: rsi(c, 14), a14: atr(candles, 14) };
}

/** 第一级：方向初筛 */
function firstScreen(ctx, i) {
  const { c, e20, e50, e200, r14 } = ctx;
  if (e20[i] === null || e50[i] === null) return null;
  let score = 0;
  score += e20[i] > e50[i] ? 1 : -1;
  if (e200[i] !== null) score += c[i] > e200[i] ? 1 : -1;
  if (i >= 5) score += c[i] > c[i - 5] ? 1 : -1;
  const r = r14[i];
  if (r !== null) { if (r < 30) score += 1; else if (r > 70) score -= 1; }
  return score === 0 ? null : score > 0 ? 'long' : 'short';
}

/** 第二级：入场确认（只用验证有效的条件） */
function confirmEntry(ctx, i, dir) {
  const { c, e50, a14 } = ctx;
  if (!a14[i] || e50[i] === null) return false;
  if (dir === 'long' && c[i] < e50[i]) return false;
  if (dir === 'short' && c[i] > e50[i]) return false;
  if (a14[i] / c[i] > 0.012) return false;
  return true;
}

/**
 * 单笔交易。riskPct = 这笔最多亏掉权益的百分比。
 * 止损距离由 stopMovePct 决定，仓位 = riskPct / stopMovePct。
 */
function oneTrade(ctx, i, dir, { riskPct, stopMovePct, takeMovePct, fee }) {
  const { candles } = ctx;
  const entry = candles[i].c;
  const stop = dir === 'long' ? entry * (1 - stopMovePct / 100) : entry * (1 + stopMovePct / 100);
  const take = dir === 'long' ? entry * (1 + takeMovePct / 100) : entry * (1 - takeMovePct / 100);

  // 这笔交易对权益的影响：止损时亏 riskPct，止盈时赚 riskPct * (take/stop)
  const rewardPct = riskPct * (takeMovePct / stopMovePct);

  for (let j = i + 1; j <= i + MAX_HOLD && j < candles.length; j += 1) {
    const b = candles[j];
    if (dir === 'long' ? b.l <= stop : b.h >= stop) {
      return { equityPct: -riskPct, exitAt: j, reason: 'stop' };
    }
    if (dir === 'long' ? b.h >= take : b.l <= take) {
      return { equityPct: rewardPct, exitAt: j, reason: 'take' };
    }
  }
  // 超时平仓：按实际移动计算，再扣手续费
  const last = candles[Math.min(i + MAX_HOLD, candles.length - 1)].c;
  const move = dir === 'long' ? last / entry - 1 : 1 - last / entry;
  // 仓位倍数 = riskPct / stopMovePct，所以收益 = move/stopMove * riskPct
  const raw = (move * 100 / stopMovePct) * riskPct;
  const cost = fee * 2 * 100 * (riskPct / stopMovePct) * 100; // 近似手续费影响
  return { equityPct: raw - Math.min(Math.abs(cost), 1), exitAt: Math.min(i + MAX_HOLD, candles.length - 1), reason: 'expire' };
}

function runWeek(ctx, startIdx, params) {
  let equity = 1;
  let i = startIdx;
  const end = startIdx + WEEK;
  let trades = 0;
  let minEquity = 1;   // 记录最大回撤
  const dailyEquity = [];

  while (i < end && i < ctx.candles.length - 2) {
    if (equity <= 0.05) break;
    const dir = firstScreen(ctx, i);
    if (!dir || !confirmEntry(ctx, i, dir)) { i += 1; continue; }
    const r = oneTrade(ctx, i, dir, params);
    equity *= (1 + r.equityPct / 100);
    if (equity < minEquity) minEquity = equity;
    trades += 1;
    i = r.exitAt + 1;
    if ((trades % 8) === 0) dailyEquity.push(equity);
  }
  return {
    finalEquity: equity,
    trades,
    survived: equity >= 1.0,       // 七天结束 >= 本金
    maxDrawdown: 1 - minEquity,
  };
}

async function main() {
  console.log('='.repeat(84));
  console.log('目标：一周后 权益 >= 本金（允许中途回撤）');
  console.log('='.repeat(84));

  const candles = await fetchHistory({ symbol: 'BTC_USDT', interval: '1h', bars: 8000 });
  const spec = await gate.contract('BTC_USDT');
  const fee = Math.abs(Number(spec.taker_fee_rate));
  const ctx = buildCtx(candles);

  const start = 240;
  const weeks = [];
  for (let i = start; i + WEEK < candles.length; i += WEEK) weeks.push(i);

  console.log(`样本 ${candles.length} 根 1h，周窗口 ${weeks.length} 个`);
  console.log(`单笔最多持有 ${MAX_HOLD}h，信号 = 四因子初筛 + EMA50/波动率确认`);
  console.log('');

  console.log('-'.repeat(84));
  console.log('核心变量：单笔风险（riskPct）—— 它同时决定"赚多少"和"亏多快"');
  console.log('-'.repeat(84));
  console.log(`${'单笔风险'.padEnd(10)}|${'止损距离'.padStart(10)}|${'止盈距离'.padStart(10)}|${'不亏概率'.padStart(10)}|${'均终值'.padStart(9)}|${'均回撤'.padStart(9)}|${'均笔数'.padStart(8)}`);
  console.log('-'.repeat(74));

  const results = [];
  // 固定止损/止盈距离 1%（标的移动），扫描单笔风险
  for (const riskPct of [0.5, 1, 1.5, 2, 3, 5, 8, 12, 20]) {
    let survived = 0; let sumEq = 0; let sumDD = 0; let sumT = 0;
    for (const ws of weeks) {
      const r = runWeek(ctx, ws, { riskPct, stopMovePct: 1.0, takeMovePct: 1.0, fee });
      if (r.survived) survived += 1;
      sumEq += r.finalEquity;
      sumDD += r.maxDrawdown;
      sumT += r.trades;
    }
    const n = weeks.length;
    const row = { riskPct, stopMovePct: 1.0, takeMovePct: 1.0, survive: survived / n, avgEq: sumEq / n, avgDD: sumDD / n, avgT: sumT / n };
    results.push(row);
    console.log(
      `${`${riskPct}%`.padEnd(10)}|${'1.00%'.padStart(10)}|${'1.00%'.padStart(10)}|`
      + `${`${(row.survive * 100).toFixed(1)}%`.padStart(10)}|${row.avgEq.toFixed(3).padStart(9)}|`
      + `${`${(row.avgDD * 100).toFixed(1)}%`.padStart(9)}|${row.avgT.toFixed(1).padStart(8)}`,
    );
  }

  console.log('');
  console.log('-'.repeat(84));
  console.log('调整止盈/止损比（盈亏比），看是否改善');
  console.log('-'.repeat(84));
  console.log(`${'风险'.padEnd(7)}|${'止损'.padStart(7)}|${'止盈'.padStart(7)}|${'盈亏比'.padStart(8)}|${'不亏概率'.padStart(10)}|${'均终值'.padStart(9)}|${'均回撤'.padStart(9)}`);
  console.log('-'.repeat(70));

  const ratios = [];
  for (const riskPct of [1, 2, 3]) {
    for (const [stop, take] of [[1, 1], [1, 1.5], [1, 2], [1, 3], [1.5, 1], [2, 1]]) {
      let survived = 0; let sumEq = 0; let sumDD = 0;
      for (const ws of weeks) {
        const r = runWeek(ctx, ws, { riskPct, stopMovePct: stop, takeMovePct: take, fee });
        if (r.survived) survived += 1;
        sumEq += r.finalEquity;
        sumDD += r.maxDrawdown;
      }
      const row = { riskPct, stop, take, survive: survived / weeks.length, avgEq: sumEq / weeks.length, avgDD: sumDD / weeks.length };
      ratios.push(row);
      console.log(
        `${`${riskPct}%`.padEnd(7)}|${`${stop}%`.padStart(7)}|${`${take}%`.padStart(7)}|`
        + `${`1:${(take / stop).toFixed(1)}`.padStart(8)}|${`${(row.survive * 100).toFixed(1)}%`.padStart(10)}|`
        + `${row.avgEq.toFixed(3).padStart(9)}|${`${(row.avgDD * 100).toFixed(1)}%`.padStart(9)}`,
      );
    }
  }

  console.log('');
  console.log('='.repeat(84));
  console.log('结论');
  console.log('='.repeat(84));

  const bestSurvive = [...results, ...ratios].sort((a, b) => b.survive - a.survive)[0];
  console.log(`  不亏钱概率最高：${(bestSurvive.survive * 100).toFixed(1)}%`);
  console.log(`    参数：单笔风险 ${bestSurvive.riskPct}%，止损 ${bestSurvive.stopMovePct ?? bestSurvive.stop}%，止盈 ${bestSurvive.takeMovePct ?? bestSurvive.take}%`);

  const byEq = [...results].sort((a, b) => b.avgEq - a.avgEq)[0];
  console.log(`  平均终值最高：${byEq.avgEq.toFixed(3)}x（单笔风险 ${byEq.riskPct}%）`);

  console.log('');
  console.log('  重要参考：完全不交易 → 不亏概率 100%，终值 1.000x');
  console.log('  所以真正要看的不是"不亏概率"，而是"不亏概率 + 平均终值"的组合。');
}

main().catch((e) => { console.error('失败:', e.message); process.exit(1); });
