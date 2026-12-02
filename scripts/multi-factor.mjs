#!/usr/bin/env node
/**
 * 一套真正有判断模式的系统：多因子打分 + 分状态择时。
 *
 * 与之前"看趋势方向"的区别：
 *   之前：用"这段行情涨还是跌"来解释胜率 —— 那是事后归因。
 *   现在：只用 t 时刻及以前的数据决定方向，然后看 t 之后发生了什么。
 *
 * 判断模式由三层构成：
 *   第一层 状态识别：现在是趋势市还是震荡市？（决定要不要做方向）
 *   第二层 因子投票：多个独立因子各投一票，取净方向
 *   第三层 时机过滤：信号强度不够就不下注
 *
 * 所有因子都在滚动窗口内用平移数据计算，不存在未来函数。
 */
import { fetchHistory } from '../src/backtest.mjs';
import { gate } from '../src/gate.mjs';
import { ema, rsi, atr, sma, closes as toCloses } from '../src/indicators.mjs';

const SYMBOL = 'BTC_USDT';
const HORIZON = 168; // 一周

/** 模拟一注，返回 win/lose/undecided。strict 模式：同根 K 线内两边都触及算输。 */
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

/**
 * 因子集合。每个因子返回 +1（看多）、-1（看空）、0（无观点）。
 * 全部只用 <= i 的数据。
 */
function buildFactors(candles) {
  const c = toCloses(candles);
  const n = c.length;
  const e20 = ema(c, 20);
  const e50 = ema(c, 50);
  const e200 = ema(c, 200);
  const r14 = rsi(c, 14);
  const a14 = atr(candles, 14);
  const v24 = new Array(n).fill(null);
  for (let i = 24; i < n; i += 1) {
    let s = 0;
    for (let j = i - 24; j < i; j += 1) s += candles[j].v;
    v24[i] = s / 24;
  }

  return {
    // 因子1：中期趋势（EMA20 vs EMA50）
    f_trend: (i) => {
      if (e20[i] === null || e50[i] === null) return 0;
      return e20[i] > e50[i] ? 1 : -1;
    },
    // 因子2：长期趋势（价格 vs EMA200）
    f_long: (i) => {
      if (e200[i] === null) return 0;
      return c[i] > e200[i] ? 1 : -1;
    },
    // 因子3：短期动量（5 根变化率）
    f_mom5: (i) => {
      if (i < 5) return 0;
      return c[i] > c[i - 5] ? 1 : -1;
    },
    // 因子4：RSI 超买超卖（反向）
    f_rsi: (i) => {
      const r = r14[i];
      if (r === null) return 0;
      if (r < 30) return 1;
      if (r > 70) return -1;
      return 0;
    },
    // 因子5：成交量配合度（放量且价涨=看多）
    f_vol: (i) => {
      if (!v24[i] || i < 1) return 0;
      const volUp = candles[i].v > v24[i] * 1.3;
      if (!volUp) return 0;
      return c[i] > c[i - 1] ? 1 : -1;
    },
    // 因子6：波动率状态（高波动时降低方向信心，返回 0）
    f_volregime: (i) => {
      if (!a14[i]) return 0;
      const rel = a14[i] / c[i];
      // 波动率极高 → 不投票
      return rel > 0.008 ? 0 : (c[i] > (e50[i] ?? c[i]) ? 1 : -1);
    },
  };
}

/** 用 N 个因子投票得到方向；同时返回净票数（信号强度）。 */
function vote(factors, i, enabled) {
  let score = 0;
  let used = 0;
  let votes = [];
  for (const [name, fn] of Object.entries(factors)) {
    if (enabled && !enabled.includes(name)) continue;
    const v = fn(i);
    votes.push({ name, v });
    score += v;
    if (v !== 0) used += 1;
  }
  return { score, used, votes };
}

const stat = (arr) => {
  const w = arr.filter((x) => x === 'win').length;
  const l = arr.filter((x) => x === 'lose').length;
  return { w, l, n: w + l, rate: w + l ? w / (w + l) : 0 };
};

