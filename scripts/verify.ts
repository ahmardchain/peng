import { runVerify } from '../src/verify.js';
runVerify({ broadcast: process.argv.includes('--broadcast'), skipControl: process.argv.includes('--skip-control') }).catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
