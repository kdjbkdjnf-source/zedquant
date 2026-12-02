/**
 * Gate 期权：链数据抓取 + Black-Scholes 反解隐含波动率 + 到期概率。
 *
 * 这个模块存在的意义：把"这张期权值不值"从感觉变成数字。
 * 市场给出的价格里已经包含了它对概率的判断（隐含波动率），
 * 你只有在"真实概率显著高于市场隐含概率"时才有正期望。
 */

/** 标准正态分布累积函数（Abramowitz-Stegun 近似，误差 < 1.5e-7）。 */
export function normCdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989422804014327 * Math.exp((-x * x) / 2);
  const p = d * t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x >= 0 ? 1 - p : p;
}

/** 标准正态密度。 */
export function normPdf(x) {
  return Math.exp((-x * x) / 2) / Math.sqrt(2 * Math.PI);
}

/** Black-Scholes 定价（无分红）。返回每单位标的的价格，需再乘 multiplier。 */
export function bsPrice({ S, K, T, sigma, r = 0, isCall = true }) {
  if (T <= 0) {
    const intrinsic = isCall ? Math.max(S - K, 0) : Math.max(K - S, 0);
    return intrinsic;
  }
  if (sigma <= 0) return isCall ? Math.max(S - K, 0) : Math.max(K - S, 0);
  const d1 = (Math.log(S / K) + (r + (sigma * sigma) / 2) * T) / (sigma * Math.sqrt(T));
  const d2 = d1 - sigma * Math.sqrt(T);
  if (isCall) return S * normCdf(d1) - K * Math.exp(-r * T) * normCdf(d2);
  return K * Math.exp(-r * T) * normCdf(-d2) - S * normCdf(-d1);
}

/** 到期为实值(ITM)的风险中性概率 N(d2)。 */
export function probITM({ S, K, T, sigma, r = 0, isCall = true }) {
  if (T <= 0) return isCall ? (S > K ? 1 : 0) : (S < K ? 1 : 0);
  if (sigma <= 0) return isCall ? (S > K ? 1 : 0) : (S < K ? 1 : 0);
  const d2 = (Math.log(S / K) + (r - (sigma * sigma) / 2) * T) / (sigma * Math.sqrt(T));
  return isCall ? normCdf(d2) : normCdf(-d2);
}

/** 二分法反解隐含波动率。返回 null 表示无解（价格低于内在价值等）。 */
export function impliedVol({ price, S, K, T, r = 0, isCall = true }) {
  if (T <= 0 || !(price > 0)) return null;
  const intrinsic = isCall ? Math.max(S - K, 0) : Math.max(K - S, 0);
  if (price < intrinsic - 1e-12) return null;
  let lo = 1e-4;
  let hi = 5;
  for (let i = 0; i < 100; i += 1) {
    const mid = (lo + hi) / 2;
    const p = bsPrice({ S, K, T, sigma: mid, r, isCall });
    if (Math.abs(p - price) < 1e-6) return mid;
    if (p > price) hi = mid;
    else lo = mid;
  }
  return (lo + hi) / 2;
}

/** 抓取整个期权链。 */
export async function fetchOptionChain(gate, underlying = 'BTC_USDT') {
  const [contracts, underlyings] = await Promise.all([
    gate._raw('GET', '/options/contracts', { params: { underlying } }),
    gate._raw('GET', '/options/underlyings', {}),
  ]);
  const u = underlyings.find((x) => x.name === underlying);
  const spot = Number(u?.index_price);
  const now = Date.now() / 1000;

  return contracts
    .filter((c) => c.is_active)
    .map((c) => {
      const expiry = Number(c.expiration_time);
      const T = Math.max((expiry - now) / 86400 / 365, 0);
      const strike = Number(c.strike_price);
      const multiplier = Number(c.multiplier);
      const isCall = c.is_call === true;
      const ask = Number(c.ask1_price) * multiplier || null;
      const bid = Number(c.bid1_price) * multiplier || null;
      const mark = Number(c.mark_price) * multiplier || null;
      const mid = ask && bid ? (ask + bid) / 2 : mark;
      return {
        name: c.name,
        underlying,
        spot,
        strike,
        expiry,
        daysToExpiry: (expiry - now) / 86400,
        T,
        multiplier,
        isCall,
        ask, bid, mark, mid,
        // 每张合约的 USDT 成本
        askCost: ask,
        tickSize: Number(c.order_price_round),
        minSize: Number(c.order_size_min) || 1,
        takerFee: Number(c.taker_fee_rate),
        iv: mid ? impliedVol({ price: mid, S: spot, K: strike, T, isCall }) : null,
        delta: null,
      };
    })
    .filter((c) => c.daysToExpiry > 0);
}

/** 计算一次买入的赔率结构。 */
export function optionPayoff({ option, contracts = 1, spot }) {
  const cost = option.askCost * contracts;
  const notional = option.strike * option.multiplier * contracts;
  const breakeven = option.isCall
    ? option.strike + option.ask * 1
    : option.strike - option.ask;
  const requiredMovePct = option.isCall ? (breakeven / spot - 1) * 100 : (1 - breakeven / spot) * 100;
  const pITM = option.iv
    ? probITM({ S: spot, K: option.strike, T: option.T, sigma: option.iv, isCall: option.isCall })
    : null;
  // 若到期落在行权价之上，内在价值 = (S-K)*mult*张数，扣掉成本后的倍数
  return { cost, notional, breakeven, requiredMovePct, pITM, maxLoss: cost };
}

/** 到期时给定标的价的每张净盈亏。 */
export function payoffAtExpiry(option, contracts, spotAtExpiry) {
  const intrinsic = option.isCall
    ? Math.max(spotAtExpiry - option.strike, 0)
    : Math.max(option.strike - spotAtExpiry, 0);
  const value = intrinsic * option.multiplier * contracts;
  const cost = option.askCost * contracts;
  return value - cost;
}

/** 方便：把一张期权的"涨到 X% 能赚几倍"摊开。 */
export function scenarioTable(option, spot, contracts = 1) {
  const moves = [-0.10, -0.05, -0.03, 0, 0.03, 0.05, 0.10, 0.15, 0.20];
  return moves.map((m) => {
    const s = spot * (1 + m);
    const pnl = payoffAtExpiry(option, contracts, s);
    const cost = option.askCost * contracts;
    return { move: m, spot: s, pnl, multiple: cost > 0 ? pnl / cost + 1 : 0 };
  });
}
