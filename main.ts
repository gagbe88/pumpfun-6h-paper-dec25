// Entry point the grader runs: node /bot/main.ts. The SDK shim in vendor/ is the kit's
// sdk/ts/makefun-bot.ts, byte for byte, and the strategy lives in strategy.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
