#!/usr/bin/env node
/**
 * 两级判断机制：等待 → 初筛 → 临近入场时二次确认 → 才开仓
 *
 * 与之前"每 24 小时开一笔"的本质区别：
 *   之前：到点就开，不管当时行情是否适合。这是"定时交易"。
 *   现在：持续空仓等待，只有同时满足"初筛信号"和"入场确认"才开仓。
 *
 * 初筛（准备阶段）：
 *   因子投票给出明确方向 → 进入"待入场"状态
 *
 * 二次确认（入场瞬间）：
 *   在真正下单前，用更严格的条件再验证一次
 *   - 价格是否突破了关键位（确认不是假信号）
 *   - 动量是否仍在延续（确认趋势没结束）
 *   - 波动率是否在可接受区间（避免停损被噪音打掉）
 *
 * 对比三组：
 *   A. 无确认（定时开仓，旧方案）
 *   B. 仅初筛
 *   C. 初筛 + 二次确认（新方案）
 */
import { fetchHistory } from '../src/backtest.mjs';
import { gate } from '../src/gate.mjs';
import { ema, rsi, atr, closes as toCloses } from '../src/indicators.mjs';

const MAX_HOLD = 24;
const WEEK = 168;
const TARGET_MULT = 1.5;

function buildContext(candles) {
  const c = toCloses(candles);
  return {
    c,
    e20: ema(c, 20),
    e50: ema(c, 50),
    e200: ema(c, 200),
    r14: rsi(c, 14),
    a14: atr(candles, 14),
    candles,
  };
}

/** 初筛：返回 'long' | 'short' | null */
function firstScreen(ctx, i, mode) {
  const { c, e20, e50, e200, r14 } = ctx;
  let score = 0;
  if (e20[i] !== null && e50[i] !== null) score += e20[i] > e50[i] ? 1 : -1;
  if (e200[i] !== null) score += c[i] > e200[i] ? 1 : -1;
  if (i >= 5) score += c[i] > c[i - 5] ? 1 : -1;
  const r = r14[i];
  if (r !== null) { if (r < 30) score += 1; else if (r > 70) score -= 1; }

  if (mode === 'none') return score > 0 ? 'long' : score < 0 ? 'short' : null;
  // 初筛模式：要求更强共识
  if (Math.abs(score) < 2) return null;
  return score > 0 ? 'long' : 'short';
}

/**
 * 二次确认：在准备入场的那一根 K 线上再做一次验证。
 * 返回 true 表示确认可以通过。
 */
function confirmEntry(ctx, i, dir, stopMove) {
  const { c, candles, a14, e50 } = ctx;
  if (!a14[i]) return false;

  // 条件1：波动率不能过大（否则止损必被扫）
  const relVol = a14[i] / c[i];
  if (relVol > 0.012) return false; // 单根波动超过 1.2% 不开

  // 条件2：方向要有延续性——上一根不能是反向大阴/大阳
  if (i < 1) return false;
  const prevMove = c[i] / c[i - 1] - 1;
  if (dir === 'long' && prevMove < -0.008) return false;
  if (dir === 'short' && prevMove > 0.008) return false;

  // 条件3：价格相对 EMA50 的位置要符合方向
  if (e50[i] !== null) {
    if (dir === 'long' && c[i] < e50[i]) return false;
    if (dir === 'short' && c[i] > e50[i]) return false;
  }

  // 条件4：止损距离必须小于 1.5 倍 ATR（否则太远，风险过大）
  if (stopMove > (a14[i] * 1.5) / c[i]) return false;

  return true;
}

function oneTrade(ctx, i, dir, { lev, stopPct, takePct, fee }) {
  const { candles } = ctx;
  const entry = candles[i].c;
  const stopMove = stopPct / lev / 100;
  const takeMove = takePct / lev / 100;
  const stop = dir === 'long' ? entry * (1 - stopMove) : entry * (1 + stopMove);
  const take = dir === 'long' ? entry * (1 + takeMove) : entry * (1 - takeMove);

  for (let j = i + 1; j <= i + MAX_HOLD && j < candles.length; j += 1) {
    const b = candles[j];
    const hs = dir === 'long' ? b.l <= stop : b.h >= stop;
    const ht = dir === 'long' ? b.h >= take : b.l <= take;
    if (hs) return { pnlPct: -stopPct, exitAt: j, reason: 'stop' };
    if (ht) return { pnlPct: takePct, exitAt: j, reason: 'take' };
  }
  const last = candles[Math.min(i + MAX_HOLD, candles.length - 1)].c;
  const mv = dir === 'long' ? last / entry - 1 : 1 - last / entry;
  return { pnlPct: mv * lev * 100 - fee * 2 * lev * 100, exitAt: Math.min(i + MAX_HOLD, candles.length - 1), reason: 'expire' };
}

