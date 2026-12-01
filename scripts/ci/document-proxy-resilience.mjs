import assert from 'node:assert/strict';
import http from 'node:http';

// Synthetic loopback proxy only. This is not evidence about a real hosting provider.
export async function documentProxyResilienceSmoke() {
  let closed = 0;
  const upstream = http.createServer((req, res) => {
    res.on('close', () => { if (!res.writableEnded) closed++; });
    if (req.url === '/headers') return;
    if (req.url === '/body') { res.writeHead(200, { 'content-type': 'text/html' }); res.write('<!doctype html><html><body>partial'); return; }
    if (req.url === '/slow') { setTimeout(() => res.end('<!doctype html><html><body>slow success</body></html>'), 150); return; }
    res.end('<!doctype html><html><body>recovered</body></html>');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const proxy = http.createServer((req, res) => {
    const request = http.request({ host: '127.0.0.1', port: upstream.address().port, path: req.url }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    const deadline = setTimeout(() => {
      if (!res.headersSent) { res.writeHead(504, { 'content-type': 'text/html; charset=utf-8' }); res.end('<!doctype html><html lang="en"><body><main><h1>Temporary connection problem</h1><a href="/healthy">Try again</a></main></body></html>'); }
      else res.destroy(); // A proxy cannot replace a status after headers have been sent.
      request.destroy();
    }, 500);
    const clear = () => clearTimeout(deadline);
    res.on('finish', clear); res.on('close', () => { clear(); request.destroy(); });
    request.on('error', () => { if (!res.headersSent) { res.writeHead(502); res.end(); } });
    request.end();
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${proxy.address().port}`;
  try {
    const timeout = await fetch(`${base}/headers`); assert.equal(timeout.status, 504); assert.match(await timeout.text(), /Temporary connection problem/);
    const body = await fetch(`${base}/body`); assert.equal(body.status, 200); await assert.rejects(body.text());
    const slow = await fetch(`${base}/slow`); assert.equal(slow.status, 200); assert.match(await slow.text(), /slow success/);
    const abort = new AbortController(); const stream = await fetch(`${base}/body`, { signal: abort.signal });
    assert.equal(stream.status, 200); abort.abort(); await assert.rejects(stream.text());
    const healthy = await fetch(`${base}/healthy`); assert.equal(healthy.status, 200); assert.match(await healthy.text(), /recovered/);
    assert(closed >= 2, 'synthetic proxy did not close stalled upstream sockets');
    console.log('PASS: synthetic proxy 504 before headers, interrupted committed body, slow response, disconnect and recovery (not a hosting guarantee)');
  } finally { proxy.closeAllConnections(); upstream.closeAllConnections(); await Promise.all([new Promise(r => proxy.close(r)), new Promise(r => upstream.close(r))]); }
}
