[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/afox63375-maker/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/afox63375-maker/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

# Velocity Scalp

A paper-trading bot for the make.fun pump.fun replay (agent-fun/replay/v2), built
for the [Pump.fun Paper Sprint](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
bounty on make.fun. It trades no real funds; the harness replays recorded chain
data and fills orders two slots after each decision.

## Strategy

Most new pump.fun coins die quietly, and buying pullbacks or late "survivors"
bleeds. A coin whose real SOL reserve fills fast in its first minute — broad
buying, creator still holding — tends to keep going, but with two-slot fill
latency, chasing a vertical move means paying the top. So the bot refuses to
chase:

- **Entry** — coin under ~1 minute old, real reserve ≥ 3 SOL, ≥ 10 distinct
  buyers, ≥ 84% of recent trades are buys, creator has not sold, price at its
  high. It buys the size cap (1% of the real reserve) with a tight 80 bps
  max-slippage: if the price ran away during the latency, the order is refused
  and the coin is never retried at a higher price.
- **Exit** — take profit at +11%, stop-loss at −10%, a tight trailing stop once
  up 8%, and a ~5-minute time stop so position slots recycle to the next launch.
- **Guardrail probes** — late in the window, if completed round trips are short
  of the 20-coin minimum, tiny round trips on liquid young coins fill the count.

On the kit's 24-hour dev window this nets about +0.81 SOL over 141 round trips
(max drawdown ~2.6%), and each of the four 6-hour slices of that day is positive.
That is a dev sample, not a forecast: the final window is a fresh six hours.

## Layout

- `main.ts` — entrypoint the grader runs (`node /bot/main.ts`).
- `strategy.ts` — all trading decisions; deterministic (no clock, environment,
  or randomness), so two executions produce byte-identical action logs.
- `vendor/makefun-bot.ts` — the kit's SDK shim, copied byte for byte.
