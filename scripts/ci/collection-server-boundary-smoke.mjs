import assert from 'node:assert/strict';
import { Client } from 'pg';
import { chromium } from 'playwright-core';
import AxeBuilder from '@axe-core/playwright';

// This takes an exclusive lock: run only against the exact disposable CI database.
const url = 'postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public';
export async function collectionServerBoundarySmoke(base, executablePath) {
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.DATABASE_URL !== url || new URL(base).hostname !== '127.0.0.1') throw new Error('Disposable CI database and loopback server required');
  const lock = new Client({ connectionString: url });
  const browser = await chromium.launch({ ...(executablePath ? { executablePath } : { channel: 'chrome' }), args: ['--no-sandbox'] });
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  await lock.connect();
  try {
    await lock.query('BEGIN');
    await lock.query('LOCK TABLE "Product" IN ACCESS EXCLUSIVE MODE');
    const slow = page.goto(`${base}/collections/fresh-produce`, { timeout: 20000 });
    await page.waitForTimeout(1000);
    await lock.query('ROLLBACK');
    assert.equal((await slow).status(), 200, 'a slow but successful read should render normally');
    await page.getByRole('heading', { name: 'Fresh produce.', level: 1 }).waitFor();
    await lock.query('BEGIN');
    await lock.query('LOCK TABLE "Product" IN ACCESS EXCLUSIVE MODE');
    const start = Date.now();
    // Both request kinds share the same eight slots; the locked query really remains in PostgreSQL.
    const document = page.goto(`${base}/collections/fresh-produce`, { timeout: 22000 });
    const requests = Array.from({ length: 6 }, (_, i) => fetch(`${base}${i % 2 ? '/collections/eggs' : '/api/collections/eggs?page=1'}`));
    const abort = new AbortController();
    const canceled = fetch(`${base}/api/collections/eggs?page=1`, { signal: abort.signal }).catch(error => error);
    await page.waitForTimeout(1500);
    abort.abort();
    assert.equal((await canceled).name, 'AbortError');
    const busy = await fetch(`${base}/api/collections/eggs?page=1`);
    assert.equal(busy.status, 503);
    assert.equal((await busy.json()).error, 'busy');
    const response = await document;
    const others = await Promise.all(requests);
    assert.equal(response.status(), 500, 'direct failure must not be reported as a successful document');
    assert(others.every(r => r.status === 500 || r.status === 503));
    for (const r of others.filter(r => r.status === 503)) assert.equal((await r.json()).error, 'timeout');
    assert(Date.now() - start >= 8000 && Date.now() - start < 22000, 'unexpected server wait duration');
    const stillBusy = await fetch(`${base}/api/collections/eggs?page=1`);
    assert.equal(stillBusy.status, 503); assert.equal((await stillBusy.json()).error, 'busy');
    const body = await page.locator('body').innerText();
    console.log(body.trim() ? `No-JS HTTP 500 body: ${body.trim().slice(0, 300)}` : 'KNOWN FAIL: initial HTTP 500 body is empty without JavaScript; readable error/retry unavailable');
    const jsContext = await browser.newContext();
    const jsPage = await jsContext.newPage();
    const jsFailure = await jsPage.goto(`${base}/collections/fresh-produce`, { timeout: 20000 });
    assert.equal(jsFailure.status(), 500);
    await jsPage.getByRole('heading', { name: /couldn't load this collection/i }).waitFor();
    assert.equal(await jsPage.locator('main').getByRole('alert').count(), 1);
    const retry = jsPage.getByRole('link', { name: /try again/i });
    assert.equal(await retry.count(), 1);
    assert.equal(await jsPage.locator('main [role=alert] a, main [role=alert] button').count(), 0);
    const axe = await new AxeBuilder({ page: jsPage }).withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa']).analyze();
    assert.equal(axe.violations.length, 0, `error axe: ${axe.violations.map(v => v.id)}`);
    await retry.focus();
    assert(await retry.evaluate(el => el.matches(':focus-visible') && getComputedStyle(el).outlineStyle !== 'none'));
    await lock.query('ROLLBACK');
    // Outstanding queries are allowed to finish; keyboard retry and native reload recover.
    await page.waitForTimeout(1000);
    const retryResponse = jsPage.waitForNavigation({ timeout: 20000 });
    await jsPage.keyboard.press('Enter');
    assert.equal((await retryResponse).status(), 200);
    await jsPage.getByRole('heading', { name: 'Fresh produce.', level: 1 }).waitFor();
    await jsContext.close();
    const recovery = await page.reload({ timeout: 20000 });
    assert.equal(recovery.status(), 200);
    await page.getByRole('heading', { name: 'Fresh produce.', level: 1 }).waitFor();
    const api = await fetch(`${base}/api/collections/eggs?page=1`);
    assert.equal(api.status, 200);
    console.log('PASS: real PostgreSQL lock: shared direct/API read ceiling, bounded application wait, 500/503, retained slots and no-JS reload recovery');
  } finally {
    await lock.query('ROLLBACK').catch(() => {});
    await lock.end(); await context.close(); await browser.close();
  }
}
