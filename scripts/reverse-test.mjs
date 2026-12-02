#!/usr/bin/env node
/**
 * 反向验证：既然所有因子的信号差都是负的，那"反着做"是否有效？
 *
 * 这是一个必须验证的关键假设。如果成立，说明 25x 满仓、一周尺度下
 * 市场是均值回归的（涨多了要跌，跌多了要涨），而非动量延续。
 *
 * 但有一个致命风险：负信号差可能只是"样本期是下跌市"造成的。
 * 所以必须在多个标的、多个时间段上交叉验证，避免又一次样本偏差。
 */
import { fetchHistory } from '../src/backtest.mjs';
import { gate } from '../src/gate.mjs';
import { ema, rsi, atr, closes as toCloses } from '../src/indicators.mjs';

const HORIZON = 168;

function playBet(candles, i, dir, target, liq, horizon = HORIZON) {
  const entry = candles[i].c;
  const up = entry * (1 + target);
  const down = entry * (1 - liq);
  for (let j = i + 1; j <= i + horizon && j < candles.length; j += 1) {
    const b = candles[j];
    const hitUp = b.h >= up;
    const hitDown = b.l <= down;
    if (dir === 'long') {
      if (hitDown && hitUp) return 'lose';
      if (hitUp) return 'win';
      if (hitDown) return 'lose';
    } else {
      if (hitDown && hitUp) return 'lose';
      if (hitDown) return 'win';
      if (hitUp) return 'lose';
    }
  }
  return 'undecided';
}

const stat = (arr) => {
  const w = arr.filter((x) => x === 'win').length;
  const l = arr.filter((x) => x === 'lose').length;
  return { w, l, n: w + l, rate: w + l ? w / (w + l) : 0 };
};

function buildFactors(candles) {
  const c = toCloses(candles);
  const e20 = ema(c, 20);
  const e50 = ema(c, 50);
  const e200 = ema(c, 200);
  const r14 = rsi(c, 14);
  return {
    f_trend: (i) => (e20[i] === null || e50[i] === null ? 0 : e20[i] > e50[i] ? 1 : -1),
    f_long: (i) => (e200[i] === null ? 0 : c[i] > e200[i] ? 1 : -1),
    f_mom5: (i) => (i < 5 ? 0 : c[i] > c[i - 5] ? 1 : -1),
    f_rsi: (i) => {
      const r = r14[i];
      if (r === null) return 0;
      if (r < 30) return 1;
      if (r > 70) return -1;
      return 0;
    },
  };
}

async function testSymbol(symbol, leverage) {
  const candles = await fetchHistory({ symbol, interval: '1h', bars: 8000 });
  const spec = await gate.contract(symbol);
  const target = 1 / leverage;
  const liq = target - Number(spec.maintenance_rate) - Math.abs(Number(spec.taker_fee_rate)) * 2;
  const factors = buildFactors(candles);
  const start = 220;
  const end = candles.length - HORIZON;

  const priceChange = (candles[end].c / candles[start].c - 1) * 100;

  // 正向组合
  const fwd = [];
  const inv = [];
  let longsFwd = 0; let longsInv = 0;
  for (let i = start; i < end; i += 1) {
    let score = 0;
    for (const fn of Object.values(factors)) score += fn(i);
    if (score === 0) continue;
    const dirFwd = score > 0 ? 'long' : 'short';
    if (dirFwd === 'long') longsFwd += 1;
    fwd.push(playBet(candles, i, dirFwd, target, liq));

    const dirInv = score > 0 ? 'short' : 'long';
    if (dirInv === 'long') longsInv += 1;
    inv.push(playBet(candles, i, dirInv, target, liq));
  }

  const F = stat(fwd); const I = stat(inv);
  return {
    symbol, priceChange, leverage,
    fwdRate: F.rate, fwdN: F.n, fwdLongPct: longsFwd / (F.n || 1),
    invRate: I.rate, invN: I.n, invLongPct: longsInv / (I.n || 1),
  };
}

