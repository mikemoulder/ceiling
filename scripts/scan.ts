/** Lists every way new units of an asset can be created. Usage: npm run scan -- CODE:ISSUER */
import { Asset } from '@stellar/stellar-sdk';
import { judge, snapshot } from '../src/mint-paths.ts';
import { PASSPHRASE } from '../src/network.ts';
import { build } from './build.ts';

const [code, issuer] = (process.argv[2] ?? '').split(':');
if (!code || !issuer) {
  console.error('Usage: npm run scan -- CODE:ISSUER (testnet)');
  process.exit(2);
}
const asset = new Asset(code, issuer);
const paths = judge(await snapshot(asset, build.hash), build.hash, asset.contractId(PASSPHRASE));
for (const path of paths) console.log(`${path.verdict.padEnd(8)}${path.path}: ${path.detail}`);
process.exitCode = paths.every((path) => path.verdict === 'closed') ? 0 : 1;
