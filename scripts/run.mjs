#!/usr/bin/env node
/**
 * 运行入口。
 *   node scripts/run.mjs --mode paper           纸面实时模拟（不需要密钥）
 *   node scripts/run.mjs --mode live            实盘（需要密钥，且 LIVE_TRADING_ENABLED=true）
 *   node scripts/run.mjs --mode paper --once    只跑一轮，便于测试
 *
 * 交易时段外（默认 08:30-21:30 Asia/Shanghai）自动休眠，不做任何下单。
 */
import { config, hasCredentials } from '../src/config.mjs';
import { gate } from '../src/gate.mjs';
import { TradingEngine, PaperBroker, LiveBroker } from '../src/engine.mjs';
import { isWithinWorkWindow } from '../src/risk.mjs';

function parseArgs(argv) {
  const args = { mode: 'paper', once: false, strategy: 'donchian', interval: '15m', bars: 400, pollSec: 60, symbol: config.gate.contract };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--mode') args.mode = argv[++i];
    else if (a === '--once') args.once = true;
    else if (a === '--strategy') args.strategy = argv[++i];
    else if (a === '--interval') args.interval = argv[++i];
    else if (a === '--bars') args.bars = Number(argv[++i]);
    else if (a === '--poll') args.pollSec = Number(argv[++i]);
    else if (a === '--symbol') args.symbol = argv[++i].toUpperCase();
  }
  return args;
}

const ts = () => new Date().toLocaleString('sv-SE', { timeZone: config.schedule.timezone });
const say = (...m) => console.log(`[${ts()}]`, ...m);

const args = parseArgs(process.argv.slice(2));

async function main() {
  if (!['paper', 'live'].includes(args.mode)) {
    console.error('--mode 只能是 paper 或 live');
    process.exit(1);
  }
  if (args.mode === 'live') {
    if (!hasCredentials()) {
      console.error('实盘模式需要 API 凭证：请在 .env 中填写 GATE_KEY / GATE_SECRET');
      process.exit(1);
    }
    if (!config.live.enabled) {
      console.error('实盘被安全开关挡住：请在 .env 中设置 LIVE_TRADING_ENABLED=true');
      process.exit(1);
    }
  }

  const spec = await gate.contract(args.symbol);
  const multiplier = Number(spec.quanto_multiplier);
  const takerFee = Math.abs(Number(spec.taker_fee_rate));

  let equity = config.risk.startEquityUsdt;
  if (args.mode === 'live') {
    const acc = await gate.futuresAccount();
    equity = Number(acc.total);
    say(`实盘账户权益: ${equity} USDT`);
  }

  const broker = args.mode === 'paper'
    ? new PaperBroker({ equity, multiplier, takerFee })
    : new LiveBroker({ multiplier, takerFee, contract: args.symbol });

  const engine = new TradingEngine({
    mode: args.mode,
    strategyKey: args.strategy,
    symbol: args.symbol,
    broker,
    risk: config.risk,
    schedule: config.schedule,
  });

  say(`启动 ${args.mode.toUpperCase()} 模式 | 标的 ${args.symbol} | 策略 ${args.strategy} | 周期 ${args.interval}`);
  say(`交易时段 ${config.schedule.workStart}-${config.schedule.workEnd} ${config.schedule.timezone}`);
  say(`单笔风险 ${(config.risk.riskPerTradePct * 100).toFixed(1)}% | 日亏上限 ${(config.risk.maxDailyLossPct * 100).toFixed(0)}% | 总回撤上限 ${(config.risk.maxTotalDrawdownPct * 100).toFixed(0)}%`);
  if (engine.position) say(`恢复持仓: ${JSON.stringify(engine.position)}`);

  let running = true;
  const stop = async (sig) => {
    running = false;
    say(`收到 ${sig}，开始安全退出...`);
    try {
      const t = await gate.spotTicker(args.symbol);
      await engine.emergencyFlatten(Number(t.last));
    } catch (e) {
      say('退出时平仓失败，请立即人工处理:', e.message);
    }
    process.exit(0);
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));

  while (running) {
    try {
      if (!isWithinWorkWindow(new Date(), config.schedule)) {
        say('不在交易时段，休眠 5 分钟后复查');
        if (args.once) { say('--once 模式：直接退出'); break; }
        await new Promise((r) => setTimeout(r, 300000));
        continue;
      }

      const candles = await gate.futuresCandles(args.symbol, { interval: args.interval, limit: args.bars });
      const last = candles.at(-1);
      if (!last.closed) candles.pop();
      const price = candles.at(-1).c;

      if (args.mode === 'paper') {
        equity = broker.equity;
      } else {
        const acc = await gate.futuresAccount();
        equity = Number(acc.total);
      }
      // 纸面模式下若已持仓，用市价重估权益
      if (args.mode === 'paper' && broker.position) {
        const p = broker.position;
        const unreal = (price - p.entryPrice) * (p.direction === 'long' ? 1 : -1) * p.qty;
        equity = broker.equity + unreal;
      }

      const result = await engine.tick(candles, { equity, now: new Date() });
      if (result.action !== 'none' && result.action !== 'hold') {
        say(`${result.action} ${JSON.stringify(result)}`);
      } else {
        say(`${result.action} | 价格 ${price} | 权益 ${equity.toFixed(2)} USDT`);
      }
      engine.persist();

      if (args.once) break;
      await new Promise((r) => setTimeout(r, args.pollSec * 1000));
    } catch (err) {
      say('运行异常:', err.message);
      if (args.mode === 'live' && engine.position) {
        say('实盘持有仓位且出现异常，尝试紧急平仓...');
        try {
          const t = await gate.spotTicker(args.symbol);
          await engine.emergencyFlatten(Number(t.last));
        } catch (e2) {
          say('紧急平仓失败，请立即人工干预:', e2.message);
        }
      }
      if (args.once) process.exit(1);
      await new Promise((r) => setTimeout(r, 30000));
    }
  }
}

main().catch((e) => {
  console.error('启动失败:', e.message);
  process.exit(1);
});
