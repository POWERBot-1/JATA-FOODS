import { chromium } from 'playwright-core';
import sharp from 'sharp';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';

// Uses the synthetic local catalogue. This reports pixel budgets, not visual quality approval.
const base = process.env.TEST_BASE || 'http://127.0.0.1:3020';
const out = process.env.AUDIT_OUT || 'diagnostics/native-nav/dpr';
const executablePath = process.env.CHROMIUM_PATH || '/tmp/chromium';
await mkdir(out, {recursive:true});
const browser = await chromium.launch({executablePath, args:['--no-sandbox']});
const records = [];
const targets = [['market','.hero-photo img'], ['tomatoes','.collection-0 img'], ['chicken','.collection-1 img'], ['eggs','.collection-2 img'], ['rice','.collection-3 img'], ['potatoes','.collection-4 img'], ['journey-produce','.journey-image img'], ['product-chicken','.product-image img']];
try {
  for (const width of [390,430,768,1440]) for (const dpr of [1,2,3]) {
    const context = await browser.newContext({viewport:{width,height:900},deviceScaleFactor:dpr});
    const page = await context.newPage(); await page.goto(base,{waitUntil:'networkidle'});
    for (const [name,selector,route] of [...targets, ['collection-tomatoes','.collection-hero-image img','/collections/fresh-produce'], ['collection-chicken','.collection-hero-image img','/collections/poultry'], ['collection-eggs','.collection-hero-image img','/collections/eggs'], ['collection-rice','.collection-hero-image img','/collections/pantry-staples'], ['collection-potatoes','.collection-hero-image img','/collections/root-vegetables'], ['detail-tomatoes','.detail-photo img','/products/p1'], ['detail-chicken','.detail-photo img','/products/p2'], ['detail-eggs','.detail-photo img','/products/p3'], ['detail-rice','.detail-photo img','/products/p4'], ['detail-potatoes','.detail-photo img','/products/p5']]) {
      if (route) await page.goto(`${base}${route}`, {waitUntil:'networkidle'});
      const image = page.locator(selector).first();
      if (!(await image.count())) throw new Error(`Missing synthetic fixture or image: ${name} ${route || base}`);
      await image.scrollIntoViewIfNeeded(); await image.evaluate(el => el.decode());
      const geometry = await image.evaluate(el => { const r=el.getBoundingClientRect(), s=getComputedStyle(el); return {width:r.width,height:r.height,fit:s.objectFit,position:s.objectPosition,url:el.currentSrc}; });
      const optimized = new URL(geometry.url); const original = optimized.searchParams.get('url') || optimized.pathname;
      if (!original.startsWith('/images/')) throw new Error(`Unexpected image URL: ${original}`);
      const source = await sharp(await readFile(path.join('public',original))).metadata();
      const res = await fetch(geometry.url); if (!res.ok) throw new Error(`Image HTTP ${res.status}`);
      const delivered = await sharp(Buffer.from(await res.arrayBuffer())).metadata();
      const sourceDensity = Math.min(source.width/geometry.width,source.height/geometry.height);
      const deliveredDensity = Math.min(delivered.width/geometry.width,delivered.height/geometry.height);
      records.push({width,dpr,name,css:[geometry.width,geometry.height],source:[source.width,source.height],delivered:[delivered.width,delivered.height],sourceDensity,deliveredDensity,original,fit:geometry.fit,position:geometry.position});
      if (!['product-chicken'].includes(name) && (!route || dpr === 3)) await image.screenshot({path:`${out}/${width}-${dpr}x-${name}.jpg`,type:'jpeg',quality:85});
    }
    await context.close();
  }
} finally { await browser.close(); }
await writeFile(`${out}/metrics.json`,JSON.stringify(records,null,2));
const undersized=records.filter(r=>r.sourceDensity+0.01<r.dpr || r.deliveredDensity+0.01<r.dpr);
console.log(`Measured ${records.length} placements. ${undersized.length} below requested crop-aware DPR.`);
for (const r of undersized) console.log(`${r.width} ${r.dpr}x ${r.name}: source ${r.sourceDensity.toFixed(2)}x delivered ${r.deliveredDensity.toFixed(2)}x CSS ${r.css.map(Math.round).join('x')} source ${r.source.join('x')} delivered ${r.delivered.join('x')}`);

const upscaled=records.filter(r=>r.delivered[0]>r.source[0] || r.delivered[1]>r.source[1]);
console.log(`Upscaled derivatives: ${upscaled.length}`);
if (undersized.length || upscaled.length) process.exitCode=1;
