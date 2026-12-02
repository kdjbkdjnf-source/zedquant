/**
 * 风控引擎 —— 本项目的核心。
 *
 * 设计原则：任何一层的判断失败，都按"拒绝交易"处理（fail-closed）。
 * 这个模块不产生信号，只负责在信号出现后决定"能不能下单、下多大"。
 */

export class RiskBlocked extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RiskBlocked';
    this.code = code;
  }
}

/** Asia/Shanghai 下的日期键，用于按日统计。 */
export function dayKey(date = new Date(), timezone = 'Asia/Shanghai') {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

/** 当前是否处于允许交易的时间窗口内。 */
export function isWithinWorkWindow(date = new Date(), schedule) {
  const now = localMinutes(date, schedule);
  return now >= startMinutes(schedule) && now < endMinutes(schedule);
}

function localMinutes(date, schedule) {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: schedule.timezone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const [h, m] = fmt.format(date).split(':').map(Number);
  return h * 60 + m;
}

function startMinutes(schedule) {
  const [sh, sm] = schedule.workStart.split(':').map(Number);
  return sh * 60 + sm;
}

function endMinutes(schedule) {
  const [eh, em] = schedule.workEnd.split(':').map(Number);
  return eh * 60 + em;
}

/**
 * 是否已进入"收盘前清仓"时段。
 * 用于日内策略：在断电/收工前强制平掉所有仓位，避免无人看管的隔夜风险。
 */
export function isCloseoutWindow(date = new Date(), schedule, minutesBefore = 10) {
  if (!(minutesBefore > 0)) return false;
  const now = localMinutes(date, schedule);
  const cutoff = endMinutes(schedule) - minutesBefore;
  return now >= cutoff && now < endMinutes(schedule);
}

/** 距离收盘还有多少分钟（可为负，表示已过收盘）。 */
export function minutesToClose(date = new Date(), schedule) {
  return endMinutes(schedule) - localMinutes(date, schedule);
}

export class RiskEngine {
  /**
   * @param {object} cfg risk 配置
   * @param {object} schedule 时间窗口配置
   * @param {object} state 可持久化的运行态
   */
  constructor(cfg, schedule, state = {}) {
    this.cfg = cfg;
    this.schedule = schedule;
    this.state = {
      startEquity: cfg.startEquityUsdt,
      peakEquity: cfg.startEquityUsdt,
      day: dayKey(new Date(), schedule.timezone),
      dayStartEquity: cfg.startEquityUsdt,
      dayTrades: 0,
      consecutiveLosses: 0,
      halted: false,
      haltReason: null,
      ...state,
    };
  }

  /** 每天首次调用时滚动日统计。 */
  rollDay(equity, now = new Date()) {
    const today = dayKey(now, this.schedule.timezone);
    if (today !== this.state.day) {
      this.state.day = today;
      this.state.dayStartEquity = equity;
      this.state.dayTrades = 0;
    }
  }

  /** 用最新权益更新峰值，并检查是否触发全局停机。 */
  updateEquity(equity, now = new Date()) {
    this.rollDay(equity, now);
    if (equity > this.state.peakEquity) this.state.peakEquity = equity;

    const drawdown = this.state.peakEquity > 0 ? 1 - equity / this.state.peakEquity : 1;
    if (drawdown >= this.cfg.maxTotalDrawdownPct && !this.state.halted) {
      this.state.halted = true;
      this.state.haltReason = `总回撤 ${(drawdown * 100).toFixed(1)}% 达到上限 ${(this.cfg.maxTotalDrawdownPct * 100).toFixed(0)}%`;
    }
    return { equity, peak: this.state.peakEquity, drawdown };
  }

  /** 当日亏损比例。 */
  dayLossPct(equity) {
    if (!this.state.dayStartEquity) return 0;
    return 1 - equity / this.state.dayStartEquity;
  }

  /**
   * 下单前的总闸门。抛出 RiskBlocked 表示拒绝。
   * @param {object} req { equity, notional, now, hasOpenPosition }
   */
  assertCanTrade({ equity, notional, now = new Date(), hasOpenPosition = false }) {
    const s = this.state;
    const c = this.cfg;

    if (s.halted) throw new RiskBlocked('HALTED', `账户已停机：${s.haltReason}`);
    if (!isWithinWorkWindow(now, this.schedule)) {
      throw new RiskBlocked('OUTSIDE_WINDOW', `当前不在交易时段 ${this.schedule.workStart}-${this.schedule.workEnd}（${this.schedule.timezone}）`);
    }
    if (hasOpenPosition) throw new RiskBlocked('POSITION_OPEN', '已有持仓，禁止加仓/叠单');
    if (s.dayTrades >= c.maxTradesPerDay) {
      throw new RiskBlocked('DAY_TRADE_LIMIT', `今日已开仓 ${s.dayTrades} 次，达到上限 ${c.maxTradesPerDay}`);
    }
    if (s.consecutiveLosses >= c.maxConsecutiveLosses) {
      throw new RiskBlocked('LOSS_STREAK', `连续亏损 ${s.consecutiveLosses} 笔，进入强制冷却`);
    }
    const dayLoss = this.dayLossPct(equity);
    if (dayLoss >= c.maxDailyLossPct) {
      throw new RiskBlocked('DAILY_LOSS_LIMIT', `当日亏损 ${(dayLoss * 100).toFixed(2)}% 达到上限 ${(c.maxDailyLossPct * 100).toFixed(0)}%`);
    }
    const lev = notional / Math.max(equity, 1e-9);
    if (lev > c.maxLeverage) {
      throw new RiskBlocked('LEVERAGE_LIMIT', `杠杆 ${lev.toFixed(2)}x 超过上限 ${c.maxLeverage}x`);
    }
    return true;
  }

  /**
   * 按风险预算计算下单数量。
   * 风险金额 = 权益 × 单笔风险比例；数量 = 风险金额 / 每单位止损价差。
   * @returns {{qty:number, notional:number, riskAmount:number, capped:boolean}}
   */
  positionSize({ equity, entryPrice, stopPrice, maxLeverage = this.cfg.maxLeverage }) {
    const riskAmount = equity * this.cfg.riskPerTradePct;
    const perUnitRisk = Math.abs(entryPrice - stopPrice);
    if (!(perUnitRisk > 0)) throw new RiskBlocked('BAD_STOP', '止损价与入场价无距离，拒绝计算仓位');

    let qty = riskAmount / perUnitRisk;
    let notional = qty * entryPrice;
    let capped = false;

    const maxNotional = equity * maxLeverage;
    if (notional > maxNotional) {
      notional = maxNotional;
      qty = notional / entryPrice;
      capped = true;
    }
    return { qty, notional, riskAmount, capped };
  }

  recordTradeOpen() {
    this.state.dayTrades += 1;
  }

  recordTradeClose({ pnl, equity, now = new Date() }) {
    if (pnl < 0) this.state.consecutiveLosses += 1;
    else this.state.consecutiveLosses = 0;
    this.updateEquity(equity, now);
  }

  snapshot() {
    return JSON.parse(JSON.stringify(this.state));
  }
}
