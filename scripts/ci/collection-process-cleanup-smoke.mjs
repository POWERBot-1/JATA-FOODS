import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';

const url = 'postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
export async function collectionProcessCleanupSmoke() {
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.DATABASE_URL !== url) throw new Error('Disposable CI database required');
  const listener = net.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const app = `jata_cleanup_${randomUUID().replaceAll('-', '')}`;
  const db = new Client({ connectionString: url });
  await db.connect();
  const proc = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', String(port)], {
    env: { ...process.env, NODE_ENV: 'production', DATABASE_URL: `${url}&application_name=${app}` }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  proc.stdout.on('data', data => { output += data; });
  proc.stderr.on('data', data => { output += data; });
  const exited = once(proc, 'exit');
  try {
    const readyBy = Date.now() + 30000;
    while (!output.includes('Ready in') && proc.exitCode === null && Date.now() < readyBy) await delay(100);
    assert(output.includes('Ready in'), `test server failed to start: ${output.slice(-1000)}`);
    await db.query('BEGIN'); await db.query('LOCK TABLE "Product" IN ACCESS EXCLUSIVE MODE');
    const pending = fetch(`http://127.0.0.1:${port}/collections/fresh-produce`).catch(error => error);
    const sessions = async () => {
      await db.query('SELECT pg_stat_clear_snapshot()');
      return (await db.query('SELECT pid, wait_event_type FROM pg_stat_activity WHERE application_name=$1', [app])).rows;
    };
    const start = Date.now(); let active = [];
    while (Date.now() - start < 5000 && !(active = await sessions()).some(row => row.wait_event_type === 'Lock')) await delay(100);
    assert(active.some(row => row.wait_event_type === 'Lock'), 'no PostgreSQL lock waiter from child process');
    proc.kill('SIGTERM');
    let timer;
    const outcome = await Promise.race([exited, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('server did not terminate')), 15000); })]).finally(() => clearTimeout(timer));
    assert(outcome[0] === 0 || outcome[1] === 'SIGTERM', `unexpected exit ${outcome}`);
    await pending;
    const until = Date.now() + 5000;
    while ((active = await sessions()).length && Date.now() < until) await delay(100);
    assert.equal(active.length, 0, 'child PostgreSQL sessions survived process exit');
    await db.query('ROLLBACK');
    const replacement = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', String(port)], {
      env: { ...process.env, NODE_ENV: 'production', DATABASE_URL: `${url}&application_name=${app}_replacement` }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const replacementExited = once(replacement, 'exit');
    let replacementLog = '';
    replacement.stdout.on('data', data => { replacementLog += data; });
    replacement.stderr.on('data', data => { replacementLog += data; });
    try {
      const readyBy = Date.now() + 30000;
      while (!replacementLog.includes('Ready in') && replacement.exitCode === null && Date.now() < readyBy) await delay(100);
      assert(replacementLog.includes('Ready in'), 'replacement server failed to start');
      assert.equal((await fetch(`http://127.0.0.1:${port}/collections/fresh-produce`, { signal: AbortSignal.timeout(10000) })).status, 200);
    } finally {
      if (replacement.exitCode === null && replacement.signalCode === null) { replacement.kill('SIGTERM'); await replacementExited; }
    }
    console.log('PASS: terminated local application process closed its PostgreSQL sessions during a lock wait; replacement recovered after independent session check');
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) { proc.kill('SIGKILL'); await exited.catch(() => {}); }
    await db.query('ROLLBACK').catch(() => {}); await db.end();
  }
}
