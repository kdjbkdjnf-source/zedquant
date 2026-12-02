#!/usr/bin/env node
/**
 * 用 Gate 真实历史数据回测全部策略，检验"每周翻倍"到底可不可能。
 * 用法: node scripts/backtest.mjs [标的] [K线数量]
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { PATHS, config } from '../src/config.mjs';
import { createBacktester, fetchHistory, strategies } from '../src/backtest.mjs';

const symbol = (process.argv[2] || 'BTC_USDT').toUpperCase();
const bars = Number(process.argv[3] || 3000);

function row(name, r) {
  const w = r.weeklyReturnPct === null ? 'n/a' : `${r.weeklyReturnPct.toFixed(2)}%`;
  return [
    name.padEnd(14),
    String(r.trades).padStart(5),
    `${r.winRate.toFixed(1)}%`.padStart(7),
    (Number.isFinite(r.profitFactor) ? r.profitFactor.toFixed(2) : 'inf').padStart(6),
    `${r.totalReturnPct.toFixed(2)}%`.padStart(10),
    `${r.maxDrawdownPct.toFixed(2)}%`.padStart(9),
    w.padStart(9),
    r.halted ? '停机' : '',
  ].join(' | ');
}

const main = async () => {
  console.log(`拉取 ${symbol} 历史 K 线...`);
  const candles = await fetchHistory({ symbol, interval: '1h', bars, futures: false });
  console.log(`拿到 ${candles.length} 根 1h K 线，覆盖 ${candles[0] ? new Date(candles[0].t * 1000).toISOString().slice(0, 10) : '?'} ~ ${candles.at(-1) ? new Date(candles.at(-1).t * 1000).toISOString().slice(0, 10) : '?'}`);

  const spec = await (async () => {
    try { return await (await import('../src/gate.mjs')).gate.contract(symbol); } catch { return null; }
  })();
  const multiplier = spec ? Number(spec.quanto_multiplier) : 1;
  const minSize = spec ? Math.max(1, Number(spec.order_size_min) || 1) : 1;
  const takerFee = spec ? Math.abs(Number(spec.taker_fee_rate)) : 0.00075;

  const run = createBacktester();
  const results = {};
  const header = `${'策略'.padEnd(13)} | ${'交易'.padStart(4)} | ${'胜率'.padStart(6)} | ${'盈亏比'.padStart(5)} | ${'总收益'.padStart(9)} | ${'最大回撤'.padStart(8)} | ${'周化'.padStart(8)} |`;
  console.log('\n' + header);
  console.log('-'.repeat(header.length));

  for (const [key, strategy] of Object.entries(strategies)) {
    const r = run({
      candles,
      strategy,
      takerFee,
      multiplier,
      minSize,
      initialEquity: config.risk.startEquityUsdt,
    });
    results[key] = { summary: { ...r, tradeList: undefined, equityCurve: undefined }, trades: r.tradeList.length };
    console.log(row(key, r));
  }

  // 记录"翻倍需要多少周"
  console.log('\n' + '='.repeat(72));
  console.log('诚实结论');
  const any = Object.entries(results).map(([k, v]) => ({ k, ...v.summary }));
  const best = any.sort((a, b) => b.totalReturnPct - a.totalReturnPct)[0];
  console.log(`  数据区间约 ${(any[0].days / 7).toFixed(1)} 周`);
  console.log(`  表现最好的策略: ${best.k}，总计 ${best.totalReturnPct.toFixed(2)}%，最大回撤 ${best.maxDrawdownPct.toFixed(2)}%`);
  if (best.weeklyReturnPct !== null) {
    const need = 100;
    console.log(`  该策略周化收益 ${best.weeklyReturnPct.toFixed(2)}%，而你的目标是每周 +${need}%`);
    if (best.weeklyReturnPct < need) {
      const ratio = need / Math.max(best.weeklyReturnPct, 0.0001);
      console.log(`  差距：需要把收益再放大 ${ratio.toFixed(0)} 倍，同时回撤也会同比放大。`);
    }
  }
  console.log('\n  每周 +100% 意味着连续 4 周后资金 ×16，8 周 ×256，26 周 ×6700 万。');
  console.log('  任何真实策略都不具备这种可持续性——这不是策略问题，是算术问题。');

  mkdirSync(PATHS.reports, { recursive: true });
  const out = resolve(PATHS.reports, `backtest-${symbol}-${Date.now()}.json`);
  writeFileSync(out, JSON.stringify({ symbol, bars: candles.length, multiplier, takerFee, results }, null, 2));
  console.log(`\n完整结果已写入 ${out}`);
};

main().catch((e) => { console.error('回测失败:', e.message); process.exit(1); });
