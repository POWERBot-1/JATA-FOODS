import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright-core';

// Demonstrate the residual direct-navigation risk against loopback synthetic servers only.
const target = new URL(process.env.TEST_BASE || 'http://127.0.0.1:3020');
if (!['127.0.0.1','localhost'].includes(target.hostname)) throw new Error('Disposable loopback target required');
const held = [];
let abandoned = 0;
const server = http.createServer((req,res) => {
  if (req.url === '/redirect-test') { res.writeHead(302,{location:'/collections/fresh-produce'}); res.end(); return; }
  if (req.url === '/malformed-test') { res.writeHead(200,{'content-type':'text/html; charset=utf-8'}); res.end('<title>Malformed test</title><main><h1>Unclosed synthetic markup'); return; }
  if (req.url === '/unavailable-test') { res.writeHead(503,{'content-type':'text/html; charset=utf-8'}); res.end('<main><h1>Temporarily unavailable</h1><a href="/collections/fresh-produce">Retry</a></main>'); return; }
  const requestUrl = new URL(req.url, 'http://localhost');
  const fault = requestUrl.searchParams.get('fault'); requestUrl.searchParams.delete('fault');
  const path = requestUrl.pathname + requestUrl.search;
  function upstream(headersSent=false) {
    const up=http.request({hostname:target.hostname,port:target.port,path,method:req.method,headers:{...req.headers,host:target.host,'accept-encoding':'identity'}}, r=>{if(!headersSent)res.writeHead(r.statusCode,r.headers);r.pipe(res)});
    up.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end()});up.end();
  }
  if (fault === 'headers') { res.on('close', () => { if (!res.writableEnded) abandoned++; }); held.push(()=>upstream()); return; }
  if (fault === 'body') { res.writeHead(200,{'content-type':'text/html; charset=utf-8'});res.write('<!-- synthetic slow body -->');held.push(()=>upstream(true)); return; }
  upstream();
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const base=`http://127.0.0.1:${server.address().port}`;
const browser=await chromium.launch({...(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{channel:'chrome'}),args:['--no-sandbox']});
try {
  const context=await browser.newContext({javaScriptEnabled:false});
  const pages=await Promise.all([context.newPage(),context.newPage()]);
  let settled=[false,false];
  const visits=pages.map((p,i)=>p.goto(`${base}/collections/fresh-produce?fault=${i?'body':'headers'}`,{timeout:25000}).then(r=>{settled[i]=true;return r}));
  await new Promise(r=>setTimeout(r,13000));
  assert.deepEqual(settled,[false,false], 'unexpected bound on the direct document requests');
  assert.equal(held.length,2); held.forEach(release=>release());
  const responses=await Promise.all(visits);
  assert(responses.every(r=>r.status()===200));
  for(const p of pages) await p.getByRole('heading',{level:1,name:'Fresh produce.'}).waitFor();
  const p=pages[0]; const missing=await p.goto(`${base}/collections/not-a-collection`); assert.equal(missing.status(),404);
  const redirected=await p.goto(`${base}/redirect-test`); assert.equal(redirected.status(),200);assert.equal(new URL(p.url()).pathname,'/collections/fresh-produce');
  const malformed=await p.goto(`${base}/malformed-test`); assert.equal(malformed.status(),200); await p.getByRole('heading',{name:'Unclosed synthetic markup'}).waitFor();
  const unavailable=await p.goto(`${base}/unavailable-test`); assert.equal(unavailable.status(),503);
  await p.getByRole('link',{name:'Retry'}).click(); assert.equal(new URL(p.url()).pathname,'/collections/fresh-produce');
  await p.goBack(); assert.equal(new URL(p.url()).pathname,'/unavailable-test');
  await p.goForward(); assert.equal(new URL(p.url()).pathname,'/collections/fresh-produce');
  const cancelPage = await context.newPage();
  const canceled = cancelPage.goto(`${base}/collections/eggs?fault=headers`, { timeout: 20000 }).catch(error => error);
  await cancelPage.waitForTimeout(500); await cancelPage.close(); await canceled;
  await p.waitForTimeout(200); assert.equal(abandoned,1, 'closing a stalled native navigation did not close proxy response');
  await context.close();
  console.log('PASS: direct/no-JS header and body stalls remained pending at 13s, then recovered; native 404, redirect, malformed HTML parsing, 503/retry, Back/Forward and close/cancel tested. This is NOT a deadline.');
} finally { await browser.close(); server.closeAllConnections(); await new Promise(resolve=>server.close(resolve)); }
