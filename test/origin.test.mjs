import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { makeServer, memoryCache, publicLookup, outboundFetch } from '../server/origin.mjs';

async function start(t, app) {
  const server = makeServer(app).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return `http://127.0.0.1:${server.address().port}`;
}

test('only known hosts and public static assets, gzip, bounded bodies', async t => {
  const base = await start(t);
  const page = await fetch(base);
  assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
  assert.match(page.headers.get('cache-control'), /no-transform/);
  const html = await page.text();
  assert.match(html, /ask-input/);
  assert.match(html, /Search data sources/);
  assert.match(html, /Browse the data sources directly\./);
  for (const path of ['/server/origin.mjs','/src/index.js','/.cloudflared/config.yml','/../wrangler.jsonc']) {
    assert.equal((await fetch(base + path)).status,404);
  }
  const [bad] = await once(http.get(base, { headers: { host:'invalid.test' } }), 'response');
  assert.equal(bad.statusCode,421); bad.resume();
  assert.equal((await fetch(base+'/dcp/questions',{method:'POST',body:'X'.repeat(65537)})).status,413);
  const manifest = await fetch(base+'/dcp/questions/manifest');
  assert.equal(manifest.status,200);
  assert.equal(manifest.headers.get('cache-control'),'no-store');
});

test('public hostname uses HTTPS; streams before producer finishes', async t => {
  let end;
  const base = await start(t,{fetch(req){
    return new Response(new ReadableStream({start(ctrl){ctrl.enqueue(Buffer.from(req.url));end=()=>ctrl.close();}}));
  }});
  const [res] = await once(http.get(base+'/dcp/questions',{headers:{host:'data.ryancook.name'}}),'response');
  const [chunk] = await once(res,'data'); end();
  assert.equal(chunk.toString(),'https://data.ryancook.name/dcp/questions');
});

test('socket lookup rejects non-public or mixed answers and IP literals',async()=>{
  const resolve = records => new Promise((ok,no)=>publicLookup('example.test',{},(err,addr)=>err?no(err):ok(addr),(_h,_o,cb)=>cb(null,records.map(address=>({address,family:4})))));
  for(const ip of ['127.0.0.1','10.0.0.1','100.64.0.1','169.254.169.254','192.168.0.2']) await assert.rejects(resolve(['1.1.1.1',ip]),/public/);
  assert.equal(await resolve(['1.1.1.1']),'1.1.1.1');
  await assert.rejects(outboundFetch()('https://127.0.0.1/'),err=>err.cause?.code==='blocked-url');
});

test('bounded cache respects private responses, eviction, repeat reads and expiry',async()=>{
  let now=1;const c=memoryCache(55,()=>now);
  const a=new Request('https://example.org/a'),b=new Request('https://example.org/b');
  const put=(key,cc='public, max-age=2')=>c.put(key,new Response('test-value',{headers:{'cache-control':cc}}));
  await put(a,'private, max-age=100');assert.equal(await c.match(a),undefined);
  await put(a);assert.equal(await (await c.match(a)).text(),'test-value');assert.equal(await (await c.match(a)).text(),'test-value');
  await put(b);assert.equal(await c.match(a),undefined);now+=2000;assert.equal(await c.match(b),undefined);
});
