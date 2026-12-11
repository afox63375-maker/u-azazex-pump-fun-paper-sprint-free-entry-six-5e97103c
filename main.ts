// Velocity Scalp entrypoint for the agent-fun/replay/v2 paper harness.
//
// The grader launches this file with Node (`node /bot/main.ts`). All wire
// handling — reading the hello handshake, consuming batch lines keyed by
// slot, and writing back orders — lives in the vendored SDK shim under
// vendor/. The actual trading judgement lives in strategy.ts; this file
// only wires the two together with the tuned default parameters.
//
// Determinism note: nothing here reads a clock, the environment, or a random
// source, so identical batch streams produce identical orders every run.

import { runBot } from './vendor/makefun-bot.ts';
import { DEFAULT_PARAMS, createStrategy } from './strategy.ts';

// Hand the strategy to the shim; it drives onBatch for every batch received.
await runBot(createStrategy(DEFAULT_PARAMS));
