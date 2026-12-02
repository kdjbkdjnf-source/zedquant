#!/usr/bin/env node
/**
 * 盘前体检：把"我这点本金在 Gate 上到底能做什么"算成一页纸。
 * 用法: node scripts/doctor.mjs [本金人民币]
 */
import { runDoctor } from '../src/capacity.mjs';
import { config, hasCredentials } from '../src/config.mjs';

const cny = Number(process.argv[2] || 200);

console.log('环境检查');
console.log(`  API 凭证      ${hasCredentials() ? '已配置' : '未配置（只能跑只读/纸面模式）'}`);
console.log(`  交易标的      ${config.gate.contract}`);
console.log(`  交易时段      ${config.schedule.workStart}-${config.schedule.workEnd} ${config.schedule.timezone}`);
console.log(`  实盘开关      ${config.live.enabled ? '已开启' : '关闭'}`);
console.log('');

runDoctor({ cny }).catch((err) => {
  console.error('体检失败:', err.message);
  process.exit(1);
});
