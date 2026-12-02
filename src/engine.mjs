/**
 * 交易引擎：纸面（paper）与实盘（live）共用同一套信号与风控逻辑，
 * 唯一区别是"下单去哪里"。这样纸面验证过的行为，实盘不会变成另一套东西。
 *
 * 安全设计：
 *  - 任何异常一律先平仓再停机（fail-closed），不裸奔。
 *  - 状态落盘，进程被杀/断电后重启能知道"我手上有没有仓"。
 *  - 每笔订单都校验回报，未成交就当失败，不假设成交。
 */
import { mkdirSync, writeFileSync, readFileSync, existsSync, appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PATHS, config } from './config.mjs';
import { gate } from './gate.mjs';
import { RiskEngine, RiskBlocked, isWithinWorkWindow, dayKey } from './risk.mjs';
import { strategies } from './strategy.mjs';

const STATE_FILE = resolve(PATHS.state, 'engine-state.json');
const TRADE_LOG = resolve(PATHS.logs, 'trades.jsonl');

function ensureDirs() {
  for (const d of [PATHS.state, PATHS.logs, PATHS.reports]) mkdirSync(d, { recursive: true });
}

export function loadState() {
  ensureDirs();
  if (!existsSync(STATE_FILE)) return null;
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return null;
  }
}