async function main() {
  console.log('='.repeat(84));
  console.log('反向验证：因子反着做，是否真的有效？');
  console.log('='.repeat(84));

  const symbols = ['BTC_USDT', 'ETH_USDT', 'SOL_USDT'];
  console.log(`${'标的'.padEnd(10)}|${'区间涨跌'.padStart(9)}|${'正向胜率'.padStart(9)}|${'反向胜率'.padStart(9)}|${'反向优势'.padStart(9)}`);
  console.log('-'.repeat(52));

  const rows = [];
  for (const s of symbols) {
    try {
      const r = await testSymbol(s, 25);
      rows.push(r);
      console.log(
        `${s.replace('_USDT', '').padEnd(10)}|${`${r.priceChange.toFixed(1)}%`.padStart(9)}|`
        + `${`${(r.fwdRate * 100).toFixed(1)}%`.padStart(9)}|${`${(r.invRate * 100).toFixed(1)}%`.padStart(9)}|`
        + `${`${((r.invRate - r.fwdRate) * 100).toFixed(1)}pp`.padStart(9)}`,
      );
    } catch (e) {
      console.log(`${s}: ${e.message}`);
    }
  }

  console.log('');
  console.log('-'.repeat(84));
  console.log('关键检验：反向优势是否在所有标的上都成立？');
  console.log('-'.repeat(84));
  const allPositive = rows.every((r) => r.invRate > r.fwdRate);
  const avgInv = rows.reduce((a, r) => a + r.invRate, 0) / rows.length;
  const avgFwd = rows.reduce((a, r) => a + r.fwdRate, 0) / rows.length;
  console.log(`  正向平均胜率 ${(avgFwd * 100).toFixed(1)}%，反向平均胜率 ${(avgInv * 100).toFixed(1)}%`);
  console.log(`  三个标的都是反向更好？ ${allPositive ? '是' : '否'}`);
  console.log('');

  if (allPositive && avgInv > 0.55) {
    console.log('  ⚠️ 反向策略在三个标的上都有效，且平均胜率 > 55%。');
    console.log('  这强烈暗示：在这个时间尺度（一周）和杠杆（25x）下，');
    console.log('  市场表现为均值回归——追涨杀跌会被打脸，反向操作反而占优。');
    console.log('');
    console.log('  但必须警惕：三个标的同属加密板块，2026 年整体同涨同跌，');
    console.log('  这更像是"整个板块在震荡/下跌"的共同特征，而不是独立的普适规律。');
  } else {
    console.log('  反向优势不稳定，不能作为交易依据。');
  }

  // 时间段稳定性
  console.log('');
  console.log('-'.repeat(84));
  console.log('时间段稳定性：把 BTC 样本切成 4 段，看反向优势是否持续');
  console.log('-'.repeat(84));

  const candles = await fetchHistory({ symbol: 'BTC_USDT', interval: '1h', bars: 8000 });
  const spec = await gate.contract('BTC_USDT');
  const target = 1 / 25;
  const liq = target - Number(spec.maintenance_rate) - Math.abs(Number(spec.taker_fee_rate)) * 2;
  const factors = buildFactors(candles);
  const start = 220;
  const end = candles.length - HORIZON;
  const segLen = Math.floor((end - start) / 4);

  console.log(`${'时间段'.padEnd(20)}|${'涨跌'.padStart(8)}|${'正向'.padStart(8)}|${'反向'.padStart(8)}|${'反向优势'.padStart(9)}`);
  console.log('-'.repeat(54));
  const segs = [];
  for (let s = 0; s < 4; s += 1) {
    const from = start + s * segLen;
    const to = Math.min(from + segLen, end);
    const fwd = []; const inv = [];
    for (let i = from; i < to; i += 1) {
      let score = 0;
      for (const fn of Object.values(factors)) score += fn(i);
      if (score === 0) continue;
      fwd.push(playBet(candles, i, score > 0 ? 'long' : 'short', target, liq));
      inv.push(playBet(candles, i, score > 0 ? 'short' : 'long', target, liq));
    }
    const F = stat(fwd); const I = stat(inv);
    const pc = (candles[to - 1].c / candles[from].c - 1) * 100;
    segs.push({ pc, fwd: F.rate, inv: I.rate });
    console.log(
      `${`${new Date(candles[from].t * 1000).toISOString().slice(0, 10)}~${new Date(candles[to - 1].t * 1000).toISOString().slice(5, 10)}`.padEnd(20)}|`
      + `${`${pc.toFixed(1)}%`.padStart(8)}|${`${(F.rate * 100).toFixed(1)}%`.padStart(8)}|`
      + `${`${(I.rate * 100).toFixed(1)}%`.padStart(8)}|${`${((I.rate - F.rate) * 100).toFixed(1)}pp`.padStart(9)}`,
    );
  }

  const stableSegs = segs.filter((s) => s.inv > s.fwd).length;
  console.log('');
  console.log(`  4 段中有 ${stableSegs} 段反向更优。`);
  if (stableSegs === 4) {
    console.log('  高度一致。但注意：如果 4 段里有涨有跌都成立，才说明是均值回归；');
    console.log('  如果只在跌的段成立，那还是样本偏差。');
    for (const s of segs) {
      const note = s.pc > 0 ? '涨' : '跌';
      console.log(`    ${note} ${s.pc.toFixed(1)}% → 反向 ${(s.inv * 100).toFixed(1)}% ${s.inv > s.fwd ? '✅' : '❌'}`);
    }
  }
}

main().catch((e) => { console.error('失败:', e.message); process.exit(1); });
