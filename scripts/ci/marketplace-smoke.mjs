// Only synthetic data on the fixed disposable CI PostgreSQL target.
import { Client } from 'pg';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import AxeBuilder from '@axe-core/playwright';
import { collectionNavigationSmoke } from './collection-navigation-smoke.mjs';
import { collectionStreamSmoke } from './collection-stream-smoke.mjs';
import { marketplaceKeyboardSmoke } from './marketplace-keyboard-smoke.mjs';
import { collectionServerBoundarySmoke } from './collection-server-boundary-smoke.mjs';
import { collectionProcessCleanupSmoke } from './collection-process-cleanup-smoke.mjs';
import { collectionNetworkHangSmoke } from './collection-network-hang-smoke.mjs';
import { collectionClientBundleCheck } from './collection-client-bundle-check.mjs';
import { documentProxyResilienceSmoke } from './document-proxy-resilience.mjs';
import { whatsappOperationsSmoke } from './whatsapp-operations-smoke.mjs';

const url = 'postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public';
if (process.env.GITHUB_ACTIONS !== 'true' || process.env.DATABASE_URL !== url) throw new Error('CI database required');
const db = new Client({ connectionString: url });
const id = randomUUID().replaceAll('-', '');
const productId = `smoke_product_${id}`, draftId = `smoke_draft_${id}`, categoryId = `smoke_category_${id}`, locationId = `smoke_location_${id}`;
const expiredId = `smoke_expired_${id}`, inactiveId = `smoke_inactive_${id}`, inactiveLocationId = `smoke_inactive_location_${id}`;
const unclassifiedId = `smoke_unclassified_${id}`, supplierOwnedId = `smoke_supplier_owned_${id}`, supplierId = `smoke_supplier_${id}`;
const productIds = [productId, draftId, expiredId, inactiveId, unclassifiedId, supplierOwnedId];
let server;
function assert(condition, message) { if (!condition) throw new Error(message); }
async function runServer(database) {
  const env = { ...process.env, NODE_ENV: 'production' };
  if (!database) delete env.DATABASE_URL;
  if (database === 'failure') env.DATABASE_URL = 'postgresql://ci:ci@127.0.0.1:5499/jata_foods_ci?schema=public&connect_timeout=1';
  server = spawn('./node_modules/.bin/next', ['start', '-H', '127.0.0.1', '-p', '3190'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  const timeout = setTimeout(() => server.kill(), 30000);
  try {
    await new Promise((resolve, reject) => {
      server.stdout.on('data', (data) => { logs += data; if (logs.includes('Ready in')) resolve(); });
      server.stderr.on('data', (data) => { logs += data; });
      server.once('exit', (code) => reject(new Error(`Server exited ${code}: ${logs}`)));
    });
    return logs;
  } finally { clearTimeout(timeout); }
}
async function stop() { if (server && server.exitCode === null) { server.kill(); await once(server, 'exit'); } server = undefined; }
async function page(path) { const result = await fetch(`http://127.0.0.1:3190${path}`); assert(result.ok, `${path} HTTP ${result.status}`); return result.text(); }

async function browserAcceptance(productId) {
  const directory = `${process.env.RUNNER_TEMP}/marketplace-screenshots`;
  await mkdir(directory, { recursive: true });
  const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : { channel: 'chrome' }), headless: true, args: ['--no-sandbox'] });
  const errors = [];
  try {
    for (const [name, viewport] of [['desktop', { width: 1440, height: 900 }], ['tablet', { width: 768, height: 1024 }], ['mobile', { width: 390, height: 844 }], ['mobile-wide', { width: 430, height: 932 }]]) {
      const context = await browser.newContext({ viewport, deviceScaleFactor: 1, reducedMotion: 'reduce' });
      await context.route('**/*', (route) => {
        const address = new URL(route.request().url());
        return address.hostname === '127.0.0.1' ? route.continue() : route.abort();
      });
      const p = await context.newPage();
      async function capture(label) {
        // Next may stream metadata after the destination heading during client navigation.
        // Wait for navigation activity and its actual title before document-level checks.
        await p.waitForLoadState('networkidle');
        await p.waitForFunction(() => document.title.trim().length > 0);
        await p.evaluate(async () => {
          const images = Array.from(document.images);
          images.forEach((img) => { img.loading = 'eager'; });
          await Promise.all(images.map((img) => img.decode().catch(() => {})));
        });
        await p.screenshot({ path: `${directory}/${name}-${label}.png`, fullPage: true });
        const dimensions = await p.evaluate(() => ({ width: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth,
          broken: Array.from(document.images).filter((img) => !img.complete || img.naturalWidth === 0).map((img) => img.currentSrc) }));
        if (dimensions.scroll > dimensions.width + 1) errors.push(`${name}-${label}: horizontal overflow ${dimensions.scroll}/${dimensions.width}`);
        if (dimensions.broken.length) errors.push(`${name}-${label}: broken images ${dimensions.broken.join(', ')}`);
        const semantics = await p.evaluate(() => {
          const mains = [...document.querySelectorAll('main')].filter(e => e.getClientRects().length);
          const root = mains[0];
          const levels = root ? [...root.querySelectorAll('h1,h2,h3,h4,h5,h6')].map(e => Number(e.tagName.slice(1))) : [];
          return { mains: mains.length, h1: root?.querySelectorAll('h1').length ?? 0,
            badHeadingOrder: levels.some((n, i) => i === 0 ? n !== 1 : n > levels[i - 1] + 1),
            missingAlt: [...document.querySelectorAll('img')].filter(i => !i.hasAttribute('alt')).length,
            wrongDecorative: [...document.querySelectorAll('.collection-image img, .product-image img')].filter(i => i.getAttribute('alt') !== '').length,
            reduced: matchMedia('(prefers-reduced-motion: reduce)').matches };
        });
        if (semantics.mains !== 1 || semantics.h1 !== 1 || semantics.badHeadingOrder || semantics.missingAlt || semantics.wrongDecorative || !semantics.reduced) errors.push(`${name}-${label}: semantic or image alternative check ${JSON.stringify(semantics)}`);
        const ratios = await p.locator('.product-image').evaluateAll((els) => els.map((el) => { const r = el.getBoundingClientRect(); return r.width / r.height; }));
        if (ratios.some((ratio) => Math.abs(ratio - 4 / 3) > 0.03)) errors.push(`${name}-${label}: inconsistent product image ratio`);
        const accessibility = await new AxeBuilder({ page: p }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
        for (const violation of accessibility.violations) errors.push(`${name}-${label}: ${violation.id} ${violation.nodes.map((n) => n.target.join(' ')).join(' | ')}`);
      }
      await p.goto('http://127.0.0.1:3190/', { waitUntil: 'networkidle' });
      await capture('home');
      if (await p.locator('.collection-image img').first().evaluate(el => getComputedStyle(el).transitionDuration) !== '0s') errors.push(`${name}: reduced motion not applied`);
      if (!(await p.locator('.hero-photo img').getAttribute('alt')) || !(await p.locator('.journey-image img').getAttribute('alt'))) errors.push(`${name}: meaningful editorial image description missing`);
      await p.keyboard.press('Tab');
      const focus = await p.evaluate(() => { const el = document.activeElement; return !!el && el.matches(':focus-visible') && getComputedStyle(el).outlineStyle !== 'none'; });
      if (!focus) errors.push(`${name}: keyboard focus not visible`);
      if (name === 'mobile') {
        await p.getByText('Menu', { exact: true }).click();
        if (!(await p.getByRole('navigation', { name: 'Mobile navigation' }).getByText('For suppliers').isVisible())) errors.push(`${name}: mobile navigation missing`);
        await p.getByText('Menu', { exact: true }).click();
      }
      await p.getByRole('link', { name: /Fresh produce/ }).click();
      await p.waitForURL('**/#collection=fresh-produce');
      if (!(await p.getByRole('heading', { name: /Fresh produce/ }).isVisible())) errors.push(`${name}: collection heading missing`);
      await capture('collection');
      await p.goto('http://127.0.0.1:3190/collections/fresh-produce', { waitUntil: 'networkidle' });
      await p.locator(`a[href="/products/${productId}"]`).click();
      await p.waitForURL(`**/products/${productId}`);
      if (!(await p.getByRole('heading', { name: /Synthetic tomato smoke test/ }).isVisible())) errors.push(`${name}: direct collection to product navigation failed`);
      await p.goto('http://127.0.0.1:3190/collections/fresh-produce?page=10000', { waitUntil: 'networkidle' });
      if (!(await p.getByRole('status').filter({ hasText: 'No listings on this page.' }).count())) errors.push(`${name}: empty collection status missing`);
      await capture('empty-collection');
      await p.goto('http://127.0.0.1:3190/?q=synthetic#catalogue', { waitUntil: 'networkidle' });
      if (!(await p.getByText('Synthetic tomato smoke test').first().isVisible())) errors.push(`${name}: synthetic product not visible`);
      await capture('search-product-card');
      await p.locator(`a[href="/products/${productId}"]`).click();
      await p.waitForURL(`**/products/${productId}`);
      if (!(await p.getByRole('heading', { name: /Synthetic tomato smoke test/ }).isVisible())) errors.push(`${name}: product detail missing`);
      if (!(await p.getByRole('button', { name: 'Ordering not yet enabled' }).isDisabled())) errors.push(`${name}: ordering unexpectedly enabled`);
      await capture('product-detail');
      await p.goto('http://127.0.0.1:3190/products/not-a-listed-product', { waitUntil: 'networkidle' });
      await capture('not-found');
      await context.close();
    }
  } finally { await browser.close(); }
  if (errors.length) throw new Error(`Browser acceptance failures:\n${errors.join('\n')}`);
  console.log('PASS: desktop/tablet/mobile real Chrome, screenshots, image loads, image ratios, focus, overflow and automated WCAG checks');
}

