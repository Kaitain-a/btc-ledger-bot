# Strategy

## What the bot does

`main.ts` is a paper-trading bot for make.fun's **BTC Ledger** bounty. It starts
with 1 BTC of paper money and trades ETH, SOL and RAY against BTC on 15-minute
candles. It reads one candle line per asset per step on stdin and answers each
line with exactly one JSON decision line on stdout (`hold`, `buy` or `sell`
with a whole-number percent). Trades fill at the asset's next candle open with
a 0.3% fee. The score is the final BTC times (1 − worst drawdown), so the
whole strategy is built around one idea: **ride real uptrends, exit the moment
they break, and never let a drawdown compound**.

## Signals

Each asset gets two exponential moving averages of its BTC-quoted close:

- **Fast EMA, span 12** (~3 hours of 15-minute closes).
- **Slow EMA, span 48** (~12 hours).

A 0.2% hysteresis band separates the two regimes, so noise around the
crossover does not flip the signal every line:

- **Bullish** while fast EMA > slow EMA × 1.002.
- **Bearish** while fast EMA < slow EMA × 0.998.
- **Neutral** in between: hold whatever the current position is.

The first 40 steps (~10 hours) are a warm-up: the bot answers `hold` while
the slow EMA settles, and trades nothing.

## Entries and exits

- **Entry.** When an asset has been bullish on **two consecutive closes**,
  the bot is flat in it, and it is past its re-entry cooldown, it buys **20%
  of total holdings**. The two-close confirmation is the point: a single
  bullish close is usually a whipsaw, and each entry costs 0.3% in fees, so
  the bot waits one extra 15-minute bar to be sure the trend is real before
  paying to enter. Twenty percent is deliberately small: with three assets
  the book is at most 60% invested, so no single asset and no single whipsaw
  can sink the score, and the 0.3% fee per trade stays a small cost. The bot
  only ever holds one position per asset and never pyramids into a position
  it already holds.
- **Exit.** When the trend flips bearish while the bot holds the asset, it
  sells the whole position (100%). Exits are immediate and total — a broken
  trend is not averaged down or waited out.

## Drawdown guard

The score multiplies the final BTC by (1 − worst drawdown), so protecting the
peak matters as much as growing it. The bot tracks total holdings against
their peak:

- If holdings fall **3% below the peak**, the guard latches on: on each
  asset's next line it sells the whole position, and that asset then sits out
  a **16-step (~4-hour) re-entry cooldown** so the bot cannot buy straight
  back into the same falling market.
- Once the book is fully flat, the guard unlatches and the peak is
  re-baselined at the new equity, so the guard can arm again from there.

## Ledger

The bot keeps an exact integer shadow ledger (BigInt, pBTC) of its own cash
balance, positions and pending orders, mirroring the house engine's rules:
buys and sells fill at the asset's next candle open, a 0.3% fee is taken on
every fill, and a buy is only sent when its spend fits the cash balance less
the spend of other buys still waiting to fill. Because fills are modelled
exactly, the bot never sends an order the engine would reject for insufficient
funds, and never tries to sell more than it holds.

## Determinism

The bot is a pure function of its input lines: no randomness, no clock, no
network, no file access. Two runs on the same candles produce the same
decision on every line.

## Practice result

Graded locally with the kit CLI on the practice window (2026-12-01 to
2026-12-04, 288 steps):

- **Final BTC:** 1.034217 BTC
- **Worst drawdown:** 1.5672%
- **Score (final × (1 − drawdown)):** 1.018008 BTC
- **Trades:** 9 (ETH 1, SOL 3, RAY 5), 0 rejected, 0 errors

Revision: after this first grade, entries were changed to require two
consecutive bullish closes instead of one (see Entries above), because a
single-bar cross is usually a whipsaw and each entry costs 0.3% in fees.
Re-grading after the change gave the same score, 1.018008 BTC, with the same
9 trades — the confirmation filtered no real entry in the practice window,
and stands as protection against one-bar reversals in the final window.
