// Sandbox entrypoint for Sunda Perp Trend (predicted-perps-week-01).
// The grading sandbox is offline with env_secrets: false; all it does is copy
// the bind receipt PREDICTED.json from the repository root to
// /output/PREDICTED.json. The live trading bot (node/bot.mjs) runs on the
// entrant's own machine against predicted.gg during the race window.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(OUTPUT_DIR, { recursive: true });
try {
  copyFileSync(join(BOT_DIR, 'PREDICTED.json'), join(OUTPUT_DIR, 'PREDICTED.json'));
  console.log('PREDICTED.json copied to output');
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}
