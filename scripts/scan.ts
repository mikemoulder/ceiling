/** Lists every way new units of an asset can be created. Usage: npm run scan -- CODE:ISSUER */
import { Asset } from '@stellar/stellar-sdk';
import { CODE_HASH } from '../src/ceiling.ts';
import { judge, snapshot } from '../src/mint-paths.ts';

const [code, issuer] = (process.argv[2] ?? '').split(':');
if (!code || !issuer) {
  console.error('Usage: npm run scan -- CODE:ISSUER (testnet)');
  process.exit(2);
}
const paths = judge(await snapshot(new Asset(code, issuer)), CODE_HASH);
for (const path of paths) console.log(`${path.verdict.padEnd(8)}${path.path}: ${path.detail}`);
process.exitCode = paths.every((path) => path.verdict === 'closed') ? 0 : 1;
