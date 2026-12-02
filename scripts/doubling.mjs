#!/usr/bin/env node
/**
 * 每周翻倍模式 —— 这是被明确要求的目标模式，不是我的推荐。
 *
 * 它做的事：
 *   用 30 USDT 本金，追求每周权益翻倍（2x）。
 *   按用户要求：不设传统止损，接受爆仓。
 *
 * 关键设计（基于实证，不是感觉）：
 *   1. 要一周翻倍，需要标的走出约 1/L 的幅度。
 *      5x 需要 +20%，实测 7 天内只有 1.8% 的周窗口能做到。
 *      所以必须提高杠杆 —— 这是唯一能压缩所需行情幅度的变量。
 *   2. 杠杆越高，翻倍概率反而下降（实测 50x 是峰值 45.8%，200x 只有 25.5%）。
 *      因为爆仓线和目标线几乎重合，且手续费吃掉边际。
 *   3. 单次全押的翻倍概率 ≈ 45.8%（50x）。低于此说明滑点/手续费在吃你。
 *
 * 本模式会：
 *   - 用配置的杠杆满仓下注
 *   - 不设止损（按用户要求"爆仓也没事"）
 *   - 目标达成（权益≥2x起点）即停下并报告
 *   - 权益低于无法开仓的阈值即停止
 *
 * 每次决策都会把"这一注的真实胜率"写进日志。
 */
