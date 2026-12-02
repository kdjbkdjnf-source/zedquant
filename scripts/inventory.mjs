#!/usr/bin/env node
/**
 * Gate 平台产品盘点：除了币，还有什么。
 *
 * 目的：回答"是不是只有加密货币可以做"。结论是产品很多，
 * 但要判断的是——哪些能在 30 USDT 本金下、把本金放大（而不是躺着收利息）。
 *
 * 分两类看：
 *   A. 放大类（能翻倍，也能归零）：杠杆、期权、事件合约、代币化商品
 *   B. 收益类（不能翻倍，方向基本只往上）：理财、双币、结构化
 */
import { gate } from '../src/gate.mjs';

async function safe(label, fn) {
  try {
    return { label, ok: true, value: await fn() };
  } catch (e) {
    return { label, ok: false, error: e.message };
  }
}

async function main() {
  console.log('='.repeat(80));
  console.log('Gate 产品盘点：到底有多少种可以交易的东西');
  console.log('='.repeat(80));

  const [fut, del, spot, optU, optC, flash, earn] = await Promise.all([
    safe('永续', () => gate._raw('GET', '/futures/usdt/contracts', {})),
    safe('交割', () => gate._raw('GET', '/delivery/usdt/contracts', {})),
    safe('现货', () => gate._raw('GET', '/spot/currency_pairs', {})),
    safe('期权标的', () => gate._raw('GET', '/options/underlyings', {})),
    safe('期权合约', () => gate._raw('GET', '/options/contracts', { params: { underlying: 'BTC_USDT' } })),
    safe('闪兑', () => gate._raw('GET', '/flash_swap/currency_pairs', {})),
    safe('活期理财', () => gate._raw('GET', '/earn/uni/currencies', {})),
  ]);

  const rows = [];
  const push = (name, count, note) => rows.push({ name, count, note });

  if (fut.ok) push('USDT 永续合约', fut.value.length, `最高杠杆可达 ${Math.max(...fut.value.map((c) => Number(c.leverage_max) || 0))}x`);
  if (del.ok) push('交割合约', del.value.length, '周/季度交割，有到期日');
  if (spot.ok) push('现货交易对', spot.value.length, '直接买卖，无杠杆');
  if (optU.ok && optC.ok) push('期权', optC.value.length, `标的 ${optU.value.length} 个：${optU.value.map((u) => u.name.replace('_USDT', '')).join('/')}`);
  if (flash.ok) push('闪兑对', flash.value.length, '币币兑换，非投机');
  if (earn.ok) push('活期理财币种', (Array.isArray(earn.value) ? earn.value : []).length, '收利息，上限极低');

  console.log(`${'产品'.padEnd(18)}|${'数量'.padStart(8)}| 说明`);
  console.log('-'.repeat(78));
  for (const r of rows) {
    console.log(`${r.name.padEnd(18)}|${String(r.count).padStart(8)}| ${r.note}`);
  }

  // 商品类：不在币圈里的标的
  if (optU.ok) {
    const names = optU.value.map((u) => u.name);
    const commodity = names.filter((n) => /XAUT|CL_USDT|XAG|XAU/.test(n));
    console.log('\n' + '-'.repeat(78));
    console.log('非加密资产（代币化商品）');
    console.log('-'.repeat(78));
    const idx = optU.value;
    for (const c of commodity) {
      const u = idx.find((x) => x.name === c);
      console.log(`  ${c.padEnd(12)} 指数价 ${u.index_price}`);
    }
    console.log('  说明：XAUT = 代币化黄金，CL = WTI 原油。它们能交易，但波动远小于币，');
    console.log('        杠杆给得也低，用它们"一周翻倍"需要极大仓位，同样会爆仓。');

    // 检查商品在永续里的杠杆
    if (fut.ok) {
      const futMap = new Map(fut.value.map((c) => [c.name, c]));
      console.log('\n  对应永续合约的杠杆上限：');
      for (const c of commodity) {
        const f = futMap.get(c);
        if (f) console.log(`    ${c.padEnd(12)} 最高 ${f.leverage_max}x，24h 名义成交 ${Number(f.trade_size * f.quanto_multiplier * f.last_price / 1e6).toFixed(1)}M USDT`);
      }
    }
  }

  // 理财真实年化
  if (earn.ok) {
    const arr = Array.isArray(earn.value) ? earn.value : [];
    const usdt = arr.find((c) => String(c.currency).toUpperCase() === 'USDT');
    console.log('\n' + '-'.repeat(78));
    console.log('理财能提供多少');
    console.log('-'.repeat(78));
    if (usdt) {
      const minRate = Number(usdt.min_rate);
      const maxRate = Number(usdt.max_rate);
      console.log(`  USDT 活期日利率 ${minRate} ~ ${maxRate}`);
      console.log(`  折算年化 ${(minRate * 365 * 100).toFixed(2)}% ~ ${(maxRate * 365 * 100).toFixed(2)}%`);
      console.log(`  30 USDT 放一年利息约 ${(30 * maxRate * 365).toFixed(3)} USDT（约 ${(30 * maxRate * 365 * 6.68).toFixed(2)} RMB）`);
      console.log('  结论：理财是"不会翻倍"的那一类，方向对但速度差了几个数量级。');
    }
  }

  console.log('\n' + '='.repeat(80));
  console.log('归纳');
  console.log('='.repeat(80));
  console.log('  能翻倍的（A 类，同时也能归零）：永续杠杆、交割杠杆、期权、事件合约');
  console.log('  不能翻倍的（B 类，只往上）：活期理财、双币、结构化、闪兑');
  console.log('');
  console.log('  你要求的"每周翻倍"只可能落在 A 类。而 A 类的每一种，');
  console.log('  数学结构都是同一个：「押注 → 赢了资金变大 → 押更大 → 直到归零」。');
  console.log('  这不是选品种能绕开的，是这类产品的共同性质。');
  console.log('');
  console.log('  已有实证（用 BTC 近 125 天真实 1h K 线）：');
  console.log('    · 杠杆：各档翻倍胜率 39~46%，接近抛硬币，手续费使其偏负');
  console.log('    · 期权：裸买虚值彩票，净利润全部来自 3 笔撞大运，去掉后为负');
  console.log('    · 事件合约：赔率约 0.95:1，需要连续 24 次全胜才能翻倍');
}

main().catch((e) => { console.error('盘点失败:', e.message); process.exit(1); });
