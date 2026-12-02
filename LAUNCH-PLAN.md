# 发布计划与文案

三个渠道，按"存活概率 × 精准度"排序。每个渠道的文案都在下面，可直接复制使用。

---

## 渠道 1：Reddit — r/algotrading

**为什么选这个**：这里聚集的是真的在写代码做量化的人。他们讨厌推销，但**极其欢迎可复现的数据和诚实的失败记录**。

**发布规则注意**：
- 不发链接到帖子正文（会被判为自我推广）
- 只在评论区或 profile 里留 GitHub
- 标题要像"研究分享"而非"推广"

**标题**：
```
I backtested 6 strategies on 8,000 BTC candles trying to double a $30 account. All were negative. Here's the data.
```

**正文**：
```
I set out to test one specific question: can a $30 account be doubled in a week?

Short answer: no. Here's what the data showed.

Setup:
- Gate.io perpetual futures, 0.075% taker per side
- 8,000 hourly BTC/USDT candles, Jan-Dec 2026
- Event-driven backtest, no look-ahead, stop-before-target on ambiguous bars

What I tried:
1. Donchian channel breakout (20/10, ATR stop)
2. EMA cross (20/50)
3. RSI mean reversion
4. Squeeze breakout with 1:8 asymmetric payoff
5. Buying OTM options
6. 3x leveraged tokens

Results:
- Best directional accuracy across strategies: 54.4%
- After 0.15% round-trip fees, everything went negative
- Squeeze breakout: only 4 of 269 trades actually hit the 8R target (1.5%)

The fees math is the killer:
risk 3% per trade, 1% stop distance → 3x position size
0.075% × 2 × 3 = 0.45% of equity per round trip
19 trades/week = 8.55% cumulative drag
Break-even win rate: 57.5%. Actual: 50.2%

Leverage testing (real K-lines, hold 7 days, see what hits first):
25x: 39.4% doubling rate | 50x: 45.8% | 100x: 39.6% | 200x: 25.5%
Liquidation distance is always shorter than the target distance.

Two results I had to retract:
- An option backtest showing +103% annualized 6,363%. It priced with historical vol; markets use implied vol. Adjusting 20% turned it to −6.9%. Also 65% of profit came from one trade — dropping the best 3 gave −17.80 USDT.
- A breakout showing +1.61R. I'd counted "expired in profit" as full 8R wins. Real expectation: −0.45R.

The only strategy with positive expectation: funding rate arbitrage (delta neutral, long spot + short perp). 5% annualized on historical funding averages. On $30 that's $1.25/year.

No dependencies, Node 20+. Repo and all scripts in my profile if anyone wants to reproduce or find the bugs.

Curious if anyone has found a fee structure where this changes. Maker rebates were the one thing I didn't fully explore.
```

**留 GitHub 的方式**：在 Reddit profile 的 bio 里放，不在帖子里放。

---

## 渠道 2：Hacker News — Show HN

**为什么选这个**："用回测证明某个流行想法不成立"是 HN 的经典热门题材。技术受众，不看粉丝数。

**标题**：
```
Show HN: I backtested six strategies to double a $30 account – all negative
```

**正文**（HN 用纯文本，简洁）：
```
I wanted to test a specific claim: can a small account be doubled in a week using leverage?

Built an event-driven backtester with no look-ahead, tested on 8,000 hourly BTC candles with real 0.075% taker fees.

Six approaches: Donchian breakout, EMA cross, RSI reversion, squeeze breakout with asymmetric payoff, OTM options, 3x leveraged tokens.

Best directional accuracy: 54.4%. After round-trip fees, all negative.

The fee arithmetic dominates: with 3% risk per trade and 1% stop distance, position size is 3x equity. Round-trip cost is 0.45% of equity per trade. At 19 trades/week that's 8.55% drag. Break-even requires 57.5% win rate; the strategies delivered 50.2%.

Leverage doesn't fix it. In real K-line simulation, liquidation distance is always shorter than the distance needed to double (maintenance margin + fees). At 50x: 45.8% doubling rate, 54.2% liquidation.

Two of my own results were wrong and I retracted them:
- Option backtest: priced with historical vol instead of implied vol. Changing the assumption 20% flipped +103% to −6.9%.
- Breakout strategy: miscounted "expired in profit" as full target hits. Real result −0.45R.

One strategy does have positive expectation: funding rate arbitrage, ~5% annualized, but that's $1.25/year on this account size.

Code is dependency-free Node. Happy to discuss the backtester design or where the fee assumptions might be wrong.
```

---

## 渠道 3：TradingView — 发布 Idea

**注意**：TradingView 是图表社区，发"纯文字分析"效果差。需要配图。

**建议的图表**：BTC 周线图，标注 47 个周窗口中的 4% 摆动点。

**标题**：
```
BTC: why a 4% weekly move happens only 1.38 times per week (47-week study)
```

**描述**：
```
I measured how often BTC moves more than 4% within a rolling 7-day window, across 47 weeks of hourly data.

Average: 1.38 times per week.
Weeks with zero such moves: 12 of 47 (26%).

This matters if you use leverage. To double an account at 25x you need a 4% move in your favor — but liquidation sits at 3.55% against you. Maintenance margin and fees make the loss side trigger first.

Full backtest of six strategies (all negative after fees) in my profile.
```

---

## 发布节奏

| 时间 | 动作 |
| --- | --- |
| 第 1 天 | 建 GitHub 仓库（公开），README 用 `README.md` |
| 第 2 天 | Reddit r/algotrading 发帖 |
| 第 3 天 | HN Show HN |
| 第 5 天 | TradingView 发 Idea（需配图） |
| 第 7 天 | 看反馈，只深耕有回应的那个 |

**关键**：一周内不要重复发同样内容到同一平台，会被判 spam。

---

## 预期与验收

**现实预期**：
- Reddit：大概率 10~50 upvote，几条讨论
- HN：可能上首页，也可能 0 评论
- TradingView：几十次浏览

**验收标准**：
- ✅ 有 1 个真实的技术讨论（不是"求带"）
- ✅ GitHub 有 star
- ❌ 不要求立刻有客户

**冷启动的第一阶段是"被看见"，不是"被转化"。**
