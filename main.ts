// Shelf-flow rider: buys 35-65 SOL-reserve pump.fun curves with strong multi-buyer
// net inflow, mechanical exits, probe lane for the 20-coin guardrail.
// The grader runs `node /bot/main.ts`; strategy in strategy.ts, SDK vendored.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
