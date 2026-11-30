// Solana memecoin sprint bot for agent-fun/replay/v2.
// Run by the grader as `node /bot/main.ts` (Node 22 strips the types; no build,
// no install). The strategy lives in strategy.ts; the SDK shim is the kit's
// sdk/ts/makefun-bot.ts, vendored byte for byte.
//
// The strategy in brief (probe-and-scale): most new coins dump after their
// launch pump, so the bot never buys the pump. It waits for a coin whose real
// SOL reserves have grown to at least 2.5x their level 10 slots earlier —
// price up too, with several distinct buyers — then risks only a 0.01 SOL
// probe. Each confirmed +5% price step scales the position in, up to 0.50 SOL
// at cost, and the position runs until take profit (+100%), a 20% trailing
// stop once up 8%, a 10% stop loss, or 1800 slots, whichever comes first.
// Losers stay probe-sized; the rare runners pay for all of them. A probe
// insurance flow tops the run up to 22 round-tripped coins so the 20-coin
// guardrail is met even in a quiet window.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

// One strategy instance, built from the tuned default parameters, serves
// every batch the harness sends for the whole run.
const onBatch = createStrategy(DEFAULT_PARAMS);

await runBot({ onBatch });
