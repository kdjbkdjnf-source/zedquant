#!/usr/bin/env node
/**
 * 方向逻辑到底有没有用？—— 用真实数据检验
 *
 * 背景：用户问"为什么非要设计个逻辑"。
 * 这是个好问题：如果所有方向规则都一样，那"逻辑"就是装样子。
 *
 * 检验方法：在 25x 下（需 +4.00% 翻倍，-3.55% 爆仓），
 * 用不同规则决定做多还是做空，看一周内的真实胜率。
 *
 * 如果各种规则的结果都在同一个区间内，说明：
 *   方向判断对结局几乎没有影响 —— 那么"设计逻辑"确实是多余的。
 */
import { fetchHistory } from '../src/backtest.mjs';
import { gate } from '../src/gate.mjs';
import { ema, rsi, closes as toCloses } from '../src/indicators.mjs';

const SYMBOL = 'BTC_USDT';
const LEVERAGE = 25;
const HORIZON = 168; // 一周，1h K 线

/** 判断在 i 时刻按某规则的方向：'long' | 'short' | null */
const RULES = {
  // 永远做多（基准：什么都不想）
  一直做多: () => 'long',
  // 永远做空
  一直做空: () => 'short',
  // 我原来写的：5 根动量
  '5根动量': (c, i) => (c[i] > c[i - 5] ? 'long' : 'short'),
  // 更长的动量
  '21根动量': (c, i) => (c[i] > c[i - 21] ? 'long' : 'short'),
  // 上一根 K 线方向（追涨杀跌）
  上一根方向: (c, i) => (c[i] > c[i - 1] ? 'long' : 'short'),
  // 反向动量（抄底摸顶）
  反向5根: (c, i) => (c[i] > c[i - 5] ? 'short' : 'long'),
};

/** 用日线 EMA20 判趋势 */
RULES['EMA20趋势'] = (c, i, ctx) => {
  const e = ctx.ema20;
  if (e[i] === null) return 'long';
  return c[i] > e[i] ? 'long' : 'short';
};

/** RSI 超卖做多、超买做空 */
RULES['RSI反转'] = (c, i, ctx) => {
  const r = ctx.rsi14[i];
  if (r === null) return 'long';
  if (r < 30) return 'long';
  if (r > 70) return 'short';
  return c[i] > c[i - 1] ? 'long' : 'short';
};

async function main() {
  console.log('='.repeat(78));
  console.log('方向逻辑到底有没有用？（真实 BTC 1h K 线，25x，一周窗口）');
  console.log('='.repeat(78));

  const candles = await fetchHistory({ symbol: SYMBOL, interval: '1h', bars: 3000 });
  const spec = await gate.contract(SYMBOL);
  const mmr = Number(spec.maintenance_rate);
  const fee = Math.abs(Number(spec.taker_fee_rate));
  const target = 1 / LEVERAGE;
  const liq = target - mmr - fee * 2;

  const c = toCloses(candles);
  const ctx = { ema20: ema(c, 200), rsi14: rsi(c, 14) };

  console.log(`样本 ${candles.length} 根 | 25x：+${(target * 100).toFixed(2)}% 翻倍 / -${(liq * 100).toFixed(2)}% 爆仓`);
  console.log('');

  // 统计每种规则的胜率
  const results = [];
  for (const [name, rule] of Object.entries(RULES)) {
    let win = 0; let lose = 0; let undecided = 0;
    const start = Math.max(30, 0);

    for (let i = start; i < candles.length - HORIZON; i += 1) {
      const dir = rule(c, i, ctx);
      if (!dir) continue;
      const entry = c[i];
      const up = entry * (1 + target);
      const down = entry * (1 - liq);
      let outcome = null;

      for (let j = i + 1; j <= i + HORIZON; j += 1) {
        const b = candles[j];
        const hitUp = b.h >= up;
        const hitDown = b.l <= down;
        if (dir === 'long') {
          if (hitDown && hitUp) { outcome = 'lose'; break; }
          if (hitUp) { outcome = 'win'; break; }
          if (hitDown) { outcome = 'lose'; break; }
        } else {
          if (hitDown && hitUp) { outcome = 'lose'; break; }
          if (hitDown) { outcome = 'win'; break; }
          if (hitUp) { outcome = 'lose'; break; }
        }
      }

      if (outcome === 'win') win += 1;
      else if (outcome === 'lose') lose += 1;
      else undecided += 1;
    }

    const decided = win + lose;
    results.push({ name, win, lose, undecided, decided, rate: decided ? win / decided : 0 });
  }

  console.log(`${'方向规则'.padEnd(14)}|${'翻倍'.padStart(7)}|${'爆仓'.padStart(7)}|${'未决'.padStart(7)}|${'胜率(已决)'.padStart(12)}`);
  console.log('-'.repeat(56));
  for (const r of results.sort((a, b) => b.rate - a.rate)) {
    console.log(
      `${r.name.padEnd(14)}|${String(r.win).padStart(7)}|${String(r.lose).padStart(7)}|${String(r.undecided).padStart(7)}|`
      + `${`${(r.rate * 100).toFixed(2)}%`.padStart(12)}`,
    );
  }

  const rates = results.map((r) => r.rate);
  const best = Math.max(...rates);
  const worst = Math.min(...rates);
  const avg = rates.reduce((a, b) => a + b, 0) / rates.length;
  const spread = best - worst;

  console.log('');
  console.log('-'.repeat(78));
  console.log('结论');
  console.log('-'.repeat(78));
  console.log(`  最好 ${(best * 100).toFixed(2)}%，最差 ${(worst * 100).toFixed(2)}%，平均 ${(avg * 100).toFixed(2)}%`);
  console.log(`  各种规则之间的差距：${(spread * 100).toFixed(2)} 个百分点`);
  console.log('');
  if (spread < 0.08) {
    console.log('  ⚠️ 差距很小。这说明：方向规则对结局几乎没有影响。');
    console.log('  25x 满仓时，成败由波动路径决定，不由你怎么判断方向决定。');
    console.log('  所以"设计一个聪明的方向逻辑"在这里是无效功——用户问得对。');
  } else {
    console.log('  规则之间有明显差异，说明方向判断确实会影响结果。');
  }
  console.log('');
}

main().catch((e) => { console.error('检验失败:', e.message); process.exit(1); });
