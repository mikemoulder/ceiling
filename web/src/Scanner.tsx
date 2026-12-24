import { Asset } from '@stellar/stellar-sdk';
import { type FormEvent, useState } from 'react';
import judge from '../../evidence/judge-run.json';
import { judge as judgePaths, type MintPath, snapshot } from '../../src/mint-paths.ts';
import { MAINNET, TESTNET } from '../../src/network.ts';
import { type Finding, issuerFacts, review } from '../../src/preview.ts';

type Result =
  | { phase: 'idle' }
  | { phase: 'busy' }
  | { phase: 'failed'; reason: string }
  | { phase: 'done'; asset: string; paths: MintPath[]; findings: Finding[] };

const NAMES: Record<MintPath['path'], string> = {
  'issuer-account': 'Recreate the issuer account',
  'issuer-keys': 'Sign with the issuer’s keys',
  'one-time-signers': 'Use a one-time signer',
  'issuer-offers': 'Buy from an open sell offer',
  'asset-admin': 'Mint as the contract admin',
  allowances: 'Spend an old allowance',
};
const VERDICTS: Record<MintPath['verdict'], string> = { open: 'Open', closed: 'Closed', unknown: 'Unknown' };

const GROUPS: { levels: Finding['level'][]; title: string }[] = [
  { levels: ['blocks', 'accept'], title: 'To settle first' },
  { levels: ['forever'], title: 'Final from then on' },
];

function parse(text: string): Asset {
  const [code = '', issuer] = text.trim().split(':');
  if (!issuer) throw new Error('Write the asset as CODE:ISSUER');
  try {
    return new Asset(code, issuer);
  } catch {
    throw new Error('That is not a valid asset code and issuer address');
  }
}

export function Scanner() {
  const [text, setText] = useState(judge.fundB);
  const [mainnet, setMainnet] = useState(false);
  const [result, setResult] = useState<Result>({ phase: 'idle' });

  async function scan(event: FormEvent) {
    event.preventDefault();
    try {
      const asset = parse(text);
      setResult({ phase: 'busy' });
      const network = mainnet ? MAINNET : TESTNET;
      const found = await snapshot(asset, judge.codeHash, network);
      const paths = judgePaths(found, judge.codeHash, asset.contractId(network.passphrase), asset.getIssuer()!);
      // Only an issuer that can still sign has something left to lock.
      const unlocked = paths.some(({ path, verdict }) => path === 'issuer-keys' && verdict === 'open');
      const findings = unlocked ? review(asset, await issuerFacts(asset, network), found) : [];
      setResult({ phase: 'done', asset: asset.code, paths, findings });
    } catch (error) {
      setResult({ phase: 'failed', reason: error instanceof Error ? error.message : String(error) });
    }
  }

  const pick = (asset: string) => () => {
    setText(asset);
    setMainnet(false);
    setResult({ phase: 'idle' });
  };
  const open = result.phase === 'done' ? result.paths.filter((p) => p.verdict === 'open').length : 0;

  return (
    <section id="scan">
      <h2>Who can create more of an asset?</h2>
      <p className="lead">
        The scanner checks the six ways new units can appear, and what locking the issuer would make final. It only reads
        public data, on testnet or mainnet.
      </p>
      <form onSubmit={scan}>
        <label>
          <span>Asset</span>
          <input value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} autoComplete="off" />
        </label>
        <label>
          <span>Network</span>
          <select value={mainnet ? 'main' : 'test'} onChange={(e) => setMainnet(e.target.value === 'main')}>
            <option value="test">Testnet</option>
            <option value="main">Mainnet</option>
          </select>
        </label>
        <button disabled={result.phase === 'busy'}>{result.phase === 'busy' ? 'Reading the ledger' : 'Scan'}</button>
      </form>
      <p className="note">
        Try{' '}
        <button type="button" className="link" onClick={pick(judge.fundA)}>
          Fund A, with an ordinary issuer
        </button>{' '}
        or{' '}
        <button type="button" className="link" onClick={pick(judge.fundB)}>
          Fund B, under Ceiling
        </button>
        .
      </p>
      <div aria-live="polite">
        {result.phase === 'failed' && <p className="problem">{result.reason}</p>}
        {result.phase === 'done' && (
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>{open === 0 ? `${result.asset}: no open way found` : `${result.asset}: ${open} open`}</th>
                  <th>Verdict</th>
                  <th>Why</th>
                </tr>
              </thead>
              <tbody>
                {result.paths.map(({ path, verdict, detail }) => (
                  <tr key={path}>
                    <th scope="row">{NAMES[path]}</th>
                    <td className={verdict === 'open' ? 'bad' : ''}>{VERDICTS[verdict]}</td>
                    <td className="why">{detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {result.phase === 'done' && result.findings.length > 0 && (
          <div className="preview">
            <h3>If this issuer were locked today</h3>
            {GROUPS.map(({ levels, title }) => {
              const lines = result.findings.filter(({ level }) => levels.includes(level));
              return (
                lines.length > 0 && (
                  <div key={title}>
                    <h4>{title}</h4>
                    <ul>{lines.map(({ text: line }) => <li key={line}>{line}.</li>)}</ul>
                  </div>
                )
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