export function saveState(state) {
  ensureDirs();
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

export function logTrade(record) {
  ensureDirs();
  appendFileSync(TRADE_LOG, JSON.stringify({ at: new Date().toISOString(), ...record }) + '\n');
}

/** 纸面撮合：以给定价格立即成交，扣 taker 手续费。 */
class PaperBroker {
  constructor({ equity, multiplier, takerFee }) {
    this.equity = equity;
    this.multiplier = multiplier;
    this.takerFee = takerFee;
    this.position = null;
  }

  get name() { return 'paper'; }

  async placeEntry({ direction, contracts, price, stopPrice }) {
    const qty = contracts * this.multiplier;
    const notional = qty * price;
    const fee = notional * this.takerFee;
    this.equity -= fee;
    this.position = { direction, contracts, qty, entryPrice: price, stopPrice, openedAt: Date.now() };
    return { filled: true, avgPrice: price, fee, contracts };
  }

  async placeExit({ price }) {
    if (!this.position) return { filled: false };
    const { direction, qty } = this.position;
    const gross = (price - this.position.entryPrice) * (direction === 'long' ? 1 : -1) * qty;
    const fee = price * qty * this.takerFee;
    this.equity += gross - fee;
    this.position = null;
    return { filled: true, avgPrice: price, fee, gross };
  }
}

/** 实盘撮合：Gate 永续合约，市价 IOC 单。 */
class LiveBroker {
  constructor({ multiplier, takerFee, contract }) {
    this.multiplier = multiplier;
    this.takerFee = takerFee;
    this.contract = contract;
    this.position = null;
  }

  get name() { return 'live'; }

  async _accountEquity() {
    const acc = await gate.futuresAccount();
    return Number(acc.total ?? acc.available ?? 0);
  }

  async placeEntry({ direction, contracts, price, stopPrice }) {
    const size = direction === 'long' ? contracts : -contracts;
    const order = await gate.createOrder(this.contract, { size, price: 0, tif: 'ioc' });
    // 市价单立即返回成交；若未成交说明流动性/风控拒单，视为失败
    if (!order || order.status !== 'finished' || Number(order.left ?? 0) !== 0) {
      throw new Error(`开仓未完全成交: ${JSON.stringify(order)}`);
    }
    const fillPrice = Number(order.fill_price || order.avg_deal_price || price);
    this.position = { direction, contracts, entryPrice: fillPrice, stopPrice, openedAt: Date.now() };
    return { filled: true, avgPrice: fillPrice, fee: Number(order.fee || 0), contracts, orderId: order.id };
  }

  async placeExit({ price }) {
    if (!this.position) return { filled: false };
    const { direction, contracts, entryPrice } = this.position;
    const size = direction === 'long' ? -contracts : contracts;
    const order = await gate.createOrder(this.contract, { size, price: 0, tif: 'ioc', reduceOnly: true });
    if (!order || order.status !== 'finished') {
      throw new Error(`平仓未完全成交，请立即人工检查: ${JSON.stringify(order)}`);
    }
    const fillPrice = Number(order.fill_price || order.avg_deal_price || price);
    const qty = contracts * this.multiplier;
    const gross = (fillPrice - entryPrice) * (direction === 'long' ? 1 : -1) * qty;
    this.position = null;
    return { filled: true, avgPrice: fillPrice, fee: Number(order.fee || 0), gross, orderId: order.id };
  }
}

export class TradingEngine {
  constructor({ mode = 'paper', strategyKey = 'donchian', symbol, broker, risk, schedule }) {
    this.mode = mode;
    this.symbol = symbol || config.gate.contract;
    this.strategy = strategies[strategyKey];
    if (!this.strategy) throw new Error(`未知策略: ${strategyKey}`);
    this.strategyKey = strategyKey;
    this.broker = broker;
    this.risk = risk || config.risk;
    this.schedule = schedule || config.schedule;

    const saved = loadState();
    this.riskEngine = new RiskEngine(this.risk, this.schedule, saved?.riskState ?? {});
    this.position = saved?.position ?? null;
    this.stats = saved?.stats ?? { trades: 0, wins: 0, losses: 0, realizedPnl: 0 };
    this.candles = [];
  }

  persist() {
    saveState({
      mode: this.mode,
      symbol: this.symbol,
      strategy: this.strategyKey,
      updatedAt: new Date().toISOString(),
      riskState: this.riskEngine.snapshot(),
      position: this.position,
      stats: this.stats,
    });
  }

  /** 主循环：传入最新 K 线，返回本次动作（用于日志/测试）。 */
  async tick(candles, { equity, now = new Date() } = {}) {
    this.candles = candles;
    const i = candles.length - 1;
    const price = candles[i].c;
    this.riskEngine.updateEquity(equity, now);

    // 1) 持仓：先查止损
    if (this.position) {
      const p = this.position;
      const hitStop = p.direction === 'long' ? price <= p.stopPrice : price >= p.stopPrice;
      const exitReason = hitStop ? '止损' : this.strategy.exitSignal?.(candles, i, p);
      if (hitStop || exitReason) {
        const res = await this.broker.placeExit({ price });
        if (res.filled) {
          const pnl = res.gross ?? 0;
          this.riskEngine.recordTradeClose({ pnl, equity, now });
          this.stats.trades += 1;
          if (pnl > 0) this.stats.wins += 1; else this.stats.losses += 1;
          this.stats.realizedPnl += pnl;
          logTrade({ event: 'close', symbol: this.symbol, side: p.direction, price: res.avgPrice, pnl, reason: hitStop ? '止损' : exitReason, mode: this.mode });
          this.position = null;
          this.persist();
          return { action: 'close', reason: hitStop ? '止损' : exitReason, pnl };
        }
      }
      return { action: 'hold' };
    }

    // 2) 空仓：查信号
    const sig = this.strategy.signal(candles, i);
    if (!sig) return { action: 'none' };

    if (!isWithinWorkWindow(now, this.schedule)) {
      return { action: 'blocked', reason: `不在交易时段 ${this.schedule.workStart}-${this.schedule.workEnd}` };
    }

    const spec = await gate.contract(this.symbol);
    const multiplier = Number(spec.quanto_multiplier);
    const minSize = Math.max(1, Number(spec.order_size_min) || 1);

    try {
      const sizing = this.riskEngine.positionSize({ equity, entryPrice: price, stopPrice: sig.stopPrice });
      const contracts = Math.floor(sizing.qty / multiplier / minSize) * minSize;
      if (contracts <= 0) {
        return { action: 'blocked', reason: `本金不足以下最小 1 张（最小名义 ${(minSize * multiplier * price).toFixed(2)} USDT）` };
      }
      const notional = contracts * multiplier * price;
      this.riskEngine.assertCanTrade({ equity, notional, now, hasOpenPosition: false });

      const res = await this.broker.placeEntry({ direction: sig.direction, contracts, price, stopPrice: sig.stopPrice });
      if (!res.filled) throw new Error('开仓未成交');

      this.position = {
        direction: sig.direction,
        contracts,
        entryPrice: res.avgPrice,
        stopPrice: sig.stopPrice,
        openedAt: now.toISOString(),
        reason: sig.reason,
      };
      this.riskEngine.recordTradeOpen();
      logTrade({ event: 'open', symbol: this.symbol, side: sig.direction, price: res.avgPrice, contracts, notional, stop: sig.stopPrice, reason: sig.reason, mode: this.mode });
      this.persist();
      return { action: 'open', direction: sig.direction, contracts, notional, stop: sig.stopPrice, reason: sig.reason };
    } catch (err) {
      if (err instanceof RiskBlocked) return { action: 'blocked', reason: err.message };
      throw err;
    }
  }

  /** 紧急平仓：任何异常都调用它，先保证没有裸露仓位。 */
  async emergencyFlatten(price) {
    if (!this.position) return { action: 'flat' };
    const res = await this.broker.placeExit({ price });
    logTrade({ event: 'emergency-exit', symbol: this.symbol, price: res.avgPrice, mode: this.mode });
    this.position = null;
    this.persist();
    return { action: 'emergency-exit', result: res };
  }
}

export { PaperBroker, LiveBroker };
