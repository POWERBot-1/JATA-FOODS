import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import AxeBuilder from '@axe-core/playwright';

// Call only against the CI synthetic catalogue or a disposable local preview.
export async function collectionNavigationSmoke(base, screenshots, executablePath) {
  const browser = await chromium.launch({ ...(executablePath ? { executablePath } : { channel: 'chrome' }), headless: true, args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  let release;
  try {
    await page.goto(base, { waitUntil: 'networkidle' });
    await page.locator('#collections').scrollIntoViewIfNeeded();
    let unblock;
    const held = new Promise((resolve) => { unblock = resolve; });
    release = unblock;
    let intercepted = false;
    await page.route('**/collections/fresh-produce', async (route) => {
      intercepted = true; await held;
      try { await route.continue(); } catch { /* superseded request */ }
    });
    await page.getByRole('link', { name: /Fresh produce/ }).click();
    await page.getByRole('status').waitFor();
    assert(intercepted, 'slow request was not intercepted');
    await page.screenshot({ path: `${screenshots}/collection-loading.png` });
    const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    assert.equal(axe.violations.length, 0, `loading axe: ${axe.violations.map(v => v.id)}`);
    await page.locator('a[href="/collections/eggs"]').click();
    await page.waitForURL('**/collections/eggs');
    unblock(); await page.waitForTimeout(200);
    assert.equal(new URL(page.url()).pathname, '/collections/eggs', 'stale request navigated after newer selection');
    await page.unrouteAll({ behavior: 'ignoreErrors' });

    // A same-document navigation must cancel a pending probe too.
    await page.goto(base, { waitUntil: 'networkidle' });
    let unblockOutside;
    const outsideHeld = new Promise(resolve => { unblockOutside = resolve; });
    release = unblockOutside;
    await page.route('**/collections/fresh-produce', async route => {
      await outsideHeld; try { await route.continue(); } catch { /* aborted */ }
    });
    await page.getByRole('link', { name: /Fresh produce/ }).click();
    await page.getByRole('status').waitFor();
    await page.locator('a[href="#catalogue"]:visible').first().click();
    unblockOutside();
    await page.waitForTimeout(300);
    assert.equal(new URL(page.url()).pathname, '/', 'stale request navigated after leaving collections');
    assert.equal(await page.locator('.collection-progress').innerText(), '', 'navigation did not clear pending state');
    await page.unrouteAll({ behavior: 'ignoreErrors' });

    await page.goto(base, { waitUntil: 'networkidle' });
    let count = 0;
    let unblockTimeout;
    const never = new Promise((resolve) => { unblockTimeout = resolve; });
    release = unblockTimeout;
    await page.route('**/collections/fresh-produce', async (route) => {
      count++;
      if (count === 1) { await never; try { await route.continue(); } catch { /* timeout abort */ } }
      else await route.continue();
    });
    await page.getByRole('link', { name: /Fresh produce/ }).click();
    await page.locator('.collection-progress [role=alert]').waitFor({ timeout: 16000 });
    assert((await page.locator('.collection-progress').innerText()).includes('taking too long'));
    await page.screenshot({ path: `${screenshots}/collection-timeout.png` });
    await page.getByRole('link', { name: 'try again' }).click();
    await page.waitForURL('**/collections/fresh-produce');
    assert(count >= 3, 'retry did not issue a probe and final document request');
    unblockTimeout();
    await page.unrouteAll({ behavior: 'ignoreErrors' });

    await page.goto(base, { waitUntil: 'networkidle' });
    await page.route('**/collections/fresh-produce', (route) => route.fulfill({ status: 500, body: 'synthetic failure' }));
    await page.getByRole('link', { name: /Fresh produce/ }).click();
    await page.locator('.collection-progress [role=alert]').waitFor();
    assert((await page.locator('.collection-progress').innerText()).includes("couldn't load"));
    assert.equal(new URL(page.url()).pathname, '/', 'failed probe must not navigate as success');
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await page.getByRole('link', { name: 'try again' }).click();
    await page.waitForURL('**/collections/fresh-produce');
    console.log('PASS: collection loading, reduced-motion, slow/timeout, supersession, error and retry');
  } finally { if (release) release(); await context.close(); await browser.close(); }
}
