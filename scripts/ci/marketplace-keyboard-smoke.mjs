import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

// Synthetic catalogue only. These keyboard checks do not replace screen-reader testing.
export async function marketplaceKeyboardSmoke(base, executablePath) {
  const browser = await chromium.launch({ ...(executablePath ? { executablePath } : { channel: 'chrome' }), args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  let release;
  try {
    await page.goto(base, { waitUntil: 'networkidle' });
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Skip to main content');
    await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'hero-heading');
    await page.goto(base, { waitUntil: 'networkidle' });
    const menu = page.locator('summary'); await menu.focus(); await page.keyboard.press('Enter');
    assert.equal(await page.locator('details.mobile-menu').getAttribute('open'), '');
    await page.keyboard.press('Tab'); assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Explore');
    await page.keyboard.press('Shift+Tab'); await page.keyboard.press('Enter');
    assert.equal(await page.locator('details.mobile-menu').getAttribute('open'), null);

    const link = page.getByRole('link', { name: 'Explore Fresh produce' });
    const held = new Promise(resolve => { release = resolve; });
    await page.route('**/api/collections/fresh-produce?*', async route => { await held; try { await route.continue(); } catch {} });
    await link.focus(); await page.keyboard.press('Enter');
    const cancel = page.getByRole('button', { name: 'Cancel loading' }); await cancel.focus(); await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Explore Fresh produce');
    assert.equal(await cancel.count(), 0);
    release(); await page.unrouteAll({ behavior: 'ignoreErrors' });

    await page.route('**/api/collections/fresh-produce?*', route => route.fulfill({ status: 500, body: 'failure' }));
    await link.focus(); await page.keyboard.press('Enter');
    await page.locator('.collection-progress [role=alert]').waitFor();
    const dismiss = page.getByRole('button', { name: 'Dismiss' }); await dismiss.focus(); await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Explore Fresh produce');
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await page.keyboard.press('Enter');
    await page.getByRole('heading', { level: 1, name: 'Fresh produce.' }).waitFor();
    await page.waitForFunction(() => document.activeElement?.id === 'collection-heading');
    const skip = page.getByRole('link', { name: 'Skip to main content' });
    await skip.focus(); await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'collection-heading');
    assert.equal(new URL(page.url()).hash, '#collection=fresh-produce');
    await page.goBack();
    await page.getByRole('heading', { level: 1, name: /Good food/ }).waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Explore Fresh produce');
    console.log('PASS: keyboard skip links, mobile menu, cancel/dismiss focus restoration, enhanced skip and Back');
  } finally { release?.(); await context.close(); await browser.close(); }
}
