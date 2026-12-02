# zedquant — Honest quantitative trading research

**I backtest trading strategies on real exchange data and publish the results, including the ones that fail.**

Most trading content shows wins. This repository shows the full record: 8,000+ candles of real BTC data, six strategies, every negative result, and the account balance that went with it.

---

## The experiment

**Setup:** 30 USDT on Gate.io perpetual futures. Goal: double the account in one week.

**Method:** Event-driven backtester, no look-ahead, conservative fees (0.075% taker per side), stop-before-target ordering on ambiguous candles.

**Result:** The goal is not achievable. Not because the strategy was bad — because the arithmetic does not allow it.

| Target | Realistic outcome |
| --- | --- |
| +100% in one week | 6.5% probability via multi-trade compounding; negative expectation |
| +100% via single max-leverage bet | 42.8% probability, but expected value is −14.4% |
| +50% in one week | 52% hit rate, average terminal value 0.96x (still negative) |
| "Don't lose money" | 52.2% hit rate, average terminal value 1.004x (barely positive) |

## Why doubling fails

To double in one week you need +100%. Over 47 sampled weeks of real BTC hourly data, the price moved more than 4% within a week an average of **1.38 times** — and **12 of those 47 weeks had zero such moves**.

- Light position sizing: can't reach +100%
- Heavy position sizing: liquidation arrives first
- More trades: fees (0.15% round trip) consume the edge

The strategy's win rate was 50.2%. After fees, the expectation went negative. **No parameter tuning escapes this.**

## What I tested

| Approach | Result |
| --- | --- |
| Trend following (Donchian, EMA cross) | Win rate 50.2%, negative after fees |
| Squeeze breakout with asymmetric payoff | Only 1.5% of trades reached the 8R target; negative expectation |
| Buying OTM options | Profit came entirely from 3 lottery wins; removing them gave −17.80 USDT |
| 3x leveraged tokens | Structural decay: TSLA +2% while TSLA3L −56.5% |
| Prediction markets (sports/esports) | Fee only 0.75%, but needs 0.16pp edge over a well-priced market |
| Funding rate arbitrage | Genuinely positive: 4.17% annualized, ~1.25 USDT/year on 30 USDT |

## What actually works

**Funding rate arbitrage** is the only strategy here with positive expectation:

- Long spot + short perpetual, delta neutral
- Collects funding payments (86.7% of 8-hour periods positive)
- Annualized 5.00% on historical average
- **But:** 30 USDT earns 1.25 USDT per year. The bottleneck is capital, not strategy.

## Repository structure

```
src/
  gate.mjs         Gate.io v4 client: SHA512 signing, rate limiting
  risk.mjs         Risk engine: position sizing, drawdown halts, circuit breakers
  backtest.mjs     Event-driven backtester, no look-ahead
  indicators.mjs   EMA / ATR / Donchian / RSI
  strategy.mjs     Three strategies
  live.mjs         Live executor: exchange-side stops, position adoption
  options.mjs      Black-Scholes pricing, implied volatility, payoff
  sports.mjs       Sports odds from public data (ESPN/DraftKings)
scripts/
  doubling-math.mjs      Why weekly doubling is impossible (probability DP)
  leverage-doubling.mjs  Real K-line test: which leverage maximizes doubling
  option-robustness.mjs  Falsifying my own option result
  funding-arb.mjs        Funding rate arbitrage feasibility
  sports-backtest.mjs    Sports model backtest (71.5% directional accuracy)
tests/
  risk.test.mjs     16 risk control tests
  live.test.mjs     8 live executor tests
  closeout.test.mjs 6 intraday closeout tests
```

## Two mistakes I made and corrected

Both are documented because the correction matters more than the result.

**1. A 103% return that wasn't real.** The option backtest priced options with historical volatility, while markets price with implied volatility. Raising the pricing assumption by 20% turned +103% into −6.9%. Worse: the single largest win was 65% of all profit — removing the best 3 trades gave −17.80 USDT.

**2. A "+1.61R" breakout that wasn't real.** I counted "expired in profit" trades as full 8R wins. Only 4 of 269 trades actually hit the 8R target (1.5%). Real expectation: −0.45R.

Both were caught by re-checking. If I had published the first numbers, they would have looked like proof that the strategy worked.

## Running it

```bash
node scripts/doubling-math.mjs      # why doubling fails
node scripts/leverage-doubling.mjs  # leverage vs doubling probability
node scripts/funding-arb.mjs        # the one positive-expectation strategy
node tests/risk.test.mjs            # 16 tests
node tests/live.test.mjs            # 8 tests
```

No dependencies. Node 20+.

## Status

Research project. Not financial advice. The only strategy with positive expectation earns roughly 4% annualized, which on this account size is under 10 RMB per year.

If you are looking for a way to double a small account in a week: this repository is a detailed argument that it does not exist.
