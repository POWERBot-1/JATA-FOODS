// Disposable cross-process ledger experiment ONLY. This is not a worker or a
// production coordination library. It intentionally cannot recover quarantine.
import { Client } from 'pg';

const url = 'postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public';
if (process.env.JATA_FOODS_INTEGRATION !== '1' || process.env.DATABASE_URL !== url) throw new Error('Exact disposable local database required');
const [schema, action, rawSlot, generation] = process.argv.slice(2);
const slot = Number(rawSlot);
if (!/^jata_ledger_[a-f0-9]{32}$/.test(schema ?? '') || !Number.isInteger(slot) || slot < 0 || slot > 7 || !/^[a-f0-9]{32}$/.test(generation ?? '')) throw new Error('Invalid fixture input');
const db = new Client({ connectionString: url, connectionTimeoutMillis: 1500, query_timeout: 3000 });
try {
  await db.connect();
  let result;
  if (action === 'claim' || action === 'stale-send') {
    result = await db.query(`UPDATE "${schema}".reservation SET state='ACTIVE', generation=$2, evidence=NULL, deadline=clock_timestamp()-interval '1 second' WHERE slot=$1 AND state='FREE' RETURNING slot`, [slot, generation]);
    if (action === 'stale-send') {
      if (!process.send || result.rowCount !== 1) throw new Error('IPC and successful claim required');
      const pid = (await db.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      process.send({ changed: true, pid });
      const message = await new Promise(resolve => process.once('message', resolve));
      if (message !== 'resume') throw new Error('Unexpected IPC message');
      // Intentionally unsafe counterexample: the ledger does not fence SQL sends.
      await db.query(`SELECT pg_sleep(2) /* stale_${generation} */`);
      process.send({ completed: true });
      process.disconnect();
      process.exitCode = 0;
      result = undefined;
    }
  } else if (action === 'quarantine') {
    result = await db.query(`UPDATE "${schema}".reservation SET state='QUARANTINED' WHERE slot=$1 AND generation=$2 AND state='ACTIVE' RETURNING slot`, [slot, generation]);
  } else if (action === 'release-confirmed') {
    // Only the trusted test harness writes CONFIRMED. This predicate checks
    // structure/generation, NOT the truth or authenticity of the evidence.
    result = await db.query(`UPDATE "${schema}".reservation SET state='FREE', generation=NULL, deadline=NULL, evidence=NULL WHERE slot=$1 AND generation=$2 AND state='CONFIRMED' AND evidence->>'generation'=$2 AND evidence->>'terminal'='test-only-matching-idle-barrier' RETURNING slot`, [slot, generation]);
  } else throw new Error('Invalid fixture action');
  if (result) console.log(JSON.stringify({ changed: result.rowCount === 1 }));
} finally { await db.end(); }
