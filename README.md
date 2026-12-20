# Equal Bid, Longer Memory — Washout Rotation

[![make.fun · u-vinzsenzo-hourly-solana-trading-5475075b](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/hanifestore/hourly-solana-equal-bid/rank.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/hanifestore/hourly-solana-equal-bid/reward.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)

Entry for the make.fun bounty
[Hourly Solana Trading Bot Sprint](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)
($2, 5 places, free entry). Node 22, `main.ts`, no dependencies beyond the
vendored `vendor/makefun-bars.ts` SDK from the official kit.

## The idea

Qualification is net PnL above the house buy-and-hold baseline over a future
72h window, ranked against the whole field. The dev window is a downtrend
with strong 12h-scale mean reversion (symbols down ≥5% over 12h bounced
+1.1% on average over the next 6h; 12h momentum continuation was negative),
so standing exposure is small and the washout sleeve does the work. Two
changes from the previous edition's inverse-volatility washout bot were
selected on the dev window, its 72h slices and synthetic regimes, not on the
dev score alone: equal-weight washout bids beat inverse-volatility sizing
(the calm symbols bounce less, so shrinking volatile names' bids shrank the
trades that pay), and a longer 6-bar post-exit cooldown beat 4 bars
(re-buying a name right after its stop was a repeated loser).

- **Bar 0:** a 7% equal basket (1% per symbol) — banks the 8-trade
  guardrail with the first rotation trades, keeps a toe in a rally.
- **Core:** 7% in flat or mild-down tape, 0% in a confirmed downtrend;
  scales to 55% / 95% only when breadth confirms an advance (top-4
  volatility-normalized momentum, 24% cap per symbol).
- **Washout rotation (main engine, every bar):** down ≥3.5%/12h or ≥6%
  from the 24h high → equal bid of 20% of equity; down ≥2.5%/6h → 12%;
  both only after a >+0.2% bounce bar. Max two buys per bar, 95% total
  cap, 6-bar cooldown after any exit, no new dip buys past 8% portfolio
  drawdown.
- **Exits:** washouts +4% take-profit, 2.5% trailing stop once up >2%,
  −4.5% stop, 36-bar max hold; core −4% stop, 4.5% trailing once >+1%.
- **Drawdown brake:** core target capped at 30% after a 3% drawdown, 12%
  after 5% — far inside the 25% guardrail.

Deterministic: no clock, no randomness, no network.

## Dev-window result (kit grade-local, 136 hourly bars)

| | Net PnL (USDC) | Max drawdown | Trades |
|---|---|---|---|
| This bot | **+33.18** | **5.02%** | 70 |
| House buy-and-hold | −869.34 | 10.92% | 7 |

Margin over buy-and-hold on the dev window: **+902.51 USDC**, 0 rejected
orders, action log reproduced byte for byte across the harness's two runs
(`19ee89083861df2adcafff0948d4cf180dee8447a6163e8ecce90e33129c04ba`), and a
second grade-local run was identical. On 72h slices of the dev window the
margin was positive in 7 of 9 slices (median +306 USDC); on synthetic 72h
windows (30 seeds × 7 regimes) the margin was positive in 104 of 210 —
most crash / mild-down / chop / mean-reverting windows, and rarely in
strong rallies, where a mostly-cash bot cannot keep up with a
fully-invested basket. The final window is the 72h after entries close,
so this is a guardrail/margin check, not a promise.

## Run it

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process --worktree
```