function runWeek(ctx, startIdx, params, mode) {
  let equity = 1;
  let i = startIdx;
  const end = startIdx + WEEK;
  let trades = 0;
  let skipped = 0;

  while (i < end && i < ctx.candles.length - 2) {
    if (equity >= TARGET_MULT) break;
    if (equity <= 0.05) break;

    const dir = firstScreen(ctx, i, mode);
    if (!dir) { i += 1; skipped += 1; continue; }

    // 二次确认
    const stopMove = params.stopPct / params.lev / 100;
    if (mode === 'confirm' && !confirmEntry(ctx, i, dir, stopMove)) {
      i += 1; skipped += 1; continue;
    }

    const r = oneTrade(ctx, i, dir, params);
    equity *= (1 + r.pnlPct / 100);
    if (equity <= 0) { equity = 0; break; }
    trades += 1;
    i = r.exitAt + 1;
  }
  return { finalEquity: equity, trades, hit: equity >= TARGET_MULT, skipped };
}

async function main() {
  console.log('='.repeat(82));
  console.log('两级判断：等待 → 初筛 → 入场二次确认');
  console.log('='.repeat(82));

  const candles = await fetchHistory({ symbol: 'BTC_USDT', interval: '1h', bars: 8000 });
  const spec = await gate.contract('BTC_USDT');
  const fee = Math.abs(Number(spec.taker_fee_rate));
  const ctx = buildContext(candles);

  const start = 220;
  const weekStarts = [];
  for (let i = start; i + WEEK < candles.length; i += WEEK) weekStarts.push(i);

  console.log(`样本 ${candles.length} 根 1h，周窗口 ${weekStarts.length} 个`);
  console.log('');

  const modes = [
    { key: 'none', label: 'A 定时开仓（旧）' },
    { key: 'screen', label: 'B 仅初筛' },
    { key: 'confirm', label: 'C 初筛+二次确认' },
  ];

  console.log(`${'模式'.padEnd(22)}|${'参数'.padEnd(20)}|${'达成'.padStart(8)}|${'均笔数'.padStart(8)}|${'归零'.padStart(7)}|${'均终值'.padStart(8)}`);
  console.log('-'.repeat(76));

  const results = [];
  for (const mode of modes) {
    // 每个模式测几组参数
    for (const p of [
      { lev: 25, stopPct: 50, takePct: 25 },
      { lev: 25, stopPct: 30, takePct: 15 },
      { lev: 15, stopPct: 15, takePct: 15 },
      { lev: 20, stopPct: 20, takePct: 20 },
    ]) {
      let hit = 0; let blown = 0; let totalT = 0; let sumEq = 0; let sumSkip = 0;
      for (const ws of weekStarts) {
        const r = runWeek(ctx, ws, { ...p, fee }, mode.key);
        if (r.hit) hit += 1;
        if (r.finalEquity <= 0.05) blown += 1;
        totalT += r.trades;
        sumEq += r.finalEquity;
        sumSkip += r.skipped;
      }
      const n = weekStarts.length;
      const row = { mode: mode.label, ...p, hitRate: hit / n, avgTrades: totalT / n, blownRate: blown / n, avgEq: sumEq / n, avgSkip: sumSkip / n };
      results.push(row);
      console.log(
        `${mode.label.padEnd(22)}|${`${p.lev}x/${p.stopPct}%/${p.takePct}%`.padEnd(20)}|`
        + `${`${(row.hitRate * 100).toFixed(1)}%`.padStart(8)}|${row.avgTrades.toFixed(1).padStart(8)}|`
        + `${`${(row.blownRate * 100).toFixed(0)}%`.padStart(7)}|${row.avgEq.toFixed(2).padStart(8)}`,
      );
    }
    console.log('');
  }

  console.log('='.repeat(82));
  console.log('哪一种判断方式更好？');
  console.log('='.repeat(82));

  for (const mode of modes) {
    const rows = results.filter((r) => r.mode === mode.label);
    const bestRow = rows.reduce((a, b) => (b.avgEq > a.avgEq ? b : a), rows[0]);
    const bestHit = rows.reduce((a, b) => (b.hitRate > a.hitRate ? b : a), rows[0]);
    console.log(`  ${mode.label}:`);
    console.log(`    最佳终值 ${bestRow.avgEq.toFixed(2)}x（${bestRow.lev}x/${bestRow.stopPct}%/${bestRow.takePct}%）`);
    console.log(`    最高达成 ${(bestHit.hitRate * 100).toFixed(1)}%（均笔数 ${bestHit.avgTrades.toFixed(1)}）`);
  }
}

main().catch((e) => { console.error('失败:', e.message); process.exit(1); });
