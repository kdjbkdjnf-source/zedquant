#!/usr/bin/env node
/**
 * 用完整两年数据重做判断，避免被单段行情带偏。
 *
 * 之前的错误：我拿近 125 天（BTC -29%）当样本，
 * 结果所有分组都显示"做空更好"——那不是规律，是那段行情。
 *
 * 这次的做法：
 *   1. 用 2024-03 至今的完整日线/小时线
 *   2. 把样本切成多个时间段，分别看每个依据是否稳定
 *   3. 只有"在多个时段里方向一致"的，才算候选依据
 */
import { fetchHistory } from '../src/backtest.mjs';
import { gate } from '../src/gate.mjs';
import { ema, atr, closes as toCloses } from '../src/indicators.mjs';

const SYMBOL = 'BTC_USDT';
const HORIZON = 168; // 一周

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

const rate = (arr) => {
  const w = arr.filter((x) => x === 'win').length;
  const l = arr.filter((x) => x === 'lose').length;
  return { rate: w + l ? w / (w + l) : 0, n: w + l };
};

async function main() {
  console.log('='.repeat(80));
  console.log('用完整两年数据重做判断（修正样本偏差）');
  console.log('='.repeat(80));

  // 拉尽可能多的 1h 数据
  const candles = await fetchHistory({ symbol: SYMBOL, interval: '1h', bars: 8000 });
  const spec = await gate.contract(SYMBOL);

  const c = toCloses(candles);
  const e50 = ema(c, 50);
  const e200 = ema(c, 200);
  const a14 = atr(candles, 14);

  console.log(`样本 ${candles.length} 根 1h（${(candles.length / 24 / 30).toFixed(1)} 个月）`);
  console.log(`区间 ${new Date(candles[0].t * 1000).toISOString().slice(0, 10)} → ${new Date(candles.at(-1).t * 1000).toISOString().slice(0, 10)}`);
  console.log(`BTC ${candles[0].c.toFixed(0)} → ${candles.at(-1).c.toFixed(0)}（${(((c.at(-1) / c[0]) - 1) * 100).toFixed(1)}%）`);
  console.log('');

  // 按 25x 算
  const target = 1 / 25;
  const liq = target - Number(spec.maintenance_rate) - Math.abs(Number(spec.taker_fee_rate)) * 2;

  // 把样本切成 6 段，每段单独看
  const start = 220;
  const end = candles.length - HORIZON;
  const segLen = Math.floor((end - start) / 6);

  console.log('-'.repeat(80));
  console.log('分段检验：上升趋势里做多，是否真的更好（每段约 1/6 样本）');
  console.log('-'.repeat(80));
  console.log(`${'时间段'.padEnd(24)}|${'BTC涨跌'.padStart(9)}|${'做多胜率'.padStart(9)}|${'做空胜率'.padStart(9)}|${'谁更好'.padStart(8)}`);
  console.log('-'.repeat(64));

  let longWins = 0; let shortWins = 0;
  const segments = [];
  for (let s = 0; s < 6; s += 1) {
    const from = start + s * segLen;
    const to = Math.min(from + segLen, end);
    const idxs = [];
    for (let i = from; i < to; i += 1) idxs.push(i);
    if (!idxs.length) continue;

    const priceChange = (c[to - 1] / c[from] - 1) * 100;
    const L = rate(idxs.map((i) => playBet(candles, i, 'long', target, liq)));
    const S = rate(idxs.map((i) => playBet(candles, i, 'short', target, liq)));
    const better = L.rate >= S.rate ? '做多' : '做空';
    if (better === '做多') longWins += 1; else shortWins += 1;
    segments.push({ from, to, priceChange, longRate: L.rate, shortRate: S.rate, better });

    console.log(
      `${`${new Date(candles[from].t * 1000).toISOString().slice(0, 10)}~${new Date(candles[to - 1].t * 1000).toISOString().slice(5, 10)}`.padEnd(24)}|`
      + `${`${priceChange.toFixed(1)}%`.padStart(9)}|${`${(L.rate * 100).toFixed(1)}%`.padStart(9)}|`
      + `${`${(S.rate * 100).toFixed(1)}%`.padStart(9)}|${better.padStart(8)}`,
    );
  }

  console.log('');
  console.log(`  6 段里，做多胜出的段数：${longWins}，做空胜出：${shortWins}`);

  // 关键：涨跌与胜率的相关性
  console.log('');
  console.log('-'.repeat(80));
  console.log('核心问题：方向是否只跟"这段行情涨还是跌"有关？');
  console.log('-'.repeat(80));
  for (const s of segments) {
    const consistent = (s.priceChange > 0 && s.longRate > s.shortRate) || (s.priceChange < 0 && s.shortRate > s.longRate);
    console.log(`  涨跌 ${s.priceChange.toFixed(1).padStart(6)}% → 做多 ${(s.longRate * 100).toFixed(1)}% / 做空 ${(s.shortRate * 100).toFixed(1)}%  ${consistent ? '✅ 与行情方向一致' : '❌ 不一致'}`);
  }

  // 结构性依据：在所有段里是否稳定
  console.log('');
  console.log('-'.repeat(80));
  console.log('结构性依据检验：趋势/波动率在每个分段里是否稳定有效');
  console.log('-'.repeat(80));

  const checks = [
    {
      name: '高波动时做空',
      pred: (i) => a14[i] && a14[i] / c[i] > 0.004,
      dir: 'short',
    },
    {
      name: '低波动时做多',
      pred: (i) => a14[i] && a14[i] / c[i] < 0.002,
      dir: 'long',
    },
    {
      name: '上升趋势做多',
      pred: (i) => e50[i] !== null && e200[i] !== null && e50[i] > e200[i],
      dir: 'long',
    },
    {
      name: '下降趋势做空',
      pred: (i) => e50[i] !== null && e200[i] !== null && e50[i] < e200[i],
      dir: 'short',
    },
  ];

  for (const chk of checks) {
    const segRates = [];
    for (let s = 0; s < 6; s += 1) {
      const from = start + s * segLen;
      const to = Math.min(from + segLen, end);
      const idxs = [];
      for (let i = from; i < to; i += 1) if (chk.pred(i)) idxs.push(i);
      if (idxs.length < 20) { segRates.push(null); continue; }
      const r = rate(idxs.map((i) => playBet(candles, i, chk.dir, target, liq)));
      segRates.push(r.rate);
    }
    const valid = segRates.filter((x) => x !== null);
    const avg = valid.reduce((a, b) => a + b, 0) / valid.length;
    const above50 = valid.filter((x) => x > 0.5).length;
    const spread = Math.max(...valid) - Math.min(...valid);
    console.log(
      `  ${chk.name.padEnd(14)} 各段胜率: ${segRates.map((x) => (x === null ? '  -  ' : `${(x * 100).toFixed(0)}%`)).join(' ')}`
      + `  | 均值 ${(avg * 100).toFixed(1)}%，>50% 的段数 ${above50}/${valid.length}，极差 ${(spread * 100).toFixed(0)}pp`,
    );
  }

  console.log('');
  console.log('='.repeat(80));
  console.log('判断');
  console.log('='.repeat(80));
  console.log('  如果一个依据在 6 段里大多 >50%，且极差不大 → 可能是真信号。');
  console.log('  如果只是某几段高、某几段低 → 那是行情造成的，不是依据有效。');
}

main().catch((e) => { console.error('检验失败:', e.message); process.exit(1); });
