# Calm Beta, Loud Momentum

[![make.fun bounty](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/mhmadrfqh-fps/free-solana-hourly-bars/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/mhmadrfqh-fps/free-solana-hourly-bars/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)

A deterministic hourly-bars trading bot for the
[Free Solana Hourly Bars Sprint](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
on make.fun, scored on net PnL over a 72-hour forward window of Solana DEX hourly bars
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF) against a buy-and-hold baseline.

## Strategy

Buy-and-hold is fully invested from the first bar: it captures a whole rally, but also eats a
whole drawdown. This bot splits the difference with two layers.

1. **Probe basket.** On the first tradable batch it buys an equal-weight basket worth 35% of
   equity across the whole universe. That keeps some market beta from the start and guarantees
   trading activity whatever the window does, without committing the full account before any
   trend is visible.
2. **Momentum overlay.** Every 6 bars each symbol is scored on 6/12/24-bar momentum, the
   EMA5-vs-EMA13 gap, and distance above EMA13. Only symbols with a clearly positive score and
   price at or above their EMA13 are eligible. The top 5 by score per unit of realized
   volatility receive target weights proportional to score/volatility, capped at 25% per symbol
   and capped again by pool depth (target notional at most 0.08% of the shallowest pool hop) so
   constant-product price impact stays small. Total exposure scales with market breadth and the
   median 6-bar momentum across the universe: near fully invested in a broad uptrend, mostly in
   cash when the tape is falling.

Risk and churn controls:

- Rebalances only on the 6-bar schedule, and only when a position is more than 8% of equity
  below target (buys) or 5% above it (sells) — every order pays fee, slippage and impact, and
  fills at the next bar's open, so small adjustments are not worth trading.
- A position trading 6% below its average cost gets a zero target (catastrophe stop).
- Buys are scaled to cash on hand, since sell proceeds cannot fund buys in the same reply.
- Slippage caps of 250 bps (buys) / 400 bps (sells) refuse fills that gap too far from the
  decision close.
- Fully deterministic: no clock, no randomness, no environment access. The same bars always
  produce the same orders.

## Layout

- `main.ts` — the strategy (entrypoint, run with Node 22+).
- `vendor/makefun-bars.ts` — the vendored `agent-fun/bars-replay/v1` bot shim from the
  competition kit, copied unchanged as the rules require.
- `LICENSE` — MIT.

## Development result

On the kit's published dev window (136 hourly bars, a broad downtrend), the bot lost materially
less than the buy-and-hold baseline while keeping max drawdown in the low single digits —
the defensive exposure scaling doing its job. Parameters were chosen for robustness across
rolling 72-hour sub-windows of the dev data rather than fitted to the full window.

## Local dev results

- Dev PnL: -358.18 USDC vs buy-and-hold baseline -869.34 USDC (margin +511.16 USDC).
- 20 trades, 0 rejected.
- Max drawdown: 4.04%.
- Deterministic: the same bars always produce the same orders.
