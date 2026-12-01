import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright-core';

// Real HTTP faults. Run only against a disposable local or CI preview.
export async function collectionStreamSmoke(targetBase, executablePath) {
  const target = new URL(targetBase);
  let mode = 'normal', requests = 0, documents = 0, active = 0;
  const held = new Set();
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/api/collections/fresh-produce?')) {
      requests++; active++;
      res.on('close', () => { active--; held.delete(res); });
      if (mode === 'body' || mode === 'headers') {
        if (mode === 'body') { res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.write('{"version":1,'); }
        held.add(res); return;
      }
      if (mode === 'abort') { res.destroy(); return; }
      if (mode === 'delay') {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.write('{"version":1,');
        setTimeout(() => { if (!res.destroyed) res.end('"slug":"fresh-produce","page":1,"result":{"items":[],"hasMore":false}}'); }, 1000);
        return;
      }
    }
    if (req.url.startsWith('/collections/') && req.headers['sec-fetch-mode'] === 'navigate') documents++;
    const upstream = http.request({ hostname: target.hostname, port: target.port, path: req.url, method: req.method, headers: {...req.headers, host: target.host} }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(upstream);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ ...(executablePath ? {executablePath} : {channel:'chrome'}), args:['--no-sandbox'] });
  const page = await browser.newPage();
  const click = () => page.locator('a[href="/collections/fresh-produce"]').click();
  const home = () => page.goto(base, {waitUntil:'networkidle'});
  try {
    for (const failure of ['headers', 'body']) {
      await home(); mode = failure; requests = 0;
      const started = Date.now(); await click();
      await page.locator('.collection-progress [role=alert]').waitFor({timeout:16000});
      assert.match(await page.locator('.collection-progress').innerText(), /taking too long/);
      assert(Date.now() - started < 16000, 'deadline exceeded');
      assert.equal(new URL(page.url()).hash, ''); assert.equal(requests, 1);
      await page.waitForTimeout(100); assert.equal(active, 0, 'aborted browser transport remains open');
      mode = 'normal'; await page.getByRole('button', {name:'Try again'}).click();
      await page.getByRole('heading', {level:1, name:'Fresh produce.'}).waitFor();
      assert.equal(requests, 2); assert.equal(documents, 0);
    }
    await home(); mode = 'delay'; await click();
    await page.getByRole('status').waitFor();
    await page.getByRole('heading', {level:1,name:'Fresh produce.'}).waitFor();
    assert.match(await page.locator('main:visible').innerText(), /No listings found/);
    await home(); mode = 'abort'; await click();
    await page.locator('.collection-progress [role=alert]').waitFor();
    assert.match(await page.locator('.collection-progress').innerText(), /couldn't load/);
    mode = 'normal'; await page.getByRole('button',{name:'Try again'}).click();
    await page.getByRole('heading',{level:1,name:'Fresh produce.'}).waitFor();
    await home(); mode = 'body'; await click(); await page.getByRole('status').waitFor();
    await page.getByRole('button',{name:'Cancel loading'}).click();
    await page.waitForTimeout(100); assert.equal(active,0);
    mode = 'normal'; await click(); await page.getByRole('heading',{level:1,name:'Fresh produce.'}).waitFor();
    assert.equal(documents,0);
    console.log('PASS: real stalled headers/body bounded, retry without reload, delayed stream, network abort, cancellation; no second document request');
  } finally {
    for (const res of held) res.destroy();
    await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  }
}
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  await collectionStreamSmoke(process.env.TEST_BASE || 'http://127.0.0.1:3020', process.env.CHROMIUM_PATH || '/tmp/chromium');
}
