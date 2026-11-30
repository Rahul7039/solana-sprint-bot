// Solana memecoin sprint bot for agent-fun/replay/v2.
// Run by the grader as `node /bot/main.ts` (Node 22 strips the types; no build,
// no install). The strategy lives in strategy.ts; the SDK shim is the kit's
// sdk/ts/makefun-bot.ts, vendored byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot({
  onBatch: createStrategy(DEFAULT_PARAMS),
});
