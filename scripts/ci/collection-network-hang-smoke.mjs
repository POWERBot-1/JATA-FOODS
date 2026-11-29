import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';

const url = 'postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
export async function collectionNetworkHangSmoke() {
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.DATABASE_URL !== url) throw new Error('Disposable CI database required');
  let mode = 'hang', maximum = 0;
  const app = `jata_proxy_${randomUUID().replaceAll('-', '')}`;
  const observer = new Client({ connectionString: url });
  await observer.connect();
  const sockets = new Set(), connections = new Set();
  const proxy = net.createServer(socket => {
    sockets.add(socket); maximum = Math.max(maximum, sockets.size);
    socket.on('error', () => {}); socket.on('close', () => sockets.delete(socket));
    if (mode === 'hang') { socket.resume(); return; } // Read the bytes so FIN/close is observable.
    const upstream = net.connect(5432, '127.0.0.1');
    const record = { socket, upstream, hold: false, buffered: [], tail: Buffer.alloc(0) }; connections.add(record);
    upstream.on('error', () => socket.destroy());
    socket.on('close', () => { connections.delete(record); upstream.destroy(); });
    socket.on('data', data => {
      const probe = Buffer.concat([record.tail, data]);
      if (mode === 'stall-query' && probe.includes(Buffer.from('"Product"'))) record.hold = true;
      record.tail = probe.subarray(Math.max(0, probe.length - 32));
      upstream.write(data);
    });
    upstream.on('data', data => { if (record.hold) record.buffered.push(data); else socket.write(data); });
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const temp = net.createServer(); await new Promise(resolve => temp.listen(0, '127.0.0.1', resolve));
  const port = temp.address().port; await new Promise(resolve => temp.close(resolve));
  let proc, exited;
  async function start() {
    proc = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', String(port)], {
      env: { ...process.env, NODE_ENV: 'production', DATABASE_URL: `postgresql://ci:ci@127.0.0.1:${proxy.address().port}/jata_foods_ci?schema=public&application_name=${app}` }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = ''; proc.stdout.on('data', data => { log += data; }); proc.stderr.on('data', data => { log += data; });
    exited = once(proc, 'exit');
    const readyBy = Date.now() + 30000;
    while (!log.includes('Ready in') && proc.exitCode === null && Date.now() < readyBy) await delay(100);
    assert(log.includes('Ready in'), `test server failed to start: ${log.slice(-1000)}`);
  }
  async function stop() {
    if (proc && proc.exitCode === null && proc.signalCode === null) { proc.kill('SIGTERM'); await exited; }
  }
  try {
    await start();
    const base = `http://127.0.0.1:${port}`;
    const startTime = Date.now();
    const startupControllers = Array.from({ length: 8 }, () => new AbortController());
    const startup = startupControllers.map(controller => fetch(`${base}/api/collections/eggs?page=1`, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
    }).catch(error => error));
    // Wait for actual connection attempts before disconnecting HTTP clients.
    const handshakeBy = Date.now() + 1200;
    while (sockets.size < 8 && Date.now() < handshakeBy) await delay(10);
    assert.equal(sockets.size, 8, 'expected eight in-flight connection handshakes');
    startupControllers.slice(0, 4).forEach(controller => { controller.abort(); controller.abort(); });
    assert((await Promise.all(startup.slice(0, 4))).every(error => error.name === 'AbortError'));
    const duringAcquire = await fetch(`${base}/api/collections/eggs?page=1`, { signal: AbortSignal.timeout(5000) });
    assert.equal(duringAcquire.status, 503); assert.equal((await duringAcquire.json()).error, 'busy');
    const results = await Promise.all(startup.slice(4));
    assert(results.every(r => r.status === 500 || r.status === 503));
    assert(Date.now() - startTime < 10000, 'driver connect timeout did not bound the blackholed handshake in this test');
    const until = Date.now() + 5000;
    while (sockets.size && Date.now() < until) await delay(100);
    assert.equal(sockets.size, 0, 'blackholed connection attempts remained open');
    assert(maximum <= 8, `pool exceeded 8 concurrent sockets: ${maximum}`);
    const repeated = await fetch(`${base}/collections/fresh-produce`, { signal: AbortSignal.timeout(12000) });
    assert.equal(repeated.status, 500); assert.match(await repeated.text(), /We couldn(?:&#x27;|&#39;|')t load this collection/i);
    const untilAgain = Date.now() + 5000; while (sockets.size && Date.now() < untilAgain) await delay(100);
    assert.equal(sockets.size, 0);
    const quarantined = await fetch(`${base}/api/collections/eggs?page=1`);
    assert.equal(quarantined.status, 503); assert.equal((await quarantined.json()).error, 'busy');
    // This local proxy confirmed there were no live upstream sockets. Only then
    // recycle the isolated test process; a process restart is not universal proof.
    await stop();
    mode = 'forward';
    await start();
    const recovered = await fetch(`${base}/collections/fresh-produce`, { signal: AbortSignal.timeout(12000) });
    assert.equal(recovered.status, 200); assert.match(await recovered.text(), /Fresh produce/);
    // Allow the query through, but withhold its database response. The 9-second
    // application wait must not free its slot while the driver is still waiting.
    mode = 'stall-query';
    const controllers = Array.from({ length: 8 }, () => new AbortController());
    const waiting = controllers.map(controller => fetch(`${base}/api/collections/eggs?page=1`, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(22000)]) }).catch(error => error));
    const heldBy = Date.now() + 6000;
    while ([...connections].filter(c => c.hold).length < 8 && Date.now() < heldBy) await delay(50);
    assert.equal([...connections].filter(c => c.hold).length, 8, 'expected eight withheld query responses');
    // Disconnect half the HTTP clients only after their reads have entered the proxy.
    controllers.slice(0, 4).forEach(controller => controller.abort());
    const aborted = await Promise.all(waiting.slice(0, 4));
    assert(aborted.every(error => error.name === 'AbortError'));
    const checkBusy = async () => {
      const response = await fetch(`${base}/api/collections/eggs?page=1`, { signal: AbortSignal.timeout(5000) });
      assert.equal(response.status, 503); assert.equal((await response.json()).error, 'busy');
    };
    await checkBusy();
    const stalled = await Promise.all(waiting.slice(4));
    for (const response of stalled) { assert.equal(response.status, 503); assert.equal((await response.json()).error, 'timeout'); }
    // Continue withholding well past the application wait: neither caller timeout
    // nor disconnect is permission to admit more work while promises are pending.
    await delay(6000);
    assert.equal([...connections].filter(c => c.hold).length, 8);
    await checkBusy();
    mode = 'forward';
    for (const connection of connections) { connection.hold = false; for (const data of connection.buffered) connection.socket.write(data); connection.buffered = []; }
    // Late promise settlement does not release capacity without an operation-
    // specific independent proof, even if these responses eventually arrive.
    await delay(1000);
    await checkBusy();
    await stop();
    // Only in this disposable direct-PostgreSQL test, independently verify that
    // all sessions for this isolated process are gone before starting another.
    const noSessions = async () => (await observer.query('SELECT pid FROM pg_stat_activity WHERE application_name=$1', [app])).rows.length === 0;
    const sessionsBy = Date.now() + 5000;
    while (!(await noSessions()) && Date.now() < sessionsBy) await delay(50);
    assert(await noSessions(), 'old test sessions survived process termination');
    await start();
    const concurrent = await Promise.all(Array.from({ length: 8 }, () => fetch(`${base}/api/collections/eggs?page=1`, { signal: AbortSignal.timeout(10000) })));
    assert(concurrent.every(response => response.status === 200), `concurrent recovery statuses: ${concurrent.map(response => response.status)}`);
    assert(maximum <= 8, `pool exceeded 8 concurrent sockets: ${maximum}`);
    console.log(`PASS: local proxy: handshakes and late responses retained capacity; independent old-session check plus isolated restart recovered eight reads (max ${maximum} sockets)`);
  } finally {
    await stop();
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => proxy.close(resolve));
    await observer.end();
  }
}
