import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

const url = 'postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
export async function collectionNetworkHangSmoke() {
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.DATABASE_URL !== url) throw new Error('Disposable CI database required');
  let mode = 'hang', maximum = 0;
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
  const proc = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', String(port)], {
    env: { ...process.env, NODE_ENV: 'production', DATABASE_URL: `postgresql://ci:ci@127.0.0.1:${proxy.address().port}/jata_foods_ci?schema=public` }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = ''; proc.stdout.on('data', data => { log += data; }); proc.stderr.on('data', data => { log += data; });
  const exited = once(proc, 'exit');
  try {
    const readyBy = Date.now() + 30000;
    while (!log.includes('Ready in') && proc.exitCode === null && Date.now() < readyBy) await delay(100);
    assert(log.includes('Ready in'), `test server failed to start: ${log.slice(-1000)}`);
    const base = `http://127.0.0.1:${port}`;
    const start = Date.now();
    const results = await Promise.all(Array.from({ length: 8 }, () => fetch(`${base}/api/collections/eggs?page=1`, { signal: AbortSignal.timeout(12000) })));
    assert(results.every(r => r.status === 500 || r.status === 503));
    assert(Date.now() - start < 10000, 'driver connect timeout did not bound the blackholed handshake in this test');
    const until = Date.now() + 5000;
    while (sockets.size && Date.now() < until) await delay(100);
    assert.equal(sockets.size, 0, 'blackholed connection attempts remained open');
    assert(maximum <= 8, `pool exceeded 8 concurrent sockets: ${maximum}`);
    const repeated = await fetch(`${base}/collections/fresh-produce`, { signal: AbortSignal.timeout(12000) });
    assert.equal(repeated.status, 500); assert.match(await repeated.text(), /We couldn(?:&#x27;|&#39;|')t load this collection/i);
    const untilAgain = Date.now() + 5000; while (sockets.size && Date.now() < untilAgain) await delay(100);
    assert.equal(sockets.size, 0);
    mode = 'forward';
    const recovered = await fetch(`${base}/collections/fresh-produce`, { signal: AbortSignal.timeout(12000) });
    assert.equal(recovered.status, 200); assert.match(await recovered.text(), /Fresh produce/);
    // Allow the query through, but withhold its database response. The 9-second
    // application wait must not free its slot while the driver is still waiting.
    mode = 'stall-query';
    const waiting = Array.from({ length: 8 }, () => fetch(`${base}/api/collections/eggs?page=1`, { signal: AbortSignal.timeout(16000) }));
    const stalled = await Promise.all(waiting);
    for (const response of stalled) { assert.equal(response.status, 503); assert.equal((await response.json()).error, 'timeout'); }
    assert.equal([...connections].filter(c => c.hold).length, 8, 'expected eight withheld query responses');
    const busy = await fetch(`${base}/api/collections/eggs?page=1`); assert.equal(busy.status, 503); assert.equal((await busy.json()).error, 'busy');
    mode = 'forward';
    for (const connection of connections) { connection.hold = false; for (const data of connection.buffered) connection.socket.write(data); connection.buffered = []; }
    const untilRecovered = Date.now() + 6000; let final;
    do { final = await fetch(`${base}/api/collections/eggs?page=1`); if (final.status !== 200) await delay(100); } while (final.status !== 200 && Date.now() < untilRecovered);
    assert.equal(final.status, 200, 'capacity did not recover after withheld responses were delivered');
    assert(maximum <= 8, `pool exceeded 8 concurrent sockets: ${maximum}`);
    console.log(`PASS: DB handshake timeouts closed sockets; withheld query responses retained 8 slots until delivery; local proxy recovery (max ${maximum} sockets)`);
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) { proc.kill('SIGTERM'); await exited; }
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => proxy.close(resolve));
  }
}
