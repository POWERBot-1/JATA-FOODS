// Only synthetic data on the fixed disposable CI PostgreSQL target.
import { Client } from 'pg';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';

const url = 'postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public';
if (process.env.GITHUB_ACTIONS !== 'true' || process.env.DATABASE_URL !== url) throw new Error('CI database required');
const db = new Client({ connectionString: url });
const id = randomUUID().replaceAll('-', '');
const productId = `smoke_product_${id}`, draftId = `smoke_draft_${id}`, categoryId = `smoke_category_${id}`, locationId = `smoke_location_${id}`;
let server;
function assert(condition, message) { if (!condition) throw new Error(message); }
async function runServer(database) {
  const env = { ...process.env, NODE_ENV: 'production' };
  if (!database) delete env.DATABASE_URL;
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
await db.connect();
try {
  await db.query('INSERT INTO "ProductCategory" (id,name,slug) VALUES ($1,$2,$3)', [categoryId, `CI category ${id}`, `ci-${id}`]);
  await db.query('INSERT INTO "InventoryLocation" (id,name,"locationType",county,"isActive") VALUES ($1,$2,$3,$4,true)', [locationId, 'CI only', 'TEST', 'TEST']);
  for (const [pid, name, status] of [[productId, 'Synthetic tomato smoke test', 'ACTIVE'], [draftId, 'Secret draft smoke test', 'DRAFT']]) {
    await db.query('INSERT INTO "Product" (id,"categoryId",sku,name,"baseUnit","storageType",status,"updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,now())', [pid, categoryId, pid, name, 'kg', 'AMBIENT', status]);
    await db.query('INSERT INTO "ProductPrice" (id,"productId","unitPrice",currency,"minimumQty","isActive","updatedAt") VALUES ($1,$2,123.45,\'KES\',2,true,now())', [`price_${pid}`, pid]);
    await db.query('INSERT INTO "StockLot" (id,"productId","locationId","lotCode","quantityReceived","quantityAvailable",status) VALUES ($1,$2,$3,$4,5,5,\'AVAILABLE\')', [`lot_${pid}`, pid, locationId, pid]);
  }
  await runServer(true);
  const html = await page('/?q=synthetic');
  assert(html.includes('Synthetic tomato smoke test'), 'Published product not rendered');
  assert(html.includes('123.45') && html.includes('KES'), 'Published standard price missing');
  assert(html.includes('Illustrative photo') && html.includes('Ordering not yet enabled'), 'Disclosures missing');
  assert(!html.includes('Secret draft smoke test'), 'Draft product exposed');
  const noResults = await page('/?q=zzzz-nothing');
  assert(noResults.includes('No listings found'), 'Search did not filter catalogue');
  assert((await fetch('http://127.0.0.1:3190/images/market.jpg')).ok, 'Local market image unavailable');
  assert((await page('/image-credits')).includes('Pexels License'), 'Image attribution unavailable');
  await stop();
  await runServer(false);
  const unavailable = await page('/');
  assert(unavailable.includes('No product, price or availability information is being invented here'), 'Unavailable state missing');
  console.log('PASS: synthetic catalogue, search, draft exclusion, local image, credits and unavailable state');
} finally {
  await stop();
  await db.query('DELETE FROM "StockLot" WHERE "productId" IN ($1,$2)', [productId, draftId]);
  await db.query('DELETE FROM "ProductPrice" WHERE "productId" IN ($1,$2)', [productId, draftId]);
  await db.query('DELETE FROM "Product" WHERE id IN ($1,$2)', [productId, draftId]);
  await db.query('DELETE FROM "InventoryLocation" WHERE id=$1', [locationId]);
  await db.query('DELETE FROM "ProductCategory" WHERE id=$1', [categoryId]);
  await db.end();
}
