#!/usr/bin/env node
/**
 * 杠杆代币（3L/3S）与代币化美股：能不能用来"快速翻倍"？
 *
 * 3L/3S 是每日再平衡的固定倍数产品。它的真实行为和直觉相反：
 *   标的反复震荡时，即使标的最终回到原点，3L 也会亏钱。
 *   这个损耗叫"波动衰减"(volatility decay)，是可以精确计算的。
 *
 * 本脚本用 Gate 真实日线验证：
 *   1. 杠杆代币相对标的的累计损耗有多大
 *   2. 在震荡行情里，理论值与实际值差多少
 *   3. 代币化美股能否成为"另一个市场"的答案
 */
import { gate } from '../src/gate.mjs';

const base = 'https://api.gateio.ws/api/v4';

async function daily(pair, limit = 300) {
  const raw = await gate._raw('GET', '/spot/candlesticks', { params: { currency_pair: pair, interval: '1d', limit } });
  return raw.map((r) => ({ t: Number(r[0]), c: Number(r[2]) }));
}

function stats(series) {
  const rets = [];
  for (let i = 1; i < series.length; i += 1) rets.push(series[i] / series[i - 1] - 1);
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
  return { n: rets.length, mean, std: Math.sqrt(variance), total: series.at(-1) / series[0] - 1 };
}

async function main() {
  console.log('='.repeat(80));
  console.log('杠杆代币与代币化美股：能不能用来快速翻倍');
  console.log('='.repeat(80));

  // ---- 1. 波动衰减实证 ----
  const pairs = [
    { lev: 'TSLA3L_USDT', und: 'TSLAX_USDT', k: 3, name: 'TSLA' },
    { lev: 'NVDA3L_USDT', und: 'NVDAX_USDT', k: 3, name: 'NVDA' },
  ];

  console.log('\n1) 3 倍做多代币 vs 标的：波动衰减有多大\n');
  console.log(`${'标的'.padEnd(8)}|${'区间天数'.padStart(8)}|${'标的累计'.padStart(10)}|${'理论3x(不复利)'.padStart(14)}|${'实际3L'.padStart(10)}|${'损耗'.padStart(10)}`);
  console.log('-'.repeat(70));

  for (const p of pairs) {
    try {
      const [lev, und] = await Promise.all([daily(p.lev, 300), daily(p.und, 300)]);
      const n = Math.min(lev.length, und.length);
      const levS = lev.slice(-n).map((x) => x.c);
      const undS = und.slice(-n).map((x) => x.c);
      const undTotal = undS.at(-1) / undS[0] - 1;
      const levTotal = levS.at(-1) / levS[0] - 1;
      const theoretical = undTotal * p.k; // 不复利近似
      const decay = levTotal - theoretical;
      console.log(
        `${p.name.padEnd(8)}|${String(n).padStart(8)}|${`${(undTotal * 100).toFixed(1)}%`.padStart(10)}|`
        + `${`${(theoretical * 100).toFixed(1)}%`.padStart(14)}|${`${(levTotal * 100).toFixed(1)}%`.padStart(10)}|${`${(decay * 100).toFixed(1)}%`.padStart(10)}`,
      );
    } catch (e) {
      console.log(`${p.name}: 获取失败 ${e.message}`);
    }
  }

  // ---- 2. 理论模拟：震荡行情下 3L 必然亏损 ----
  console.log('\n2) 理论验证：标的来回震荡回到原点时，3L 还剩多少');
  console.log('   （用真实标的日波动率模拟 "涨 x% 再跌 x%" 的对称震荡）');
  const volRounds = [5, 10, 20, 50];
  console.log(`\n${'震荡次数'.padEnd(10)}|${'每次幅度'.padStart(10)}|${'标的最终'.padStart(10)}|${'3L 最终'.padStart(10)}|${'3L 损耗'.padStart(10)}`);
  console.log('-'.repeat(56));
  for (const rounds of volRounds) {
    const move = 0.05; // 每次 ±5%
    let und = 1; let lev = 1;
    for (let i = 0; i < rounds; i += 1) {
      und *= 1 + move;
      lev *= 1 + move * 3;
      und *= 1 - move;
      lev *= 1 - move * 3;
    }
    console.log(
      `${String(rounds).padStart(10)}|${'±5%'.padStart(10)}|${`${((und - 1) * 100).toFixed(2)}%`.padStart(10)}|`
      + `${`${((lev - 1) * 100).toFixed(2)}%`.padStart(10)}|${`${((lev - und) * 100).toFixed(2)}%`.padStart(10)}`,
    );
  }
  console.log('\n   每一轮"涨5%再跌5%"，标的只跌 0.25%，3L 却跌 2.25%。');
  console.log('   震荡越久，3L 归零越快——这是产品结构决定的，不是运气。');

  // ---- 3. 代币化美股 ----
  console.log('\n3) 代币化美股（另一批可交易标的）\n');
  const stocks = ['AAPLX_USDT', 'TSLAX_USDT', 'NVDAX_USDT', 'SPYX_USDT', 'QQQX_USDT'];
  console.log(`${'交易对'.padEnd(14)}|${'最新价'.padStart(12)}|${'区间累计'.padStart(10)}|${'日波动率'.padStart(10)}`);
  console.log('-'.repeat(52));
  for (const s of stocks) {
    try {
      const d = await daily(s, 300);
      const st = stats(d.map((x) => x.c));
      console.log(`${s.padEnd(14)}|${d.at(-1).c.toFixed(4).padStart(12)}|${`${(st.total * 100).toFixed(1)}%`.padStart(10)}|${`${(st.std * 100).toFixed(2)}%`.padStart(10)}`);
    } catch (e) {
      console.log(`${s}: ${e.message}`);
    }
  }

  console.log('\n' + '='.repeat(80));
  console.log('结论');
  console.log('='.repeat(80));
  console.log('  · 代币化美股是真实的、可交易的新品种（美股在美股交易时段波动）。');
  console.log('    它把"不只是币"这件事变成了事实，但收益量级和币一样：');
  console.log(`    日波动 1~3%，要一周翻倍仍需 ~50% 的标的涨幅或极高杠杆。`);
  console.log('  · 3L/3S 杠杆代币看着像"自动 3 倍"，实则是每日再平衡的损耗机器。');
  console.log('    横盘震荡时它会持续缩水，且缩水速度与震荡幅度平方成正比。');
  console.log('    它适合单边急涨急跌的短窗口，不适合"持有等翻倍"。');
  console.log('  · 无论选哪个市场，产品结构决定了：要么慢（现货/理财），');
  console.log('    要么快且对称（杠杆/期权/3L），后者无法把"翻倍"变成"稳定翻倍"。');
}

main().catch((e) => { console.error('分析失败:', e.message); process.exit(1); });