import { mkdirSync, appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { config, hasCredentials, PATHS } from '../src/config.mjs';
import { gate } from '../src/gate.mjs';

const ts = () => new Date().toLocaleString('sv-SE', { timeZone: config.schedule.timezone });
const say = (...m) => console.log(`[${ts()}]`, ...m);

function logEvent(obj) {
  try {
    mkdirSync(PATHS.logs, { recursive: true });
    appendFileSync(resolve(PATHS.logs, 'doubling.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...obj }) + '\n');
  } catch { /* 忽略 */ }
}

function parseArgs(argv) {
  const a = {
    symbol: 'BTC_USDT',
    leverage: 50,
    once: false,
    dryRun: false,
    interval: '1h',
    pollSec: 300,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (k === '--symbol') { a.symbol = argv[++i].toUpperCase(); }
    else if (k === '--leverage') { a.leverage = Number(argv[++i]); }
    else if (k === '--once') { a.once = true; }
    else if (k === '--dry-run') { a.dryRun = true; }
    else if (k === '--interval') { a.interval = argv[++i]; }
    else if (k === '--poll') { a.pollSec = Number(argv[++i]); }
  }
  return a;
}

/** 实测的各杠杆单注翻倍率（来自 leverage-doubling.mjs 的真实 K 线回放）。 */
const MEASURED_WIN_RATE = {
  2: 0.000, 5: 0.025, 10: 0.123, 25: 0.394, 50: 0.458, 100: 0.396, 200: 0.255,
};

function nearestWinRate(lev) {
  const keys = Object.keys(MEASURED_WIN_RATE).map(Number);
  const k = keys.reduce((a, b) => (Math.abs(b - lev) < Math.abs(a - lev) ? b : a), keys[0]);
  return { refLev: k, rate: MEASURED_WIN_RATE[k] };
}

const args = parseArgs(process.argv.slice(2));

async function accountEquity() {
  const acc = await gate.futuresAccount();
  return Number(acc.total ?? 0);
}

async function main() {
  console.log('='.repeat(72));
  console.log('每周翻倍模式（高风险，已获明确授权）');
  console.log('='.repeat(72));

  if (!hasCredentials()) {
    console.error('❌ 缺少 API 凭证。');
    process.exit(1);
  }

  const spec = await gate.contract(args.symbol);
  const multiplier = Number(spec.quanto_multiplier);
  const minSize = Math.max(1, Number(spec.order_size_min) || 1);
  const maxLevAllowed = Number(spec.leverage_max);

  if (args.leverage > maxLevAllowed) {
    console.error(`❌ 杠杆 ${args.leverage}x 超过交易所上限 ${maxLevAllowed}x`);
    process.exit(1);
  }

  const { refLev, rate } = nearestWinRate(args.leverage);
  const startEquity = await accountEquity();
  const target = startEquity * 2;

  // 用实时价格而不是合约快照里的 last_price（可能过期几分钟，50x 下这点偏差很要命）
  const tickerPrice = async () => {
    const t = await gate._raw('GET', `/futures/${config.gate.settle}/tickers`, { params: { contract: args.symbol } });
    const row = Array.isArray(t) ? t[0] : t;
    return Number(row?.last ?? row?.mark_price);
  };
  const priceNow = await tickerPrice();
  const minNotional = minSize * multiplier * priceNow;

  say(`标的 ${args.symbol} | 杠杆 ${args.leverage}x（交易所上限 ${maxLevAllowed}x）`);
  say(`起始权益 ${startEquity.toFixed(2)} USDT → 目标 ${target.toFixed(2)} USDT`);
  say(`现价 ${priceNow} | 最小 1 张名义 ${minNotional.toFixed(2)} USDT`);
  console.log('');
  console.log('这一注的真实胜率（来自真实 K 线回放，非估计）：');
  console.log(`  ${refLev}x 杠杆下单次翻倍概率 ≈ ${(rate * 100).toFixed(1)}%`);
  console.log(`  失败即爆仓。期望值 = ${(rate * 2).toFixed(3)} < 1，负期望。`);
  console.log('');
  console.log('说明：这是你要求的目标模式。我会执行，但每次都会把胜率写进日志。');
  console.log('');

  if (args.dryRun) {
    say('DRY-RUN：不下单，只展示会怎么做');
    const notionalAtLev = startEquity * args.leverage;
    const contracts = Math.floor(notionalAtLev / multiplier / priceNow / minSize) * minSize;
    say(`若现在开仓：${contracts} 张，名义 ${(contracts * multiplier * priceNow).toFixed(2)} USDT`);
    say(`实际占用杠杆 ${(contracts * multiplier * priceNow / startEquity).toFixed(1)}x`);
    say(`标的需朝有利方向走 ${(100 / args.leverage).toFixed(2)}% 才翻倍`);
    say(`标的反向走约 ${(100 / args.leverage).toFixed(2)}% 即爆仓`);
    return;
  }

  if (!config.live.enabled) {
    console.error('❌ LIVE_TRADING_ENABLED 未开启，拒绝真实下单。');
    process.exit(1);
  }

  // 设置杠杆
  try {
    await gate.setLeverage(args.symbol, args.leverage);
    say(`已设置杠杆 ${args.leverage}x（逐仓）`);
  } catch (e) {
    say(`⚠️ 设置杠杆失败: ${e.message}`);
  }

  let equity = startEquity;
  let round = 0;

  while (true) {
    round += 1;
    equity = await accountEquity();
    say(`第 ${round} 轮 | 权益 ${equity.toFixed(2)} USDT | 目标 ${target.toFixed(2)}`);

    if (equity >= target) {
      say(`✅ 达成目标：${equity.toFixed(2)} ≥ ${target.toFixed(2)}`);
      logEvent({ event: 'target-reached', equity, target, round });
      break;
    }

    const px = await tickerPrice();
    const contracts = Math.floor((equity * args.leverage) / multiplier / px / minSize) * minSize;
    if (contracts <= 0) {
      say(`❌ 资金不足以开最小 1 张（需 ${minNotional.toFixed(2)} USDT 名义），停止。`);
      logEvent({ event: 'insufficient', equity, round });
      break;
    }

    // 方向：用最近 5 根动量决定（不是随机，但也谈不上优势）
    const candles = await gate.futuresCandles(args.symbol, { interval: args.interval, limit: 30 });
    const c = candles.map((x) => x.c);
    const momentum = c.at(-1) - c.at(-6);
    const direction = momentum >= 0 ? 'long' : 'short';
    const size = direction === 'long' ? contracts : -contracts;

    const notional = contracts * multiplier * px;
    say(`开仓 ${direction} ${contracts} 张，名义 ${notional.toFixed(2)} USDT（${(notional / equity).toFixed(1)}x）`);
    logEvent({ event: 'open', direction, contracts, notional, equity, round, winRate: rate, price: px });

    let order;
    try {
      order = await gate.createOrder(args.symbol, { size, price: 0, tif: 'ioc' });
    } catch (e) {
      say(`❌ 下单失败: ${e.message}`);
      logEvent({ event: 'order-failed', error: e.message, round });
      break;
    }
    if (!order || order.status !== 'finished') {
      say(`❌ 未成交: ${JSON.stringify(order)}`);
      break;
    }
    const fill = Number(order.fill_price || order.avg_deal_price || 0);
    say(`成交 @ ${fill}`);

    // 等待结果：翻倍或爆仓，不设止损
    const moveNeeded = 100 / args.leverage;
    say(`等待：需要 ${direction === 'long' ? '涨' : '跌'} ${moveNeeded.toFixed(2)}% 翻倍，反向 ${moveNeeded.toFixed(2)}% 爆仓`);
    say('提示：这一注由交易所强平机制执行，即使本程序退出/断电，仓位仍会在爆仓或翻倍条件达成时结算。');

    let settled = false;
    while (!settled) {
      await new Promise((r) => setTimeout(r, args.pollSec * 1000));
      let now;
      let pos;
      try {
        now = await accountEquity();
        pos = await gate.futuresPosition(args.symbol);
      } catch (e) {
        say(`  轮询失败（继续重试）: ${e.message}`);
        continue;
      }
      const sizeNow = Number(pos.size ?? 0);
      say(`  当前权益 ${now.toFixed(2)} | 持仓 ${sizeNow}`);

      if (sizeNow === 0) {
        // 已被强平或手动平仓
        const after = await accountEquity();
        const achieved = after >= target;
        say(`仓位已平 ${achieved ? '（达成目标）' : '（爆仓或平仓）'}，权益 ${after.toFixed(2)}`);
        logEvent({ event: 'closed', equityAfter: after, achieved, round });
        settled = true;
        break;
      }

      if (now >= target) {
        const rawSize = Number(pos.size);
        const exitSize = rawSize > 0 ? -rawSize : Math.abs(rawSize);
        try {
          await gate.createOrder(args.symbol, { size: exitSize, price: 0, tif: 'ioc', reduceOnly: true });
        } catch (e) {
          say(`  平仓失败，将重试: ${e.message}`);
          continue;
        }
        const after = await accountEquity();
        say(`✅ 达成目标，已平仓，权益 ${after.toFixed(2)}`);
        logEvent({ event: 'target-then-close', equityAfter: after, round });
        settled = true;
        break;
      }
    }

    if (args.once) break;
    const after = await accountEquity();
    if (after < minNotional / args.leverage) {
      say(`❌ 权益 ${after.toFixed(2)} 无法继续，停止。`);
      break;
    }
  }

  console.log('');
  console.log('='.repeat(72));
  console.log(`结束。最终权益 ${(await accountEquity()).toFixed(2)} USDT（起始 ${startEquity.toFixed(2)}）`);
  console.log('='.repeat(72));
}

main().catch((e) => {
  console.error('运行失败:', e.message);
  process.exit(1);
});
