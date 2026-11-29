import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright-core';

// Run only against a disposable local preview. Faults are injected by this local proxy.
const target = new URL(process.env.TEST_BASE || 'http://127.0.0.1:3010');
const executablePath = process.env.CHROMIUM_PATH || '/tmp/chromium';
let mode = 'normal', seen = 0, held = [];
const server = http.createServer((req, res) => {
  if (req.url === '/collections/fresh-produce') {
    seen++;
    const document = req.headers['sec-fetch-mode'] === 'navigate';
    if ((mode === 'probe-stream' && !document) || (mode === 'document-stall' && document)) {
      if (!document) { res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' }); res.write('<html>partial'); }
      held.push(res); return;
    }
    if (mode === 'document-500' && document) { res.writeHead(500, {'content-type': 'text/plain'}); res.end('synthetic document error'); return; }
  }
  const upstream = http.request({ hostname: target.hostname, port: target.port, path: req.url, method: req.method, headers: {...req.headers, host: target.host} }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
  upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
  req.pipe(upstream);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({executablePath, args:['--no-sandbox']});
const page = await browser.newPage();
try {
  await page.goto(base, {waitUntil:'networkidle'}); mode = 'probe-stream'; seen = 0;
  const started = Date.now();
  await page.locator('a[href="/collections/fresh-produce"]').click();
  await page.locator('.collection-progress [role=alert]').waitFor({timeout: 16000});
  assert.match(await page.locator('.collection-progress').innerText(), /taking too long/);
  assert(Date.now()-started < 16000); assert.equal(seen, 1); assert.equal(new URL(page.url()).pathname, '/');
  mode = 'normal'; await page.getByRole('link', {name:'try again'}).click();
  await page.waitForURL('**/collections/fresh-produce');
  console.log('PASS: stalled probe body bounded; retry succeeds');
  await page.goto(base, {waitUntil:'networkidle'}); mode='document-500'; seen=0;
  const result = page.waitForResponse(r => r.url().endsWith('/collections/fresh-produce') && r.request().isNavigationRequest());
  await page.locator('a[href="/collections/fresh-produce"]').click();
  assert.equal((await result).status(),500); await page.waitForURL('**/collections/fresh-produce'); await page.waitForLoadState('load'); console.log('PASS: changed final response retains HTTP 500');
  await page.goto(base, {waitUntil:'networkidle'}); mode='document-stall'; seen=0;
  await page.locator('a[href="/collections/fresh-produce"]').evaluate(a => a.click());
  await new Promise(resolve => setTimeout(resolve, 13000));
  assert(seen >= 2);
  assert(held.some(res => !res.destroyed && !res.writableEnded), 'native request unexpectedly finished');
  console.log('KNOWN BLOCKER: stalled native document remains pending after 13 seconds');
  // Test harness interruption, not application behavior.
  for (const res of held) res.destroy();
} finally {
  for (const res of held) res.destroy();
  await browser.close(); server.closeAllConnections(); await new Promise(resolve=>server.close(resolve));
}
