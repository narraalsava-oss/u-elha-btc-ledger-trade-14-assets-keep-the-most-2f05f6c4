# STRATEGY.md — BTC Ledger bot (v2)

## What the bot does

The bot trades ETH, SOL and RAY against BTC on 15-minute candles, starting
from 1 BTC. It has exactly one way in and two ways out:

**Entry — breakout.** Per asset, independently: when an asset's close is
above the highest close of its previous 24 bars (a new 6-hour high), buy
50% of total holdings (E = BTC balance + positions at latest closes). At
most two assets can be held at once (50% each — cash-constrained after
that). No buys after step 280: a buy that late cannot earn its 0.3% fee
back before the window ends.

**Holding.** Otherwise the bot holds every position to the end of the
window. There is no trend exit, no take-profit, no rebalancing.

**Exits — crash guards only.** Two, both at 800 bps, both inert on the
practice window:
- Trailing stop: sell 100% of an asset when its close falls 800 bps below
  the highest close since that position's entry.
- Portfolio drawdown brake: when total equity falls 800 bps below its
  running peak, sell 100% of every position on that step and pause buys
  for 8 bars (2 hours).

## Why this shape (measured, not assumed)

The score is final BTC × (1 − worst drawdown), and a drawdown once taken
never recovers — the multiplier is set by the worst step of the run. That
makes the design a trade-off between capturing the trend and never taking
a deep dip. Everything below was measured on an exact integer mirror of
the replay engine, calibrated to the pBTC against the kit's grade-local
on the hold and momentum baselines, then confirmed with grade-local on
this bot.

- The kit's momentum baseline (buy 20% on up candles, sell all on down
  candles) scores **0.6209** on practice: 440 trades, 0.232 BTC of fees,
  21.2% worst drawdown. Churn is the enemy at 0.3% per trade.
- Every active-trading variant tested scored worse than buy-and-hold:
  trend followers (16/32/48-bar returns, entries 50–300 bps) 0.91–1.05,
  breakout-with-exit 0.97–1.00, dip-in-uptrend 1.01–1.03, z-score entries
  1.01–1.04, take-profit halves 1.04, drawdown brakes under 500 bps
  0.96. Each round trip costs 60 bps and 15-minute noise whipsaws every
  exit rule.
- Buy-and-hold on the practice tape: ETH 1.0689, split 34/33/33 1.0552,
  RAY 1.0404, SOL 1.0261.
- This bot (breakout entry, hold, 800 bps guards): practice
  **1.0674** — final BTC 1.0943, worst drawdown 2.46%, 2 trades
  (RAY at step 43, ETH at step 51), 0 rejected decisions, fees
  0.0063 BTC. It matches buy-and-hold ETH on the score while ending
  with more BTC (1.0943 vs 1.0886).
- Walk-forward (144-step windows, stride 72): 0.982 / 0.960 / 1.052,
  worst 0.960. 96-step windows (stride 48): worst 0.962, mean 0.993.
- Stress tapes: on an inverted (falling) tape the guards lift the score
  from 0.8061 to 0.8540 (drawdown capped 10.69% → 8.07%); on a reversed
  tape, 0.9076 vs buy-and-hold ETH's 0.8180. The bot gives up ~0.0015
  against buy-and-hold on a rally tape and saves 0.04–0.09 on a falling
  one.

## Bookkeeping (how it decides with no balance feed)

The replay sends no balance. The bot reconstructs its books exactly as
the engine does: a buy decided on a line fills at that asset's next
candle's open (spend less 0.3% fee buys the quantity); a sell fills at
the next open (proceeds less 0.3%); the BTC balance moves only at fills;
total holdings E is the BTC balance plus every position at its latest
close. All money math is BigInt — exact integers, no float anywhere.
A buy is only sent when the spend fits the BTC balance less waiting
buys; a sell only when something is left to sell. On the practice
window the bot sends 0 rejected decisions.

## Determinism

Every decision is a pure function of the lines seen so far: fixed
lookbacks and thresholds, no clock, no randomness, no network. Two runs
on the same candles give byte-identical answers (grade-local L1 regrade
reproduced byte for byte).

## Honest limits

- This is a regime-adaptive buy-and-hold, not a market-timing system.
  If the final window (11–14 Dec) is a strong alt rally, it should
  score near its practice level (~1.06–1.09). If alts fall hard against
  BTC, the guards cap the damage but the score will still be well under
  1.0 — no strategy in this family can manufacture a gain from a
  falling tape.
- All parameters were fitted on one 288-step practice tape plus its
  sub-windows and two stress tapes. The final tape is a fresh draw;
  the 24-bar breakout and 800 bps guards are deliberately coarse so
  they do not depend on fine structure of the practice tape.
- The bot makes 2 trades on practice. That is a feature (fees), not a
  lack of effort: every additional trade tested cost more than it earned.
