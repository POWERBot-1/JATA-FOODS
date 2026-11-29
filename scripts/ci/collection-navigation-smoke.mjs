import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import AxeBuilder from '@axe-core/playwright';

// Only run against a disposable synthetic catalogue. No navigation response is fabricated.
export async function collectionNavigationSmoke(base, screenshots, executablePath) {
  const browser = await chromium.launch({ ...(executablePath ? { executablePath } : { channel: 'chrome' }), headless: true, args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  const held = [];
  let documents = 0;
  page.on('request', request => { if (request.isNavigationRequest() && new URL(request.url()).pathname.startsWith('/collections/')) documents++; });
  const click = slug => page.locator(`a[href="/collections/${slug}"]`).first().click();
  const active = name => page.getByRole('heading', { level: 1, name }).waitFor();
  try {
    await page.goto(base, { waitUntil: 'networkidle' });
    let release;
    const wait = new Promise(resolve => { release = resolve; }); held.push(release);
    await page.route('**/api/collections/fresh-produce?*', async route => { await wait; try { await route.continue(); } catch { /* aborted */ } });
    await click('fresh-produce');
    await page.getByRole('status').waitFor();
    await page.screenshot({ path: `${screenshots}/collection-loading.png` });
    const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    assert.equal(axe.violations.length, 0, `loading axe: ${axe.violations.map(v => v.id)}`);
    await click('eggs'); await active('Eggs.');
    release(); await page.waitForTimeout(250);
    assert.equal(new URL(page.url()).hash, '#collection=eggs', 'stale request replaced newer view');
    assert.equal(documents, 0, 'enhanced collection browsing made an unbounded document request');
    await page.goBack(); await page.getByRole('heading', { level: 1, name: /Good food/ }).waitFor();
    await page.goForward(); await active('Eggs.');
    await page.unrouteAll({ behavior: 'ignoreErrors' });

    await page.goto(base, { waitUntil: 'networkidle' });
    let timeoutRelease;
    const never = new Promise(resolve => { timeoutRelease = resolve; }); held.push(timeoutRelease);
    let requests = 0;
    await page.route('**/api/collections/fresh-produce?*', async route => {
      requests++;
      if (requests === 1) { await never; try { await route.continue(); } catch { /* timed out */ } }
      else await route.continue();
    });
    const start = Date.now(); await click('fresh-produce');
    await page.getByRole('button', { name: 'Cancel loading' }).focus();
    await page.locator('.collection-progress [role=alert]').waitFor({ timeout: 16000 });
    await page.waitForFunction(() => document.activeElement?.textContent === 'Try again');
    assert(Date.now() - start < 16000); assert.match(await page.locator('.collection-progress').innerText(), /taking too long/);
    await page.screenshot({ path: `${screenshots}/collection-timeout.png` });
    await page.keyboard.press('Enter'); await active('Fresh produce.');
    await page.waitForFunction(() => document.activeElement?.id === 'collection-heading');
    assert.equal(requests, 2, 'retry should make exactly one new request'); assert.equal(documents, 0);
    timeoutRelease(); await page.unrouteAll({ behavior: 'ignoreErrors' });

    for (const status of [404, 500, 302]) {
      await page.goto(base, { waitUntil: 'networkidle' });
      await page.route('**/api/collections/fresh-produce?*', route => route.fulfill(status === 302 ? { status, headers: { location: '/collections/eggs' }, body: '' } : { status, body: 'synthetic failure' }));
      await click('fresh-produce'); await page.locator('.collection-progress [role=alert]').waitFor();
      assert.equal(new URL(page.url()).pathname, '/'); assert.equal(new URL(page.url()).hash, '');
      assert.equal(await page.getByRole('heading', { level: 1, name: /Good food/ }).count(), 1);
      await page.unrouteAll({ behavior: 'ignoreErrors' });
      await page.getByRole('button', { name: 'Try again' }).click(); await active('Fresh produce.');
    }
    console.log('PASS: bounded loading/timeout/retry, supersession, back/forward, 404/500/redirect failures; no second document request');
  } finally { for (const release of held) release(); await context.close(); await browser.close(); }
}
