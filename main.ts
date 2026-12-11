// Velocity Scalp: tight-slippage momentum scalps on fast-filling new pump.fun
// coins. Entry for the paper replay harness agent-fun/replay/v2.
//
// The grader runs `node /bot/main.ts`: the vendored SDK shim owns the stdio wire
// (hello / batch / orders / slot), strategy.ts holds every trading decision.
// Deterministic by construction: no clock, no environment, no randomness — the
// same batch stream always produces the same orders, byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