await collectionClientBundleCheck();
await documentProxyResilienceSmoke();
await db.connect();
try {
  await db.query('INSERT INTO "ProductCategory" (id,name,slug) VALUES ($1,$2,$3)', [categoryId, `CI category ${id}`, `ci-${id}`]);
  await db.query('INSERT INTO "InventoryLocation" (id,name,"locationType",county,"isActive") VALUES ($1,$2,$3,$4,true)', [locationId, 'CI only', 'TEST', 'TEST']);
  await db.query('INSERT INTO "InventoryLocation" (id,name,"locationType",county,"isActive") VALUES ($1,$2,$3,$4,false)', [inactiveLocationId, 'CI inactive', 'TEST', 'TEST']);
  await db.query('INSERT INTO "Supplier" (id,"legalName","supplierType","phoneE164",county,locality,status,"updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,now())',
    [supplierId, 'Synthetic supplier', 'TEST', `fixture-${id}`, 'TEST', 'TEST', 'APPROVED']);
  for (const [pid, name, status, ownership] of [
    [productId, 'Synthetic tomato smoke test', 'ACTIVE', 'JATA'],
    [draftId, 'Secret draft smoke test', 'DRAFT', 'JATA'],
    [expiredId, 'Synthetic expired smoke test', 'ACTIVE', 'JATA'],
    [inactiveId, 'Synthetic inactive smoke test', 'ACTIVE', 'JATA'],
    [unclassifiedId, 'Synthetic unclassified smoke test', 'ACTIVE', 'UNCLASSIFIED'],
    [supplierOwnedId, 'Synthetic supplier-owned smoke test', 'ACTIVE', 'SUPPLIER'],
  ]) {
    await db.query('INSERT INTO "Product" (id,"categoryId",sku,name,"baseUnit","storageType",status,"updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,now())', [pid, categoryId, pid, name, 'kg', 'AMBIENT', status]);
    await db.query('INSERT INTO "ProductPrice" (id,"productId","unitPrice",currency,"minimumQty","isActive","updatedAt") VALUES ($1,$2,123.45,\'KES\',2,true,now())', [`price_${pid}`, pid]);
    const lot = [`lot_${pid}`, pid, pid === inactiveId ? inactiveLocationId : locationId, pid];
    if (ownership === 'UNCLASSIFIED') {
      // Exercise the schema default, rather than assuming legacy lots belong to JATA.
      await db.query('INSERT INTO "StockLot" (id,"productId","locationId","lotCode","quantityReceived","quantityAvailable",status) VALUES ($1,$2,$3,$4,5,5,\'AVAILABLE\')', lot);
    } else {
      await db.query('INSERT INTO "StockLot" (id,"productId","locationId","lotCode","quantityReceived","quantityAvailable",status,"stockOwnerType","ownerSupplierId") VALUES ($1,$2,$3,$4,5,5,\'AVAILABLE\',$5,$6)',
        [...lot, ownership, ownership === 'SUPPLIER' ? supplierId : null]);
    }
    if (pid === expiredId) await db.query("UPDATE \"StockLot\" SET \"expiryAt\"=now() - interval '1 day' WHERE id=$1", [`lot_${pid}`]);
  }
  await runServer(true);
  const html = await page('/?q=synthetic');
  assert(html.includes('Synthetic tomato smoke test'), 'Published product not rendered');
  assert(html.includes('123.45') && html.includes('KES'), 'Published standard price missing');
  assert(html.includes('Editorial photo') && html.includes('Ordering is not yet enabled'), 'Disclosures missing');
  assert(!html.includes('Synthetic expired smoke test') && !html.includes('Synthetic inactive smoke test'), 'Ineligible stock listing exposed');
  assert(!html.includes('Synthetic unclassified smoke test') && !html.includes('Synthetic supplier-owned smoke test'), 'Non-JATA stock listing exposed as JATA fulfilment');
  const detail = await page(`/products/${productId}`);
  assert(detail.includes('Synthetic tomato smoke test') && detail.includes('123.45') && detail.includes('Not a photo of this product'), 'Detail missing catalogue data or photo disclosure');
  assert((await fetch(`http://127.0.0.1:3190/products/${draftId}`)).status === 404, 'Draft detail exposed');
  assert((await fetch(`http://127.0.0.1:3190/products/${expiredId}`)).status === 404, 'Expired stock detail exposed');
  assert((await fetch(`http://127.0.0.1:3190/products/${inactiveId}`)).status === 404, 'Inactive-location stock detail exposed');
  assert((await fetch(`http://127.0.0.1:3190/products/${unclassifiedId}`)).status === 404, 'Unclassified stock detail exposed');
  assert((await fetch(`http://127.0.0.1:3190/products/${supplierOwnedId}`)).status === 404, 'Supplier-owned stock detail exposed as JATA fulfilment');
  assert(!html.includes('Secret draft smoke test'), 'Draft product exposed');
  assert((await page('/collections/fresh-produce')).includes('Synthetic tomato smoke test'), 'Collection did not filter published listings');
  assert((await fetch('http://127.0.0.1:3190/collections/not-a-collection')).status === 404, 'Unknown collection did not return 404');
  assert((await page('/collections/fresh-produce?page=10000')).includes('No listings on this page'), 'Empty collection missing');
  const noResults = await page('/?q=zzzz-nothing');
  assert(noResults.includes('No listings found'), 'Search did not filter catalogue');
  assert((await fetch('http://127.0.0.1:3190/images/market-unsplash-Zaiuy5dKeCk.jpg')).ok, 'Local market image unavailable');
  assert((await page('/image-credits')).includes('Pexels License'), 'Image attribution unavailable');
  // The document fallback must work with JavaScript disabled, not remain in a streaming skeleton.
  const fallbackBrowser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : { channel: 'chrome' }), args: ['--no-sandbox'] });
  try {
    const context = await fallbackBrowser.newContext({ javaScriptEnabled: false });
    const p = await context.newPage();
    await p.goto('http://127.0.0.1:3190/');
    await p.locator('a[href="/collections/fresh-produce"]').click();
    assert(new URL(p.url()).pathname === '/collections/fresh-produce', 'No-JS collection link failed');
    assert(await p.getByRole('heading', { name: /Fresh produce/ }).isVisible(), 'No-JS collection heading missing');
    await p.locator(`a[href="/products/${productId}"]`).click();
    assert(new URL(p.url()).pathname === `/products/${productId}`, 'No-JS collection to product link failed');
    assert(await p.getByRole('heading', { name: /Synthetic tomato smoke test/ }).isVisible(), 'No-JS product heading missing');
    await context.close();
  } finally { await fallbackBrowser.close(); }
  await browserAcceptance(productId);
  await whatsappOperationsSmoke('http://127.0.0.1:3190', process.env.CHROMIUM_PATH);
  await marketplaceKeyboardSmoke('http://127.0.0.1:3190/', process.env.CHROMIUM_PATH);
  await collectionNavigationSmoke('http://127.0.0.1:3190/', `${process.env.RUNNER_TEMP}/marketplace-screenshots`, process.env.CHROMIUM_PATH);
  await collectionStreamSmoke('http://127.0.0.1:3190/', process.env.CHROMIUM_PATH);
  await collectionServerBoundarySmoke('http://127.0.0.1:3190', process.env.CHROMIUM_PATH, async () => { await stop(); await runServer(true); });
  await collectionProcessCleanupSmoke();
  await collectionNetworkHangSmoke();
  await stop();
  await runServer(false);
  const unavailable = await page('/');
  assert(unavailable.includes('No product, price or availability information is being invented here'), 'Unavailable state missing');
  assert((await page(`/products/${productId}`)).includes('We can'), 'Unavailable detail state missing');
  const unavailableBrowser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : { channel: 'chrome' }), headless: true, args: ['--no-sandbox'] });
  try {
    for (const [name, viewport] of [['desktop', { width: 1440, height: 900 }], ['tablet', { width: 768, height: 1024 }], ['mobile', { width: 390, height: 844 }], ['mobile-wide', { width: 430, height: 932 }]]) {
      const context = await unavailableBrowser.newContext({ viewport });
      const p = await context.newPage();
      await p.goto('http://127.0.0.1:3190/', { waitUntil: 'networkidle' });
      await p.screenshot({ path: `${process.env.RUNNER_TEMP}/marketplace-screenshots/${name}-unavailable.png`, fullPage: true });
      await p.goto(`http://127.0.0.1:3190/products/${productId}`, { waitUntil: 'networkidle' });
      await p.screenshot({ path: `${process.env.RUNNER_TEMP}/marketplace-screenshots/${name}-product-unavailable.png`, fullPage: true });
      const axe = await new AxeBuilder({ page: p }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
      assert(axe.violations.length === 0, `${name} unavailable product accessibility: ${axe.violations.map(v => v.id).join(', ')}`);
      await context.close();
    }
  } finally { await unavailableBrowser.close(); }
  assert((await page('/collections/fresh-produce')).includes("The catalogue isn&#x27;t available"), 'Unavailable collection missing');
  await stop();
  await runServer('failure');
  const failure = await fetch('http://127.0.0.1:3190/collections/fresh-produce');
  assert(failure.status === 500, `Unexpected collection failure HTTP ${failure.status}`);
  console.log('PASS: synthetic catalogue, search, draft exclusion, local image, credits, unavailable and true 500');
} finally {
  await stop();
  await db.query('DELETE FROM "StockLot" WHERE "productId" = ANY($1)', [productIds]);
  await db.query('DELETE FROM "ProductPrice" WHERE "productId" = ANY($1)', [productIds]);
  await db.query('DELETE FROM "Product" WHERE id = ANY($1)', [productIds]);
  await db.query('DELETE FROM "InventoryLocation" WHERE id = ANY($1)', [[locationId, inactiveLocationId]]);
  await db.query('DELETE FROM "Supplier" WHERE id=$1', [supplierId]);
  await db.query('DELETE FROM "ProductCategory" WHERE id=$1', [categoryId]);
  await db.end();
}
