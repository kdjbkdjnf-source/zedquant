#!/usr/bin/env node
/**
 * 实盘运行入口。
 *
 *   node scripts/live-run.mjs --check          只做自检，不下单
 *   node scripts/live-run.mjs --once           跑一轮就退出（推荐先这样验证）
 *   node scripts/live-run.mjs                  持续运行，交易时段内循环
 *
 * 安全设计：
 *   - 必须显式设置 LIVE_TRADING_ENABLED=true 才允许真实下单
 *   - 启动先自检 + 同步真实持仓（接管而不是叠加）
 *   - 每次开仓立刻挂交易所侧止损；挂不上就平仓
 *   - Ctrl+C / 退出信号：默认平仓，可用 --keep 保留仓位
 *   - 交易时段外不开新仓，但会继续管理已有仓位
 */
import { mkdirSync, appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { config, hasCredentials, PATHS } from '../src/config.mjs';
import { gate } from '../src/gate.mjs';
import { LiveExecutor } from '../src/live.mjs';
import { isWithinWorkWindow } from '../src/risk.mjs';
import { strategies } from '../src/strategy.mjs';

function parseArgs(argv) {
  const a = {
    symbol: config.gate.contract,
    strategy: 'donchian',
    interval: '15m',
    bars: 300,
    pollSec: 60,
    once: false,
    check: false,
    keep: false,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (k === '--symbol') { a.symbol = argv[++i].toUpperCase(); i += 0; }
    else if (k === '--strategy') { a.strategy = argv[++i]; }
    else if (k === '--interval') { a.interval = argv[++i]; }
    else if (k === '--bars') { a.bars = Number(argv[++i]); }
    else if (k === '--poll') { a.pollSec = Number(argv[++i]); }
    else if (k === '--once') { a.once = true; }
    else if (k === '--check') { a.check = true; }
    else if (k === '--keep') { a.keep = true; }
    else if (k === '--dry-run') { a.dryRun = true; }
  }
  return a;
}

const ts = () => new Date().toLocaleString('sv-SE', { timeZone: config.schedule.timezone });
const say = (...m) => console.log(`[${ts()}]`, ...m);

function logEvent(obj) {
  try {
    mkdirSync(PATHS.logs, { recursive: true });
    appendFileSync(resolve(PATHS.logs, 'live.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...obj }) + '\n');
  } catch { /* 日志失败不应中断交易 */ }
}

const args = parseArgs(process.argv.slice(2));

async function main() {
  console.log('='.repeat(70));
  console.log('Gate 实盘执行器');
  console.log('='.repeat(70));

  if (!hasCredentials()) {
    console.error('❌ 缺少 API 凭证。请在 .env 中填写 GATE_KEY / GATE_SECRET');
    process.exit(1);
  }
  if (!args.check && !config.live.enabled && !args.dryRun) {
    console.error('❌ 实盘开关未开启。请在 .env 中设置 LIVE_TRADING_ENABLED=true');
    console.error('   想先看会发生什么，可用 --dry-run（只打印决策，不下单）');
    process.exit(1);
  }

  const strategy = strategies[args.strategy];
  if (!strategy) {
    console.error(`❌ 未知策略: ${args.strategy}，可选: ${Object.keys(strategies).join(', ')}`);
    process.exit(1);
  }

  const executor = new LiveExecutor({
    symbol: args.symbol,
    strategy,
    strategyKey: args.strategy,
    risk: config.risk,
    schedule: config.schedule,
    exec: config.exec,
  });

  await executor.init();

  say(`标的 ${args.symbol} | 策略 ${args.strategy} | 周期 ${args.interval}`);
  say(`权益 ${executor.equity} USDT | 当前持仓: ${executor.describe()}`);
  say(`杠杆 ${config.exec.exchangeLeverage}x（逐仓）| 单笔风险 ${(config.risk.riskPerTradePct * 100).toFixed(1)}%`);
  say(`交易时段 ${config.schedule.workStart}-${config.schedule.workEnd} ${config.schedule.timezone}`);
  if (args.dryRun) say('⚠️ DRY-RUN：只输出决策，不会发送任何订单');

  if (args.check) {
    say('自检模式结束。');
    return;
  }

  let running = true;
  const shutdown = async (sig) => {
    if (!running) return;
    running = false;
    say(`收到 ${sig}，正在退出...`);
    if (executor.position && !args.keep) {
      say(`当前持仓: ${executor.describe()}`);
      say('默认会平仓以避免无人看管。若想保留，请用 --keep 启动。');
      try {
        const r = await executor.emergencyFlatten('程序退出');
        say(`已平仓: ${JSON.stringify(r)}`);
      } catch (e) {
        say(`❌ 平仓失败，请立即手动处理: ${e.message}`);
      }
    } else if (executor.position) {
      say(`--keep 模式：保留仓位 ${executor.describe()}，交易所侧止损单仍然有效`);
    }
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  while (running) {
    try {
      const candles = await gate.futuresCandles(args.symbol, { interval: args.interval, limit: args.bars });
      if (!candles.length) throw new Error('获取 K 线失败');
      if (!candles.at(-1).closed) candles.pop();

      if (args.dryRun) {
        const i = candles.length - 1;
        const sig = executor.strategy.signal(candles, i);
        const inWin = isWithinWorkWindow(new Date(), config.schedule);
        say(`DRY-RUN 价格=${candles[i].c} 时段内=${inWin} 信号=${sig ? `${sig.direction}@${sig.stopPrice.toFixed(2)}` : '无'} 持仓=${executor.describe()}`);
      } else {
        const result = await executor.tick(candles, { now: new Date() });
        logEvent({ symbol: args.symbol, result });
        if (result.action === 'hold' || result.action === 'none') {
          say(`${result.action} | 价格 ${result.price} | 权益 ${executor.equity.toFixed(2)} | ${executor.describe()}`);
        } else {
          say(`${result.action} ${JSON.stringify(result)}`);
        }
        if (result.action === 'halted') {
          say('⛔ 风控停机，停止循环。需要人工检查后重置状态。');
          break;
        }
      }

      if (args.once) break;
      await new Promise((r) => setTimeout(r, args.pollSec * 1000));
    } catch (e) {
      say(`运行异常: ${e.message}`);
      logEvent({ symbol: args.symbol, error: e.message });
      // 实盘有仓位时出异常，优先保护
      if (executor.position) {
        say('持有仓位且出现异常，尝试紧急平仓...');
        try {
          const candles2 = await gate.futuresCandles(args.symbol, { interval: args.interval, limit: 5 });
          void candles2;
          const r = await executor.emergencyFlatten('运行异常');
          say(`已平仓: ${JSON.stringify(r)}`);
        } catch (e2) {
          say(`❌ 紧急平仓失败，请立即人工处理: ${e2.message}`);
        }
        break;
      }
      if (args.once) process.exit(1);
      await new Promise((r) => setTimeout(r, 15000));
    }
  }
}

main().catch((e) => {
  console.error('启动失败:', e.message);
  process.exit(1);
});
