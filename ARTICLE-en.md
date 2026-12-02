# I spent a week trying to double a $30 account. The goal is mathematically impossible.

**This is not a "how I made money" post. It is a post-mortem on a target that arithmetic rejects.**

If you are looking for a way to double a small account fast, the answer is: it does not exist. Here is the full derivation.

---

## Setup

| Item | Value |
| --- | --- |
| Capital | 30 USDT (~$30) |
| Goal | Double to 60 USDT in one week |
| Market | Gate.io perpetual futures |
| Data | 8,000 hourly BTC/USDT candles (Jan–Dec 2026) |
| Fees | 0.075% taker per side, 0.15% round trip |
| Method | Event-driven backtest, no look-ahead, stop-before-target on ambiguous candles |

## Result 1: The win rate required exceeds 100%

Doubling means +100%. Split across 10 trades, each needs +7.18% of equity.

At a 1.5:1 reward-to-risk ratio:

```
Expected per trade = p × 1.5R − (1−p) × 1R
Required: 7.18% / 2% risk = 3.59R
Solve: p = 183.5%
```

**183.5% win rate does not exist.** Changing the ratio does not help: at 40% win rate you need 10.5:1. Real trend strategies run 1.5–2.5:1.

This is not a strategy problem. The denominator is zero.

## Result 2: There aren't enough moves in a week

Doubling at 25x requires BTC to move 4%. Across 47 week-windows of real hourly data:

| 4%+ swings per week | Weeks |
| --- | --- |
| 0 | 12 |
| 1 | 17 |
| 2 | 9 |
| 3 | 5 |
| 4+ | 4 |

**Average 1.38 — and 12 of 47 weeks (26%) had none at all.**

## Result 3: Leverage doesn't help, it just accelerates liquidation

Simulating "open at a random hour, hold 7 days, see which comes first":

| Leverage | Move to double | Liquidation distance | Doubling rate |
| --- | --- | --- | --- |
| 25x | ±4.00% | ±3.55% | 39.4% |
| 50x | ±2.00% | ±1.55% | 45.8% |
| 100x | ±1.00% | ±0.55% | 39.6% |
| 200x | ±0.50% | ±0.22% | 25.5% |

**Liquidation distance is always shorter than the target distance.** Maintenance margin and fees make the loss side trigger first.

50x peaks at 45.8% — but 54.2% of the time you are wiped out. At 200x, BTC moving 0.22% (~$130) against you is enough, which happens almost every hour.

Compounding it: at 50x, four consecutive winning weeks is 4.41%. Eight weeks is 0.195%.

## Result 4: Fees eat the only edge that existed

I tested six strategies on 8,000 candles. Best directional accuracy: 54.4%. After fees:

```
Risk 3% per trade, stop distance 1%  →  position = 3x equity
Round-trip fee = 0.075% × 2 × 3 = 0.45% of equity per trade
19 trades/week → 8.55% cumulative
Break-even win rate: 57.5%.  Actual: 50.2%
```

**More trades means more certain loss.** This is why multi-trade compounding reached only 6.5% doubling probability while a single full-margin bet reached 42.8% — the former gets ground down by fees.

## Two mistakes I made and corrected

Both produced attractive numbers. Both were wrong.

**Mistake 1: an option backtest showing +103%, annualized 6,363%.**

I priced options with historical volatility; markets price with implied volatility. Raising the pricing assumption 20% turned +103% into **−6.9%**. Worse, 65% of total profit came from a single trade — **removing the best 3 trades gave −17.80 USDT**.

**Mistake 2: a breakout strategy showing +1.61R.**

I counted "expired in profit" as full 8R wins. Only 4 of 269 trades actually reached 8R (1.5%). Real expectation: **−0.45R**.

Both were caught by re-checking. Published unchecked, they would have looked like proof.

## The one thing that actually works

**Funding rate arbitrage:**

```
Long spot + short perpetual (delta neutral)
Collect funding payments — positive in 86.7% of 90 historical periods
Average 0.00457% per 8 hours
Annualized 5.00%
```

**On 30 USDT this earns 1.25 USDT per year.**

The bottleneck is capital, not strategy.

## Summary

| Target | Achievable |
| --- | --- |
| +100% in one week | No — arithmetic forbids it |
| +50% in one week | 52% hit rate, but 0.96x average terminal value (negative) |
| Don't lose money | 52.2% hit rate, 1.004x average (barely positive) |
| Long-term positive edge | 4–5% annualized; absolute return scales with capital |

With a few hundred dollars, every strategy earns a few dollars. **The only real lever is capital, not leverage.**

## Code

```bash
node scripts/doubling-math.mjs      # why doubling is impossible (probability DP)
node scripts/leverage-doubling.mjs  # real doubling rates by leverage
node scripts/fee-optimize.mjs       # how fees consume the edge
node scripts/funding-arb.mjs        # the only positive-EV strategy
```

No dependencies. Node 20+.

---

*Not financial advice. A record of a failed experiment and why it had to fail.*
