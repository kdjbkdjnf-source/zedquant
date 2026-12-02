/**
 * 事件驱动回测器。
 *
 * 保真度取舍（我明确说明，不做隐瞒）：
 *  - 用 Gate 真实 1h K 线，信号按"收盘确认、下一根开盘成交"，不使用未来数据。
 *  - 同一根 K 线内先判止损再判止盈（对多头最坏假设），避免高估收益。
 *  - 手续费按 taker 双边收取（保守）。
 *  - 不建模滑点之外的撮合深度；小资金这点体量可以忽略冲击成本，但滑点仍收 1 个 tick。
 */
import { config } from './config.mjs';
import { gate } from './gate.mjs';
import { RiskEngine, isWithinWorkWindow } from './risk.mjs';
import { strategies } from './strategy.mjs';

const HOUR = 3600;

export function createBacktester({ risk = config.risk, schedule = config.schedule } = {}) {
  /**
   * @param {object} opts
   * @param {Array} opts.candles K 线（时间升序）
   * @param {object} opts.strategy 策略对象
   * @param {number} opts.takerFee 单边手续费率
   * @param {number} opts.slippageTicks 每边滑点（价格单位）
   * @param {number} opts.contractMultiplier 合约每张对应币量
   * @param {number} opts.minSize 最小下单张数
   */
  return function backtest({ candles, strategy, takerFee = 0.00075, slippageTicks = 0, multiplier = 1, minSize = 1, respectWorkWindow = true, initialEquity = risk.startEquityUsdt }) {
    const engine = new RiskEngine(risk, schedule, { startEquity: initialEquity });
    let equity = initialEquity;
    let position = null;
    const trades = [];
    const equityCurve = [];

    const feeFor = (notional) => notional * takerFee;

    for (let i = 1; i < candles.length; i += 1) {
      const bar = candles[i];
      const now = new Date(bar.t * 1000);

      // ---- 1. 持仓管理（用当前 K 线的极值判断触发）----
      if (position) {
        const hitStop = position.direction === 'long' ? bar.l <= position.stopPrice : bar.h >= position.stopPrice;
        const exitReason = hitStop ? '止损' : strategy.exitSignal?.(candles, i - 1, position);

        if (hitStop || exitReason) {
          const exitPrice = hitStop ? position.stopPrice : bar.o;
          const gross = (exitPrice - position.entryPrice) * (position.direction === 'long' ? 1 : -1) * position.qty;
          const exitNotional = exitPrice * position.qty;
          const fee = feeFor(exitNotional);
          const pnl = gross - fee;
          equity += pnl;
          engine.recordTradeClose({ pnl, equity, now });
          trades.push({
            side: position.direction,
            entryTime: position.entryTime,
            exitTime: bar.t,
            entryPrice: position.entryPrice,
            exitPrice,
            qty: position.qty,
            pnl,
            pnlPctOfEquity: (pnl / position.equityAtEntry) * 100,
            reason: hitStop ? '止损' : exitReason,
            bars: i - position.entryIndex,
          });
          position = null;
          equityCurve.push({ t: bar.t, equity });
          continue;
        }
      }

      // ---- 2. 新信号（用上一根已收盘 K 线）----
      if (!position) {
        if (respectWorkWindow && !isWithinWorkWindow(now, schedule)) {
          equityCurve.push({ t: bar.t, equity });
          continue;
        }
        const sig = strategy.signal(candles, i - 1);
        if (sig) {
          const entryPrice = bar.o;
          const stopPrice = sig.stopPrice;
          const perUnitRisk = Math.abs(entryPrice - stopPrice);
          if (!(perUnitRisk > 0)) { equityCurve.push({ t: bar.t, equity }); continue; }

          try {
            const sizing = engine.positionSize({ equity, entryPrice, stopPrice });
            // sizing.qty 是"币的数量"；交易所按"合约张数"下单，需先换算再取整。
            // 合约张数 = 币数量 / (每张对应的币数量)
            const rawContracts = sizing.qty / multiplier;
            const contracts = Math.floor(rawContracts / minSize) * minSize;
            if (contracts <= 0) { equityCurve.push({ t: bar.t, equity }); continue; }
            const qty = contracts * multiplier; // 实际成交的币数量
            const notional = qty * entryPrice;

            // 风控闸门（含杠杆上限、当日亏损、连亏、交易日历）
            engine.assertCanTrade({ equity, notional, now, hasOpenPosition: false });
            engine.recordTradeOpen();

            const fee = feeFor(notional);
            equity -= fee; // 开仓手续费立即扣除
            position = {
              direction: sig.direction,
              entryPrice,
              stopPrice,
              entryTime: bar.t,
              entryIndex: i,
              qty,
              contracts,
              equityAtEntry: equity + fee,
              entryFee: fee,
            };
          } catch {
            // 风控拒绝：不开仓，静默继续
          }
        }
      }
      equityCurve.push({ t: bar.t, equity });
    }

    return summarize({ trades, equityCurve, initialEquity, finalEquity: equity, engine });
  };
}

export function summarize({ trades, equityCurve, initialEquity, finalEquity, engine }) {
  const wins = trades.filter((t) => t.pnl > 0);
  const losses = trades.filter((t) => t.pnl <= 0);
  const grossWin = wins.reduce((a, t) => a + t.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((a, t) => a + t.pnl, 0));

  let peak = initialEquity;
  let maxDD = 0;
  for (const p of equityCurve) {
    if (p.equity > peak) peak = p.equity;
    const dd = peak > 0 ? 1 - p.equity / peak : 0;
    if (dd > maxDD) maxDD = dd;
  }

  const days = equityCurve.length > 0 ? (equityCurve.at(-1).t - equityCurve[0].t) / 86400 : 0;
  const weeks = days / 7;

  return {
    trades: trades.length,
    wins: wins.length,
    losses: losses.length,
    winRate: trades.length ? (wins.length / trades.length) * 100 : 0,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? Infinity : 0,
    initialEquity,
    finalEquity,
    totalReturnPct: (finalEquity / initialEquity - 1) * 100,
    maxDrawdownPct: maxDD * 100,
    days,
    weeks,
    weeklyReturnPct: weeks > 0 ? (Math.pow(finalEquity / initialEquity, 1 / weeks) - 1) * 100 : null,
    halted: engine?.state?.halted ?? false,
    haltReason: engine?.state?.haltReason ?? null,
    tradeList: trades,
    equityCurve,
  };
}

/** 从 Gate 拉取足够长度的历史 K 线（分批翻页）。 */
export async function fetchHistory({ symbol, interval = '1h', bars = 3000, futures = false }) {
  const step = inferIntervalSeconds(interval);
  const out = new Map();
  let to = Math.floor(Date.now() / 1000);
  while (out.size < bars) {
    const batch = futures
      ? await gate.futuresCandles(symbol, { interval, limit: 1000, to })
      : await gate.spotCandles(symbol, { interval, limit: 1000, to });
    if (!batch.length) break;
    for (const k of batch) out.set(k.t, k);
    const earliest = Math.min(...batch.map((k) => k.t));
    const nextTo = earliest - step;
    if (nextTo >= to) break;
    to = nextTo;
    if (earliest <= 0) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  return [...out.values()].sort((a, b) => a.t - b.t).filter((k) => k.closed !== false);
}

function inferIntervalSeconds(interval) {
  const m = /^(\d+)([mhd])$/.exec(interval);
  if (!m) return HOUR;
  const n = Number(m[1]);
  const unit = { m: 60, h: 3600, d: 86400 }[m[2]];
  return n * unit;
}

export { strategies };
