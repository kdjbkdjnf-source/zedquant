#!/usr/bin/env node
/**
 * 在"25x 满仓、一周翻倍、无止损"这个约束下，哪些判断依据真的有效？
 *
 * 因为必须满仓，仓位管理失效；因为没有止损，风控失效。
 * 唯一剩下的可控变量是"方向"和"什么时候进场"。
 * 所以这里只检验这两件事，其余一概不谈。
 *
 * 检验四类依据：
 *   1. 结构（趋势/盘整/波动率状态）
 *   2. 时机（进场时刻是否影响结局）
 *   3. 消息面（用成交量异动作代理）
 *   4. 方向规则（已知无效，作为对照）
 */
import { fetchHistory } from '../src/backtest.mjs';
import { gate } from '../src/gate.mjs';
import { ema, atr, closes as toCloses, rsi } from '../src/indicators.mjs';

const SYMBOL = 'BTC_USDT';
const LEVERAGE = 25;
const HORIZON = 168;

/** 模拟一注：返回 'win' | 'lose' | 'undecided' */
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

function stat(arr) {
  const win = arr.filter((x) => x === 'win').length;
  const lose = arr.filter((x) => x === 'lose').length;
  const und = arr.filter((x) => x === 'undecided').length;
  const decided = win + lose;
  return { win, lose, und, decided, rate: decided ? win / decided : 0, n: arr.length };
}

