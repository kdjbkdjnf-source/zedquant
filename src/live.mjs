/**
 * 实盘执行器：把信号变成真实的 Gate 永续合约订单。
 *
 * 与纸面模式的区别不只是"去哪里下单"，而是多了这些必须处理的事：
 *   1. 启动时同步真实持仓（进程重启/断电后不能忘记手上还有仓）
 *   2. 每次开仓都在交易所挂一个止损条件单（程序挂了止损依然生效）
 *   3. 平仓后清理落单，避免残留条件单在下次开仓时误触发
 *   4. 成交价偏离超过阈值就拒绝/立即处理，不假设成交价等于信号价
 *   5. 任何异常先平仓再报警，绝不让仓位裸奔
 */
import { config } from './config.mjs';
import { gate } from './gate.mjs';
import { RiskEngine, RiskBlocked, isWithinWorkWindow, isCloseoutWindow, minutesToClose } from './risk.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class LiveExecutor {
  constructor({ symbol, strategy, strategyKey, risk, schedule, exec }) {
    this.symbol = symbol;
    this.strategy = strategy;
    this.strategyKey = strategyKey;
    this.risk = risk || config.risk;
    this.exec = exec || config.exec;
    this.schedule = schedule || config.schedule;

    this.riskEngine = new RiskEngine(this.risk, this.schedule, {});
    this.position = null; // { direction, size, entryPrice, stopPrice, stopOrderId, openedAt }
    this.spec = null;
    this.stats = { trades: 0, wins: 0, losses: 0, realizedPnl: 0 };
    this.halted = false;
    this.lastError = null;
  }

  async init() {
    this.spec = await gate.contract(this.symbol);
    this.multiplier = Number(this.spec.quanto_multiplier);
    this.minSize = Math.max(1, Number(this.spec.order_size_min) || 1);
    this.takerFee = Math.abs(Number(this.spec.taker_fee_rate));

    // 逐仓 + 目标杠杆：避免全仓被单笔拖垮
    try {
      await gate.setLeverage(this.symbol, this.exec.exchangeLeverage);
    } catch (e) {
      // 有持仓时可能无法改杠杆，记录但不阻塞（持仓接管优先）
      this.lastError = `设置杠杆失败: ${e.message}`;
    }

    await this.syncPosition();
    const acc = await gate.futuresAccount();
    this.equity = Number(acc.total ?? 0);
    this.riskEngine.updateEquity(this.equity, new Date());
    return this;
  }

  /** 从交易所同步真实持仓，确保程序状态与链上一致。 */
  async syncPosition() {
    const pos = await gate.futuresPosition(this.symbol);
    const size = Number(pos.size ?? 0);
    if (size === 0) {
      this.position = null;
      return null;
    }
    // Gate: size > 0 为多，< 0 为空
    const direction = size > 0 ? 'long' : 'short';
    const absSize = Math.abs(size);

    // 找现有的止损条件单
    let stopOrder = null;
    try {
      const orders = await gate.listPriceOrders({ contract: this.symbol, status: 'open' });
      stopOrder = orders.find((o) => String(o.order_type || '').includes('close-')) ?? null;
    } catch { /* 忽略 */ }

    this.position = {
      direction,
      size: absSize,
      entryPrice: Number(pos.entry_price ?? 0),
      stopPrice: stopOrder ? Number(stopOrder.trigger?.price) : null,
      stopOrderId: stopOrder?.id ?? null,
      openedAt: null,
      adopted: true,
    };
    return this.position;
  }

  get isFlat() {
    return !this.position || this.position.size === 0;
  }

  /** 开仓后在交易所挂止损；挂失败视为严重问题，必须回滚开仓。 */
  async _placeProtectiveStop({ side, triggerPrice }) {
    const order = await gate.createStopLoss({
      contract: this.symbol,
      triggerPrice,
      size: this.position.size,
      side,
      expiration: this.exec.stopExpirationSec,
    });
    return order?.id;
  }

  async _cancelStops() {
    try {
      return await gate.cancelAllPriceOrders(this.symbol);
    } catch (e) {
      this.lastError = `清理条件单失败: ${e.message}`;
      return [];
    }
  }

  async _marketClose({ reason }) {
    if (this.isFlat) return null;
    const { direction, size, entryPrice } = this.position;
    const orderSize = direction === 'long' ? -size : size;
    const order = await gate.createOrder(this.symbol, {
      size: orderSize,
      price: 0,
      tif: 'ioc',
      reduceOnly: true,
    });
    if (!order || order.status !== 'finished') {
      throw new Error(`平仓未完成，请立即人工检查！order=${JSON.stringify(order)}`);
    }
    await this._cancelStops();
    const fill = Number(order.fill_price || order.avg_deal_price || 0);
    const qty = size * this.multiplier;
    const gross = (fill - entryPrice) * (direction === 'long' ? 1 : -1) * qty;
    const fee = Number(order.fee || 0);
    const pnl = gross - fee;

    this.stats.trades += 1;
    if (pnl > 0) this.stats.wins += 1;
    else this.stats.losses += 1;
    this.stats.realizedPnl += pnl;

    const acc = await gate.futuresAccount();
    this.equity = Number(acc.total ?? this.equity);
    this.riskEngine.recordTradeClose({ pnl, equity: this.equity, now: new Date() });

    this.position = null;
    return { pnl, fill, reason, fee };
  }

  /** 一次决策。返回动作描述，供日志与上层展示。 */
  async tick(candles, { now = new Date() } = {}) {
    if (this.halted) return { action: 'halted', reason: '账户已停机，需要人工重置' };

    const i = candles.length - 1;
    const price = candles[i].c;

    const acc = await gate.futuresAccount();
    this.equity = Number(acc.total ?? this.equity);
    this.riskEngine.updateEquity(this.equity, now);
    if (this.riskEngine.state.halted) {
      this.halted = true;
      return { action: 'halted', reason: this.riskEngine.state.haltReason };
    }

    // ---- 1. 持仓管理 ----
    if (!this.isFlat) {
      // 同步一次，防止状态漂移（手动平仓、止损已触发等）
      await this.syncPosition();
      if (this.isFlat) return { action: 'flat', reason: '仓位已不存在（可能已被止损单平掉）' };

      const p = this.position;

      // 1a. 收盘前强制清仓：用户收工后会断电，不能留隔夜仓位无人看管
      const closeBefore = this.exec.closeBeforeEndMin ?? 0;
      if (closeBefore > 0 && isCloseoutWindow(now, this.schedule, closeBefore)) {
        try {
          const r = await this._marketClose({ reason: `收盘前 ${closeBefore} 分钟强制清仓` });
          return { action: 'close', closeout: true, ...r };
        } catch (e) {
          this.lastError = e.message;
          return { action: 'closeout-failed', error: e.message };
        }
      }

      const hitStop = p.stopPrice
        ? p.direction === 'long' ? price <= p.stopPrice : price >= p.stopPrice
        : false;

      // 交换所侧止损可能已触发并平仓，此时上面 syncPosition 会返回空仓
      const exitReason = hitStop ? '止损' : this.strategy.exitSignal?.(candles, i, p);
      if (hitStop || exitReason) {
        try {
          const r = await this._marketClose({ reason: exitReason });
          return { action: 'close', ...r };
        } catch (e) {
          this.lastError = e.message;
          return { action: 'close-failed', error: e.message };
        }
      }

      // 有仓位却没止损单 → 立即补挂，这是最危险的状态
      if (!p.stopOrderId && p.stopPrice) {
        try {
          p.stopOrderId = await this._placeProtectiveStop({ side: p.direction, triggerPrice: p.stopPrice });
          return { action: 're-arm-stop', stopOrderId: p.stopOrderId };
        } catch (e) {
          this.lastError = `补挂止损失败: ${e.message}`;
          return { action: 'stop-missing', error: e.message };
        }
      }
      return { action: 'hold', price, equity: this.equity, stop: p.stopPrice };
    }

    // ---- 2. 空仓：找信号 ----
    // 先判断是否在交易时段内（时段外一律不开新仓）
    if (!isWithinWorkWindow(now, this.schedule)) {
      return { action: 'outside-window' };
    }

    // 收盘前一段时间不开新仓，避免刚开就要平（白付手续费）
    const closeBefore = this.exec.closeBeforeEndMin ?? 0;
    if (closeBefore > 0 && minutesToClose(now, this.schedule) <= closeBefore) {
      return { action: 'too-close-to-close', minutesLeft: minutesToClose(now, this.schedule) };
    }

    const sig = this.strategy.signal(candles, i);
    if (!sig) return { action: 'none', price, equity: this.equity };

    const sizing = this.riskEngine.positionSize({
      equity: this.equity,
      entryPrice: price,
      stopPrice: sig.stopPrice,
    });
    const contracts = Math.floor(sizing.qty / this.multiplier / this.minSize) * this.minSize;
    if (contracts <= 0) {
      return { action: 'too-small', reason: `本金不足以下最小 1 张（需 ${(this.minSize * this.multiplier * price).toFixed(2)} USDT）` };
    }
    const notional = contracts * this.multiplier * price;

    try {
      this.riskEngine.assertCanTrade({
        equity: this.equity,
        notional,
        now,
        hasOpenPosition: false,
      });
    } catch (e) {
      if (e instanceof RiskBlocked) return { action: 'blocked', code: e.code, reason: e.message };
      throw e;
    }

    // ---- 3. 下单 ----
    const orderSize = sig.direction === 'long' ? contracts : -contracts;
    let order;
    try {
      order = await gate.createOrder(this.symbol, { size: orderSize, price: 0, tif: 'ioc' });
    } catch (e) {
      return { action: 'order-failed', error: e.message };
    }
    if (!order || order.status !== 'finished' || Number(order.left ?? 0) !== 0) {
      // 部分成交或未成交：不能假设成功，先尝试平掉已成交部分
      this.lastError = `开仓未完全成交: ${JSON.stringify(order)}`;
      try { await this.syncPosition(); if (!this.isFlat) await this._marketClose({ reason: '开仓未完全成交，回滚' }); } catch { /* 交给人 */ }
      return { action: 'order-incomplete', error: this.lastError };
    }

    const fill = Number(order.fill_price || order.avg_deal_price || price);
    const slippage = Math.abs(fill / price - 1);
    if (slippage > this.exec.maxSlippagePct) {
      // 滑点过大，立刻平掉，不带着错误的成本继续
      this.position = {
        direction: sig.direction, size: contracts, entryPrice: fill,
        stopPrice: sig.stopPrice, stopOrderId: null,
      };
      const r = await this._marketClose({ reason: `滑点 ${(slippage * 100).toFixed(2)}% 超过上限` });
      return { action: 'slippage-abort', slippagePct: slippage * 100, pnl: r?.pnl };
    }

    this.position = {
      direction: sig.direction,
      size: contracts,
      entryPrice: fill,
      stopPrice: sig.stopPrice,
      stopOrderId: null,
      openedAt: now.toISOString(),
      reason: sig.reason,
    };

    // ---- 4. 立刻挂交易所侧止损 ----
    try {
      this.position.stopOrderId = await this._placeProtectiveStop({
        side: sig.direction,
        triggerPrice: sig.stopPrice,
      });
    } catch (e) {
      // 挂不上止损就不能持有仓位
      this.lastError = `止损挂单失败，立即平仓: ${e.message}`;
      const r = await this._marketClose({ reason: '止损挂单失败' });
      return { action: 'stop-failed-flattened', error: e.message, pnl: r?.pnl };
    }

    this.riskEngine.recordTradeOpen();
    return {
      action: 'open',
      direction: sig.direction,
      size: contracts,
      fill,
      stop: sig.stopPrice,
      stopOrderId: this.position.stopOrderId,
      notional,
      reason: sig.reason,
    };
  }

  /** 对外统一的紧急平仓入口。 */
  async emergencyFlatten(reason = '手动/异常') {
    try {
      return await this._marketClose({ reason });
    } catch (e) {
      this.lastError = e.message;
      return { error: e.message };
    }
  }

  describe() {
    const p = this.position;
    return p
      ? `${p.direction} ${p.size} 张 @ ${p.entryPrice}，止损 ${p.stopPrice ?? '未挂！'}（条件单 ${p.stopOrderId ?? '无'}）`
      : '空仓';
  }
}

export { sleep };
