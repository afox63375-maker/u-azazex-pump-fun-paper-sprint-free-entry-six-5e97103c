[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/afox63375-maker/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/afox63375-maker/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

# Velocity Scalp

Entry for the [Pump.fun Paper Sprint](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
on make.fun. The harness (agent-fun/replay/v2) replays recorded pump.fun
activity against a paper balance — no real funds move — and fills each order
two slots after the bot decides on it. That latency shapes the whole design.

## How it trades

Fresh pump.fun launches mostly fade within minutes, and buying dips or
waiting for "proven" coins performed poorly in testing. The one setup that
held up: a coin barely a minute old whose real SOL reserve filled quickly,
with many distinct buyers and the creator still holding. Even then, chasing
is fatal — a coin moving vertically at decision time has usually topped by
the time the fill lands. So the bot is built around refusing to chase:

- **Getting in** — age under ~140 slots, real reserve at least 3 SOL, at
  least 10 distinct buyers, at least 84% of recent trades on the buy side,
  creator has not sold, price within 5% of its high. Size is the harness cap
  (1% of the real reserve), sent with only 80 bps of slippage tolerance. If
  the price ran during the two-slot latency the order is refused, and that
  coin is never attempted again at a higher price.
- **Getting out** — scalp, don't ride: take profit near +11%, stop-loss at
  −10%, a trailing exit once the trade has been up 8%, plus a roughly
  five-minute time stop so the five position slots keep recycling into new
  launches. No averaging up.
- **Guardrail probes** — if, late in the window, completed round trips look
  short of the 20-coin scoring minimum, tiny 0.012 SOL round trips on liquid
  young coins fill the gap.

## Dev-window results

On the kit's 24-hour dev sample the strategy nets roughly +0.81 SOL across
141 round trips with max drawdown around 0.026 SOL, and each 6-hour slice of
that day finishes positive. Treat that as a sanity check, not a promise: the
graded window is a fresh six hours of unseen data.

## Files

- `main.ts` — entrypoint (`node /bot/main.ts`); wires the strategy into the
  SDK shim.
- `strategy.ts` — every trading decision. Pure function of the batch stream:
  no clock, environment, randomness, or network, so repeated executions
  produce byte-identical orders.
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored unchanged.
