#!/usr/bin/env node
/**
 * 一键演示：跑通整条链路，并输出可直接阅读的结论。
 * 用法: node scripts/demo.mjs
 */
import { execFileSync } from 'node:child_process';

const run = (script, args = []) => {
  try {
    const out = execFileSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 180000 });
    return out;
  } catch (e) {
    return (e.stdout || '') + (e.stderr || '');
  }
};

console.log('GATA — 200 RMB 本金交易系统\n');
console.log('本演示依次执行：\n  1) 盘前体检（真实 Gate 规格 + 你的本金）\n  2) 历史回测（真实 K 线）\n  3) 现实检验（每周翻倍是否可能）\n');
console.log('='.repeat(78));
console.log('第 1 步 / 3：盘前体检');
console.log('='.repeat(78));
console.log(run('scripts/doctor.mjs', ['200']));

console.log('\n' + '='.repeat(78));
console.log('第 2 步 / 3：用 Gate 真实历史 K 线回测');
console.log('='.repeat(78));
console.log(run('scripts/backtest.mjs', ['BTC_USDT', '2000']));

console.log('\n' + '='.repeat(78));
console.log('第 3 步 / 3：现实检验');
console.log('='.repeat(78));
console.log(run('scripts/reality.mjs', ['--equity', '30', '--risk', '2', '--win', '45', '--rr', '1.5', '--trades', '10', '--weeks', '8', '--sims', '20000']));
