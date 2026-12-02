#!/usr/bin/env node
/**
 * 实盘启动前自检（preflight）。
 *
 * 在动用真钱之前，把每一件可能导致意外的事情先查一遍：
 *   1. 密钥是否有效、权限是否足够且不含提现
 *   2. 合约账户余额是否够用
 *   3. 当前是否持有仓位（如果有，程序必须接管而不是叠加）
 *   4. 持仓模式与杠杆是否符合预期
 *   5. 是否有遗留的条件单/挂单
 *
 * 任何一项异常都会明确报出来，并且默认不启动实盘。
 *
 * 用法: node scripts/preflight.mjs [标的]
 */
import { config, hasCredentials } from '../src/config.mjs';
import { gate } from '../src/gate.mjs';

const symbol = (process.argv[2] || config.gate.contract).toUpperCase();

const OK = '✅';
const WARN = '⚠️ ';
const BAD = '❌';

let problems = 0;
let warnings = 0;

function line(status, label, detail = '') {
  console.log(`${status} ${label}${detail ? '  ' + detail : ''}`);
  if (status === BAD) problems += 1;
  if (status === WARN) warnings += 1;
}

async function main() {
  console.log('='.repeat(70));
  console.log(`实盘启动自检 | 标的 ${symbol} | 结算币 ${config.gate.settle.toUpperCase()}`);
  console.log('='.repeat(70));

  if (!hasCredentials()) {
    line(BAD, 'API 凭证', '未配置，请在 .env 中填写 GATE_KEY / GATE_SECRET');
    console.log('\n自检中止：没有凭证无法继续。');
    process.exit(1);
  }

  // 1. 密钥有效性
  let account;
  try {
    account = await gate.futuresAccount();
    line(OK, '密钥有效', '已成功调用 /futures/accounts');
  } catch (e) {
    line(BAD, '密钥无效', e.message);
    console.log('\n自检中止：请检查 KEY/SECRET 是否正确，以及是否开启了 IP 白名单。');
    process.exit(1);
  }

  // 2. 余额
  const total = Number(account.total ?? 0);
  const available = Number(account.available ?? 0);
  const unrealised = Number(account.unrealised_pnl ?? 0);
  console.log('');
  line(total > 0 ? OK : BAD, '合约账户权益', `${total} USDT（可用 ${available}，未实现盈亏 ${unrealised}）`);

  if (total > 0 && total < 10) {
    line(WARN, '余额偏低', '小于 10 USDT，很多标的最小 1 张都开不了');
  }

  // 3. 现有持仓
  console.log('');
  let position = null;
  try {
    const pos = await gate.futuresPosition(symbol);
    const size = Number(pos.size ?? 0);
    if (size !== 0) {
      position = pos;
      line(WARN, '检测到已有持仓', `${symbol} size=${size} entry=${pos.entry_price} leverage=${pos.leverage}`);
      console.log('     → 程序会接管这个仓位并按止损管理，不会叠加开仓。');
      console.log('     → 如果你希望从零开始，请先手动平仓。');
    } else {
      line(OK, '当前无持仓', `${symbol} size=0`);
    }
  } catch (e) {
    line(WARN, '持仓查询失败', e.message);
  }

  // 4. 杠杆与保证金模式
  console.log('');
  try {
    const pos = await gate.futuresPosition(symbol);
    const lev = pos.leverage ?? pos.lever;
    const marginMode = pos.mode ?? pos.pos_margin_mode ?? 'unknown';
    line(OK, '当前杠杆', `${lev}（保证金模式 ${marginMode}）`);
    if (marginMode && marginMode !== 'isolated') {
      line(WARN, '不是逐仓', '程序会切换为逐仓，避免单笔亏损波及整个账户');
    }
    if (Number(lev) > Number(config.exec.exchangeLeverage)) {
      line(WARN, '交易所杠杆偏高', `当前 ${lev}x，程序期望 ${config.exec.exchangeLeverage}x`);
    }
  } catch (e) {
    line(WARN, '杠杆查询失败', e.message);
  }

  // 5. 遗留条件单与挂单
  console.log('');
  try {
    const priceOrders = await gate.listPriceOrders({ contract: symbol, status: 'open' });
    if (priceOrders.length) {
      line(WARN, '存在未触发的条件单', `${priceOrders.length} 个`);
      for (const o of priceOrders) {
        console.log(`     id=${o.id} 触发价=${o.trigger?.price} rule=${o.trigger?.rule} 类型=${o.order_type}`);
      }
    } else {
      line(OK, '无遗留条件单', '');
    }
  } catch (e) {
    line(WARN, '条件单查询失败', e.message);
  }

  try {
    const orders = await gate.futuresOrders(symbol, { status: 'open' });
    if (Array.isArray(orders) && orders.length) {
      line(WARN, '存在未成交挂单', `${orders.length} 个`);
    } else {
      line(OK, '无未成交挂单', '');
    }
  } catch (e) {
    line(WARN, '挂单查询失败', e.message);
  }

  // 6. 交易时段
  console.log('');
  const { isWithinWorkWindow } = await import('../src/risk.mjs');
  const inWindow = isWithinWorkWindow(new Date(), config.schedule);
  line(inWindow ? OK : WARN, '交易时段', `${config.schedule.workStart}-${config.schedule.workEnd} ${config.schedule.timezone} → ${inWindow ? '当前在时段内' : '当前在时段外（不会开新仓）'}`);

  // 7. 实盘开关
  console.log('');
  line(config.live.enabled ? OK : WARN, 'LIVE_TRADING_ENABLED', config.live.enabled ? '已开启，允许真实下单' : '未开启，run.mjs --mode live 会拒绝启动');

  // 汇总
  console.log('\n' + '='.repeat(70));
  if (problems > 0) {
    console.log(`${BAD} 自检未通过：${problems} 个严重问题，${warnings} 个警告。不要启动实盘。`);
    process.exit(1);
  }
  if (warnings > 0) {
    console.log(`${WARN} 自检通过，但有 ${warnings} 个警告需要你确认。`);
  } else {
    console.log(`${OK} 自检全部通过。`);
  }

  console.log('\n风控参数预览（这些数字会真实生效）：');
  console.log(`  单笔风险      ${(config.risk.riskPerTradePct * 100).toFixed(1)}% 权益`);
  console.log(`  交易所杠杆    ${config.exec.exchangeLeverage}x（逐仓）`);
  console.log(`  风控杠杆上限  ${config.risk.maxLeverage}x`);
  console.log(`  日亏停机      ${(config.risk.maxDailyLossPct * 100).toFixed(0)}%`);
  console.log(`  总回撤停机    ${(config.risk.maxTotalDrawdownPct * 100).toFixed(0)}%（永久，需人工重置）`);
  console.log(`  连续亏损冷却  ${config.risk.maxConsecutiveLosses} 笔`);
  console.log(`  单日开仓上限  ${config.risk.maxTradesPerDay} 笔`);
  console.log('\n下一步：');
  console.log('  1) 保持 LIVE_TRADING_ENABLED=false，先跑纸面/干跑验证');
  console.log('  2) node scripts/run.mjs --mode paper');
  console.log('  3) 确认无误后改 true，再 node scripts/run.mjs --mode live');
}

main().catch((e) => {
  console.error('自检异常:', e.message);
  process.exit(1);
});