async function main() {
  console.log('='.repeat(82));
  console.log('多因子判断系统：只用当时可见的信息决定方向');
  console.log('='.repeat(82));

  const candles = await fetchHistory({ symbol: SYMBOL, interval: '1h', bars: 8000 });
  const spec = await gate.contract(SYMBOL);
  const target = 1 / 25; // 25x
  const liq = target - Number(spec.maintenance_rate) - Math.abs(Number(spec.taker_fee_rate)) * 2;

  console.log(`样本 ${candles.length} 根 1h（${(candles.length / 24).toFixed(0)} 天）`);
  console.log(`25x：+${(target * 100).toFixed(2)}% 翻倍 / -${(liq * 100).toFixed(2)}% 爆仓，观察一周`);
  console.log('');

  const factors = buildFactors(candles);
  const start = 220;
  const end = candles.length - HORIZON;

  // ---------- 单因子表现 ----------
  console.log('-'.repeat(82));
  console.log('第一层：单个因子各自的胜率（看哪个真的有预测力）');
  console.log('-'.repeat(82));
  console.log(`${'因子'.padEnd(14)}|${'有观点次数'.padStart(12)}|${'看多胜率'.padStart(10)}|${'看空胜率'.padStart(10)}|${'信号差'.padStart(9)}`);
  console.log('-'.repeat(60));

  const factorTable = [];
  for (const name of Object.keys(factors)) {
    const longs = []; const shorts = [];
    for (let i = start; i < end; i += 1) {
      const v = factors[name](i);
      if (v === 1) longs.push(playBet(candles, i, 'long', target, liq));
      else if (v === -1) shorts.push(playBet(candles, i, 'short', target, liq));
    }
    const L = stat(longs); const S = stat(shorts);
    const diff = L.rate - S.rate;
    factorTable.push({ name, L, S, diff, total: L.n + S.n });
    console.log(
      `${name.padEnd(14)}|${String(L.n + S.n).padStart(12)}|${`${(L.rate * 100).toFixed(1)}%`.padStart(10)}|`
      + `${`${(S.rate * 100).toFixed(1)}%`.padStart(10)}|${`${(diff * 100).toFixed(1)}pp`.padStart(9)}`,
    );
  }

  console.log('');
  console.log('  信号差 = 看多胜率 − 看空胜率。若明显 >0，说明该因子方向判断有效。');

  // ---------- 组合投票 ----------
  console.log('');
  console.log('-'.repeat(82));
  console.log('第二层：多因子投票组合（净值 ≥ 阈值才下注）');
  console.log('-'.repeat(82));

  const combos = [
    { name: '全部因子', enabled: null, threshold: 1 },
    { name: '仅趋势类', enabled: ['f_trend', 'f_long'], threshold: 1 },
    { name: '趋势+动量', enabled: ['f_trend', 'f_long', 'f_mom5'], threshold: 2 },
    { name: '强共识(≥4)', enabled: null, threshold: 4 },
    { name: '强共识(≥3)', enabled: null, threshold: 3 },
  ];

  console.log(`${'组合'.padEnd(16)}|${'下注次数'.padStart(10)}|${'做多'.padStart(8)}|${'做空'.padStart(8)}|${'已决胜率'.padStart(10)}|${'净期望'.padStart(9)}`);
  console.log('-'.repeat(68));

  const comboResults = [];
  for (const cb of combos) {
    let longs = 0; let shorts = 0;
    const outcomes = [];
    for (let i = start; i < end; i += 1) {
      const { score } = vote(factors, i, cb.enabled);
      if (Math.abs(score) < cb.threshold) continue;
      const dir = score > 0 ? 'long' : 'short';
      if (dir === 'long') longs += 1; else shorts += 1;
      outcomes.push(playBet(candles, i, dir, target, liq));
    }
    const s = stat(outcomes);
    // 净期望：赢 +100%，输 -100%（满仓），所以期望 = 2*rate - 1
    const ev = 2 * s.rate - 1;
    comboResults.push({ name: cb.name, s, ev });
    console.log(
      `${cb.name.padEnd(16)}|${String(longs + shorts).padStart(10)}|${String(longs).padStart(8)}|${String(shorts).padStart(8)}|`
      + `${`${(s.rate * 100).toFixed(1)}%`.padStart(10)}|${`${(ev * 100).toFixed(1)}%`.padStart(9)}`,
    );
  }

  // ---------- 当前信号 ----------
  console.log('');
  console.log('-'.repeat(82));
  console.log('当前（最后一根 K 线）的信号');
  console.log('-'.repeat(82));
  const last = candles.length - 1;
  const cur = vote(factors, last, null);
  for (const v of cur.votes) {
    const label = v.v === 1 ? '看多' : v.v === -1 ? '看空' : '弃权';
    console.log(`  ${v.name.padEnd(14)} ${String(v.v).padStart(2)}  ${label}`);
  }
  console.log(`  ${'合计'.padEnd(14)} ${String(cur.score).padStart(2)}  → ${cur.score > 0 ? '做多' : cur.score < 0 ? '做空' : '无明显方向'}`);
  console.log(`  现价 ${candles[last].c.toFixed(0)}`);

  console.log('');
  console.log('='.repeat(82));
  console.log('结算');
  console.log('='.repeat(82));
  const bestFactor = [...factorTable].sort((a, b) => b.diff - a.diff)[0];
  const bestCombo = [...comboResults].sort((a, b) => b.s.rate - a.s.rate)[0];
  console.log(`  单因子里信号差最大的是 ${bestFactor.name}（${(bestFactor.diff * 100).toFixed(1)}pp）`);
  console.log(`  组合里胜率最高的是 ${bestCombo.name}（${(bestCombo.s.rate * 100).toFixed(1)}%，净期望 ${(bestCombo.ev * 100).toFixed(1)}%）`);
  console.log('');
  if (bestCombo.s.rate > 0.55) {
    console.log('  存在值得使用的组合。但仍需注意：这是样本内结果，样本外会衰减。');
  } else {
    console.log('  即使是表现最好的组合，胜率也未显著超过 55%。');
    console.log('  在 25x 满仓下，这意味着仍然接近抛硬币。');
  }
}

main().catch((e) => { console.error('失败:', e.message); process.exit(1); });