async function main() {
  console.log('='.repeat(80));
  console.log('在"25x 满仓 / 一周 / 无止损"约束下，什么依据有效');
  console.log('='.repeat(80));

  const candles = await fetchHistory({ symbol: SYMBOL, interval: '1h', bars: 3000 });
  const spec = await gate.contract(SYMBOL);
  const target = 1 / LEVERAGE;
  const liq = target - Number(spec.maintenance_rate) - Math.abs(Number(spec.taker_fee_rate)) * 2;

  const c = toCloses(candles);
  const e50 = ema(c, 50);
  const e200 = ema(c, 200);
  const r14 = rsi(c, 14);
  const a14 = atr(candles, 14);

  console.log(`样本 ${candles.length} 根 1h（${(candles.length / 24).toFixed(0)} 天）`);
  console.log(`25x：+${(target * 100).toFixed(2)}% 翻倍 / -${(liq * 100).toFixed(2)}% 爆仓`);
  console.log('');

  const start = 220;
  const end = candles.length - HORIZON;

  // ---------- 1. 结构：按"波动率状态"分组 ----------
  console.log('-'.repeat(80));
  console.log('1) 波动率状态：高波动时开仓，是更容易翻倍还是更容易爆仓？');
  console.log('-'.repeat(80));

  // 用 ATR/价格 作为波动率指标，分成低/中/高三档
  const volSamples = [];
  for (let i = start; i < end; i += 1) {
    if (!a14[i]) continue;
    volSamples.push({ i, vol: a14[i] / c[i] });
  }
  volSamples.sort((a, b) => a.vol - b.vol);
  const q = Math.floor(volSamples.length / 3);

  const buckets = [
    { name: '低波动(下1/3)', slice: volSamples.slice(0, q) },
    { name: '中波动(中1/3)', slice: volSamples.slice(q, q * 2) },
    { name: '高波动(上1/3)', slice: volSamples.slice(q * 2) },
  ];

  console.log(`${'波动状态'.padEnd(16)}|${'样本'.padStart(7)}|${'做多胜率'.padStart(10)}|${'做空胜率'.padStart(10)}`);
  console.log('-'.repeat(50));
  for (const b of buckets) {
    const longs = b.slice.map((s) => playBet(candles, s.i, 'long', target, liq));
    const shorts = b.slice.map((s) => playBet(candles, s.i, 'short', target, liq));
    const L = stat(longs); const S = stat(shorts);
    console.log(
      `${b.name.padEnd(16)}|${String(b.slice.length).padStart(7)}|`
      + `${`${(L.rate * 100).toFixed(1)}%`.padStart(10)}|${`${(S.rate * 100).toFixed(1)}%`.padStart(10)}`,
    );
  }

  // ---------- 2. 结构：趋势状态 ----------
  console.log('');
  console.log('-'.repeat(80));
  console.log('2) 趋势状态：EMA50 vs EMA200，顺势做多/做空分别如何');
  console.log('-'.repeat(80));

  const upTrend = []; const downTrend = [];
  for (let i = start; i < end; i += 1) {
    if (e50[i] === null || e200[i] === null) continue;
    if (e50[i] > e200[i]) upTrend.push(i); else downTrend.push(i);
  }
  console.log(`${'趋势'.padEnd(16)}|${'样本'.padStart(7)}|${'做多胜率'.padStart(10)}|${'做空胜率'.padStart(10)}`);
  console.log('-'.repeat(50));
  for (const [name, idxs] of [['上升趋势', upTrend], ['下降趋势', downTrend]]) {
    if (!idxs.length) continue;
    const L = stat(idxs.map((i) => playBet(candles, i, 'long', target, liq)));
    const S = stat(idxs.map((i) => playBet(candles, i, 'short', target, liq)));
    console.log(
      `${name.padEnd(16)}|${String(idxs.length).padStart(7)}|`
      + `${`${(L.rate * 100).toFixed(1)}%`.padStart(10)}|${`${(S.rate * 100).toFixed(1)}%`.padStart(10)}`,
    );
  }

  // ---------- 3. 时机：一天里不同时段 ----------
  console.log('');
  console.log('-'.repeat(80));
  console.log('3) 进场时机：一天 24 小时，哪些时段开仓结局更好');
  console.log('-'.repeat(80));

  const byHour = new Map();
  for (let i = start; i < end; i += 1) {
    const h = new Date(candles[i].t * 1000).getUTCHours();
    if (!byHour.has(h)) byHour.set(h, []);
    byHour.get(h).push(i);
  }
  const hourRows = [];
  for (const [h, idxs] of [...byHour.entries()].sort((a, b) => a[0] - b[0])) {
    const L = stat(idxs.map((i) => playBet(candles, i, 'long', target, liq)));
    const S = stat(idxs.map((i) => playBet(candles, i, 'short', target, liq)));
    hourRows.push({ h, n: idxs.length, longRate: L.rate, shortRate: S.rate, shortN: S.decided });
  }
  // 按做空胜率排序，展示最好/最差各 5 个时段
  const sorted = [...hourRows].sort((a, b) => b.shortRate - a.shortRate);
  console.log('  做空胜率最高的 5 个 UTC 时段：');
  for (const r of sorted.slice(0, 5)) {
    console.log(`    ${String(r.h).padStart(2, '0')}:00  n=${r.n}  做多 ${(r.longRate * 100).toFixed(1)}%  做空 ${(r.shortRate * 100).toFixed(1)}%`);
  }
  console.log('  做空胜率最低的 5 个 UTC 时段：');
  for (const r of sorted.slice(-5)) {
    console.log(`    ${String(r.h).padStart(2, '0')}:00  n=${r.n}  做多 ${(r.longRate * 100).toFixed(1)}%  做空 ${(r.shortRate * 100).toFixed(1)}%`);
  }
  const hourSpread = sorted[0].shortRate - sorted.at(-1).shortRate;
  console.log(`  时段间最大差距：${(hourSpread * 100).toFixed(1)} 个百分点`);

  // ---------- 4. 消息面代理：成交量异动 ----------
  console.log('');
  console.log('-'.repeat(80));
  console.log('4) 消息面代理：放量之后开仓（事件驱动），结局是否更好');
  console.log('-'.repeat(80));

  // 用相对成交量（当前量 / 过去24根均量）衡量"是否有事件"
  const volRatio = new Array(candles.length).fill(null);
  for (let i = 24; i < candles.length; i += 1) {
    let sum = 0;
    for (let j = i - 24; j < i; j += 1) sum += candles[j].v;
    volRatio[i] = candles[i].v / (sum / 24);
  }
  const groups = [
    { name: '平静(量比<1)', pred: (i) => volRatio[i] !== null && volRatio[i] < 1 },
    { name: '正常(1~2)', pred: (i) => volRatio[i] !== null && volRatio[i] >= 1 && volRatio[i] < 2 },
    { name: '放量(≥2)', pred: (i) => volRatio[i] !== null && volRatio[i] >= 2 },
    { name: '巨量(≥4)', pred: (i) => volRatio[i] !== null && volRatio[i] >= 4 },
  ];
  console.log(`${'量能状态'.padEnd(16)}|${'样本'.padStart(7)}|${'做多胜率'.padStart(10)}|${'做空胜率'.padStart(10)}`);
  console.log('-'.repeat(50));
  for (const g of groups) {
    const idxs = [];
    for (let i = start; i < end; i += 1) if (g.pred(i)) idxs.push(i);
    if (!idxs.length) { console.log(`${g.name.padEnd(16)}|${'0'.padStart(7)}|        -  |        -  `); continue; }
    const L = stat(idxs.map((i) => playBet(candles, i, 'long', target, liq)));
    const S = stat(idxs.map((i) => playBet(candles, i, 'short', target, liq)));
    console.log(
      `${g.name.padEnd(16)}|${String(idxs.length).padStart(7)}|`
      + `${`${(L.rate * 100).toFixed(1)}%`.padStart(10)}|${`${(S.rate * 100).toFixed(1)}%`.padStart(10)}`,
    );
  }

  console.log('');
  console.log('='.repeat(80));
  console.log('汇总：哪些依据是信号，哪些是噪音');
  console.log('='.repeat(80));
  console.log('  判断标准：如果某个分组间的胜率差距 < 5 个百分点，视为噪音（样本内偶然）。');
  console.log('  注意：即使差距 > 5%，也可能是这段行情特有的，不能直接外推。');
}

main().catch((e) => { console.error('检验失败:', e.message); process.exit(1); });
