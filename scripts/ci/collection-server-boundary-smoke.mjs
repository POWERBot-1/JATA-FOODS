import assert from 'node:assert/strict';
import { Client } from 'pg';
import { chromium } from 'playwright-core';
import AxeBuilder from '@axe-core/playwright';

// This takes an exclusive lock: run only against the exact disposable CI database.
const url = 'postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function assertSafeError(html) {
  assert.match(html, /<!DOCTYPE html>/i);
  assert.match(html, /<html[^>]+lang="en"/i);
  assert.match(html, /<body\b/i); assert.match(html, /<\/body>\s*<\/html>\s*$/i);
  assert.match(html, /name="robots"\s+content="noindex"/i);
  assert.match(html, /<main\b/i);
  assert.match(html, /<h1[^>]*>We couldn(?:&#x27;|&#39;|')t load this collection/i);
  assert.match(html, /Try this collection again/i);
  assert.doesNotMatch(html, /PrismaClient|P1001|P2028|postgres(?:ql)?:\/\/|node_modules|stack trace|statement_timeout|127\.0\.0\.1:5432/i);
}
export async function collectionServerBoundarySmoke(base, executablePath, restart) {
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.DATABASE_URL !== url || new URL(base).hostname !== '127.0.0.1') throw new Error('Disposable CI database and loopback server required');
  const lock = new Client({ connectionString: url });
  const browser = await chromium.launch({ ...(executablePath ? { executablePath } : { channel: 'chrome' }), args: ['--no-sandbox'] });
  const context = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 430, height: 932 } });
  const page = await context.newPage();
  await lock.connect();
  const blocked = async () => {
    // pg_stat snapshots are cached within the transaction holding the lock.
    await lock.query('SELECT pg_stat_clear_snapshot()');
    return (await lock.query(`SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND usename=current_user AND wait_event_type='Lock' AND query ILIKE '%"Product"%'`)).rows.map(r => r.pid);
  };
  try {
    await lock.query('BEGIN');
    await lock.query('LOCK TABLE "Product" IN ACCESS EXCLUSIVE MODE');
    const slow = page.goto(`${base}/collections/fresh-produce`, { timeout: 20000 });
    await delay(1000);
    await lock.query('ROLLBACK');
    assert.equal((await slow).status(), 200, 'a slow but successful read should render normally');
    await page.getByRole('heading', { name: 'Fresh produce.', level: 1 }).waitFor();
    // An HTTP disconnect is not cancellation: release the lock and observe a
    // successful underlying query followed by restored admission capacity.
    await lock.query('BEGIN');
    await lock.query('LOCK TABLE "Product" IN ACCESS EXCLUSIVE MODE');
    const disconnect = new AbortController();
    const abandoned = fetch(`${base}/api/collections/eggs?page=1`, { signal: disconnect.signal }).catch(error => error);
    const waitBy = Date.now() + 5000; let disconnectedPids = [];
    while (Date.now() < waitBy && !(disconnectedPids = await blocked()).length) await delay(50);
    assert.equal(disconnectedPids.length, 1, 'disconnected request did not enter PostgreSQL');
    disconnect.abort(); disconnect.abort(); assert.equal((await abandoned).name, 'AbortError');
    assert.equal((await blocked()).length, 1, 'disconnect must not cancel the SQL');
    await lock.query('ROLLBACK');
    const stillActive = async () => {
      await lock.query('SELECT pg_stat_clear_snapshot()');
      return (await lock.query("SELECT pid FROM pg_stat_activity WHERE pid=ANY($1::int[]) AND state='active'", [disconnectedPids])).rows.length;
    };
    const completedBy = Date.now() + 5000;
    while (await stillActive() && Date.now() < completedBy) await delay(50);
    assert.equal(await stillActive(), 0, 'disconnected query remained active');
    assert.equal((await fetch(`${base}/api/collections/eggs?page=1`)).status, 200);
    await lock.query('BEGIN');
    await lock.query('LOCK TABLE "Product" IN ACCESS EXCLUSIVE MODE');
    const start = Date.now();
    const document = page.goto(`${base}/collections/fresh-produce?page=2`, { timeout: 22000 });
    document.catch(() => {}); // Cleanup may close the page after an earlier assertion fails.
    const requests = Array.from({ length: 6 }, (_, i) => fetch(`${base}${i % 2 ? '/collections/eggs' : '/api/collections/eggs?page=1'}`));
    const abort = new AbortController();
    const canceled = fetch(`${base}/api/collections/eggs?page=1`, { signal: abort.signal }).catch(error => error);
    let pids = [];
    while (Date.now() - start < 5000 && (pids = await blocked()).length < 8) await delay(100);
    assert.equal(pids.length, 8, `expected 8 actual PostgreSQL lock waiters, got ${pids.length}`);
    abort.abort(); assert.equal((await canceled).name, 'AbortError');
    assert.equal((await blocked()).length, 8, 'browser abort must not be mistaken for database cancellation');
    const busy = await fetch(`${base}/api/collections/eggs?page=1`);
    assert.equal(busy.status, 503); assert.equal((await busy.json()).error, 'busy');
    for (let i = 0; i < 2; i++) {
      const raw = await fetch(`${base}/collections/fresh-produce?page=2`);
      assert.equal(raw.status, 500); assert.equal(raw.redirected, false); assert.equal(raw.headers.get('location'), null);
      assert.match(raw.headers.get('content-type'), /text\/html/);
      assert.match(raw.headers.get('cache-control'), /no-store/);
      const html = await raw.text(); assertSafeError(html);
      assert.match(html, /href="\/collections\/fresh-produce\?page=2"/);
      assert.match(html, /href="\/#collections"/);
    }
    const head = await fetch(`${base}/collections/fresh-produce?page=2`, { method: 'HEAD' });
    assert.equal(head.status, 500); assert.equal(await head.text(), '');
    // Exercise the server-rendered document without JavaScript at each requested width.
    for (const width of [390, 430, 768, 1440]) {
      const visual = await browser.newContext({ javaScriptEnabled: false, viewport: { width, height: 900 }, reducedMotion: 'reduce' });
      try {
        const p = await visual.newPage();
        const result = await p.goto(`${base}/collections/fresh-produce`);
        assert.equal(result.status(), 500);
        assert.equal(await p.locator('main').count(), 1);
        assert.equal(await p.getByRole('heading', { level: 1, name: /couldn't load this collection/i }).count(), 1);
        assert.equal(await p.getByRole('link', { name: 'Return to all collections' }).getAttribute('href'), '/#collections');
        assert.equal(await p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), true);
        await p.keyboard.press('Tab');
        assert.equal(await p.locator(':focus').getAttribute('href'), '/collections/fresh-produce');
        assert(await p.locator(':focus').evaluate(el => el.matches(':focus-visible') && getComputedStyle(el).outlineStyle !== 'none'));
        if (process.env.RUNNER_TEMP) await p.screenshot({ path: `${process.env.RUNNER_TEMP}/marketplace-screenshots/no-js-collection-error-${width}.png` });
      } finally { await visual.close(); }
    }
    // Axe requires JavaScript to run; block the application's scripts and inject axe only.
    const axeContext = await browser.newContext({ viewport: { width: 430, height: 932 } });
    const axePage = await axeContext.newPage();
    await axePage.route('**/*.js*', route => route.abort());
    assert.equal((await axePage.goto(`${base}/collections/fresh-produce`)).status(), 500);
    const axe = await new AxeBuilder({ page: axePage }).withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa']).analyze();
    assert.equal(axe.violations.length, 0, `SSR error axe: ${axe.violations.map(v => v.id)}`);
    await axeContext.close();
    const response = await document;
    const others = await Promise.all(requests);
    assert.equal(response.status(), 500);
    assert(others.every(r => r.status === 500 || r.status === 503));
    const elapsed = Date.now() - start;
    assert(elapsed >= 5500 && elapsed < 18000, `unexpected PostgreSQL statement timeout duration: ${elapsed}`);
    assert.equal((await blocked()).length, 0, 'PostgreSQL lock waiters survived their statement timeouts');
    await lock.query('SELECT pg_stat_clear_snapshot()');
    const after = await lock.query("SELECT pid, state, wait_event_type FROM pg_stat_activity WHERE pid=ANY($1::int[])", [pids]);
    console.log('Post-timeout database sessions:', JSON.stringify(after.rows));
    assert(after.rows.every(row => row.state !== 'active'), 'a previously blocked backend is still active');
    assert.equal(await page.locator('main').count(), 1);
    assert.equal(await page.getByRole('heading', { level: 1, name: /couldn't load this collection/i }).count(), 1);
    assert.equal(await page.getByRole('link', { name: 'Try this collection again' }).getAttribute('href'), '/collections/fresh-produce?page=2');
    assert.equal(await page.getByRole('link', { name: 'Return to all collections' }).getAttribute('href'), '/#collections');
    await page.keyboard.press('Tab');
    assert.equal(await page.locator(':focus').getAttribute('href'), '/collections/fresh-produce?page=2');
    assert(await page.locator(':focus').evaluate(el => el.matches(':focus-visible') && getComputedStyle(el).outlineStyle !== 'none'));
    if (process.env.RUNNER_TEMP) await page.screenshot({ path: `${process.env.RUNNER_TEMP}/marketplace-screenshots/no-js-collection-error.png` });
    await lock.query('ROLLBACK');
    const held = await fetch(`${base}/api/collections/eggs?page=1`);
    assert.equal(held.status, 503); assert.equal((await held.json()).error, 'busy', 'rejected database operations must remain quarantined');
    // Only this local test has independently observed the original lock waiters
    // terminate. Recycling the process elsewhere is not proof of DB termination.
    await restart();
    const next = page.waitForNavigation({ timeout: 20000 });
    await page.keyboard.press('Enter');
    assert.equal((await next).status(), 200, 'retry must request a fresh document after local restart');
    await page.getByRole('heading', { name: 'Fresh produce.', level: 1 }).waitFor();
    assert.equal(new URL(page.url()).search, '?page=2');
    const api = await fetch(`${base}/api/collections/eggs?page=1`); assert.equal(api.status, 200);
    console.log(`PASS: PostgreSQL canceled 8 lock-waiting statements; disconnect did not cancel SQL; ambiguous failures retained capacity; no-JS HTTP 500, axe, keyboard retry after local restart verified (${elapsed}ms)`);
  } finally {
    await lock.query('ROLLBACK').catch(() => {});
    await lock.end(); await context.close(); await browser.close();
  }
}
