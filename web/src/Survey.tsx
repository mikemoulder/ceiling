import run from '../../evidence/survey-run.json';

const { totals } = run;
const RAN_ON = new Date(run.ranAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

const PARTS = [
  { name: 'One key is enough', count: totals['one-key'], tone: 'one' },
  { name: 'Several keys together', count: totals['several-keys'], tone: 'several' },
  { name: 'The issuer is locked', count: totals.nobody + totals.offers + totals.contract, tone: 'locked' },
  { name: 'The account in charge is gone', count: totals.gone, tone: 'gone' },
];

/** How many keys guard the best-known assets on mainnet. */
export function Survey() {
  const label = PARTS.map(({ name, count }) => `${name}: ${count}`).join('. ');
  return (
    <section id="survey">
      <h2>For {totals['one-key']} of {run.assets.toLocaleString('en-US')} known assets, one key is enough</h2>
      <p className="lead">
        We read the best-rated assets on Stellar mainnet and counted the keys it takes to create more units. A thief
        needs just as many.
      </p>
      <div className="share" role="img" aria-label={label}>
        {PARTS.map(({ name, count, tone }) => (
          <span key={name} className={tone} style={{ flexGrow: count }} />
        ))}
      </div>
      <dl className="legend">
        {PARTS.map(({ name, count, tone }) => (
          <div key={name}>
            <dt className={tone}>{count}</dt>
            <dd>{name}</dd>
          </div>
        ))}
      </dl>
      <p className="note">
        Mainnet, {RAN_ON}, best rated on StellarExpert. A single key may still be split between people or kept in
        hardware, which the ledger does not show. {totals.offers} of the locked issuers still have an open offer that
        creates units. Repeat it with <code>npm run survey</code>.
      </p>
    </section>
  );
}
