/**
 * 策略定义 —— 全部为纯函数：给定历史 K 线，产出一个目标仓位建议。
 *
 * 设计原则：
 *  1. 每个策略只输出 {direction, stopPrice, takeProfit?, reason}，仓位大小一律交给风控引擎算。
 *  2. 信号必须能在"下一根开盘"执行（不用未来数据），回测和实盘走同一份代码。
 *  3. 参数保守，优先考虑生存而不是收益。
 */
import { atr, donchian, ema, rsi, closes } from './indicators.mjs';

/** 唐奇安通道突破 + ATR 止损（趋势跟随）。 */
export const donchianStrategy = {
  name: 'donchian-breakout',
  params: { channel: 20, exitChannel: 10, atrMult: 2.0, emaFilter: 200 },
  /**
   * @param {Array} candles 截至当前（含）的 K 线
   * @param {number} i 当前索引
   * @param {object} params 覆盖参数
   */
  signal(candles, i, params = {}) {
    const p = { ...this.params, ...params };
    if (i < Math.max(p.channel, p.emaFilter, 15)) return null;

    const { upper, lower } = this._channels(candles, p);
    const atrs = this._atr(candles);
    const emas = this._ema(candles, p.emaFilter);
    const c = candles[i];
    const a = atrs[i];
    if (!a || upper[i] === null || lower[i] === null) return null;

    const trendUp = emas[i] === null ? true : c.c > emas[i];
    const trendDown = emas[i] === null ? true : c.c < emas[i];

    if (trendUp && c.c > upper[i]) {
      return { direction: 'long', stopPrice: c.c - a * p.atrMult, reason: `收盘突破 ${p.channel} 根高点 ${upper[i].toFixed(4)}` };
    }
    if (trendDown && c.c < lower[i]) {
      return { direction: 'short', stopPrice: c.c + a * p.atrMult, reason: `收盘跌破 ${p.channel} 根低点 ${lower[i].toFixed(4)}` };
    }
    return null;
  },
  _channels: (() => {
    const cache = new WeakMap();
    return (candles, p) => {
      let hit = cache.get(candles);
      if (!hit || hit.channel !== p.channel || hit.exitChannel !== p.exitChannel) {
        hit = { channel: p.channel, exitChannel: p.exitChannel, ...donchian(candles, p.channel), exit: donchian(candles, p.exitChannel) };
        cache.set(candles, hit);
      }
      return hit;
    };
  })(),
  _atr: (() => {
    const cache = new WeakMap();
    return (candles) => {
      let hit = cache.get(candles);
      if (!hit) { hit = atr(candles, 14); cache.set(candles, hit); }
      return hit;
    };
  })(),
  _ema: (() => {
    const cache = new WeakMap();
    return (candles, period) => {
      let hit = cache.get(candles);
      if (!hit || hit.period !== period) {
        hit = { period, values: ema(closes(candles), period) };
        cache.set(candles, hit);
      }
      return hit.values;
    };
  })(),
  /** 出场景：反向穿越短通道。 */
  exitSignal(candles, i, position, params = {}) {
    const p = { ...this.params, ...params };
    const ch = this._channels(candles, p);
    const c = candles[i];
    if (position.direction === 'long' && ch.exit.lower[i] !== null && c.c < ch.exit.lower[i]) return '跌破出场通道';
    if (position.direction === 'short' && ch.exit.upper[i] !== null && c.c > ch.exit.upper[i]) return '突破出场通道';
    return null;
  },
};

/** 均线交叉 + ATR 止损（更慢、交易更少）。 */
export const emaCrossStrategy = {
  name: 'ema-cross',
  params: { fast: 20, slow: 50, atrMult: 2.5 },
  signal(candles, i, params = {}) {
    const p = { ...this.params, ...params };
    if (i < p.slow + 1) return null;
    const f = ema(closes(candles), p.fast);
    const s = ema(closes(candles), p.slow);
    const a = atr(candles, 14);
    if (f[i] === null || s[i] === null || !a[i]) return null;
    const crossedUp = f[i - 1] <= s[i - 1] && f[i] > s[i];
    const crossedDown = f[i - 1] >= s[i - 1] && f[i] < s[i];
    const px = candles[i].c;
    if (crossedUp) return { direction: 'long', stopPrice: px - a[i] * p.atrMult, reason: `EMA${p.fast} 上穿 EMA${p.slow}` };
    if (crossedDown) return { direction: 'short', stopPrice: px + a[i] * p.atrMult, reason: `EMA${p.fast} 下穿 EMA${p.slow}` };
    return null;
  },
  exitSignal(candles, i, position, params = {}) {
    const p = { ...this.params, ...params };
    const f = ema(closes(candles), p.fast);
    const s = ema(closes(candles), p.slow);
    if (f[i] === null || s[i] === null) return null;
    if (position.direction === 'long' && f[i] < s[i]) return '快线下穿慢线';
    if (position.direction === 'short' && f[i] > s[i]) return '快线上穿慢线';
    return null;
  },
};

/** 均值回归：RSI 超卖做多 / 超买做空，带趋势过滤。 */
export const rsiRevertStrategy = {
  name: 'rsi-revert',
  params: { period: 14, oversold: 30, overbought: 70, atrMult: 2.0, emaFilter: 200 },
  signal(candles, i, params = {}) {
    const p = { ...this.params, ...params };
    if (i < Math.max(p.period + 1, p.emaFilter)) return null;
    const r = rsi(closes(candles), p.period);
    const a = atr(candles, 14);
    const trend = ema(closes(candles), p.emaFilter);
    if (r[i] === null || !a[i]) return null;
    const px = candles[i].c;
    const aboveTrend = trend[i] === null ? true : px > trend[i];
    if (r[i] < p.oversold && aboveTrend) {
      return { direction: 'long', stopPrice: px - a[i] * p.atrMult, reason: `RSI ${r[i].toFixed(1)} 超卖` };
    }
    if (r[i] > p.overbought && !aboveTrend) {
      return { direction: 'short', stopPrice: px + a[i] * p.atrMult, reason: `RSI ${r[i].toFixed(1)} 超买` };
    }
    return null;
  },
  exitSignal(candles, i, position, params = {}) {
    const p = { ...this.params, ...params };
    const r = rsi(closes(candles), p.period);
    if (r[i] === null) return null;
    if (position.direction === 'long' && r[i] > 50) return 'RSI 回到中位';
    if (position.direction === 'short' && r[i] < 50) return 'RSI 回到中位';
    return null;
  },
};

export const strategies = {
  donchian: donchianStrategy,
  emacross: emaCrossStrategy,
  rsirevert: rsiRevertStrategy,
};
