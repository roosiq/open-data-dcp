// Exercise real public HTTPS, with no route interception or publisher fixtures.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
const base = new URL(process.argv[2]).origin;
assert.ok(base === 'https://data.ryancook.name' || base === 'http://127.0.0.1:8817');
const require = createRequire(import.meta.url);
const cache = join(homedir(), '.npm/_npx');
const candidates = [process.env.PLAYWRIGHT_PATH, 'playwright', ...(existsSync(cache) ? readdirSync(cache).map(d=>join(cache,d,'node_modules/playwright')) : [])];
let chromium;
for (const p of candidates.filter(Boolean)) { try { chromium = require(p).chromium; break; } catch {} }
assert.ok(chromium,'Set PLAYWRIGHT_PATH to a Node Playwright install');
const browser = await chromium.launch({executablePath:process.env.CHROME_PATH || '/usr/sbin/google-chrome',headless:true});
const errors=[];
async function open(width) {
  const page=await browser.newPage({viewport:{width,height:880}});
  page.setDefaultTimeout(45000);
  page.on('pageerror',e=>errors.push(e.name));
  page.on('console',m=>{if(m.type()==='error')errors.push('console error');});
  page.on('response',r=>{if(r.status()>=400)errors.push('HTTP '+r.status());});
  page.on('requestfailed',r=>errors.push('failed '+r.resourceType()));
  const response=await page.goto(base);
  assert.equal(response.status(),200);
  assert.equal(new URL(page.url()).origin,base);
  assert.ok(response.headers()['content-security-policy']);
  return page;
}
async function layout(p) {
  assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'page overflows horizontally');
}
async function ask(page,question,outcome='answered') {
  if (await page.locator('#view-ask').isHidden()) {
    await page.click('.navmode[data-view="ask"]');
  }
  const i=await page.locator('#thread .turn').count();
  await page.fill('#ask-input',question);
  const [response]=await Promise.all([page.waitForResponse(r=>r.url()===base+'/dcp/questions'),page.press('#ask-input','Enter')]);
  assert.equal(response.status(),200);
  assert.match(response.headers()['content-type'],/ndjson/);
  const events=(await response.text()).trim().split('\n').map(s=>JSON.parse(s));
  const final=events.at(-1);
  assert.equal(final.event,'result','answer stream did not finish');
  const body=final.result || final.data || final.body || final;
  assert.equal(body.outcome,outcome);
  const turn=page.locator('#thread .turn').nth(i);
  await turn.locator(outcome==='answered'?'.answer-section table tbody tr':'.outcome-label').first().waitFor();
  await layout(page);
  assert.ok(await turn.locator('.cand-pub').evaluateAll(nodes => nodes.every(el => el.scrollWidth <= el.clientWidth + 1)), 'publisher names must wrap');
  assert.equal(new URL(page.url()).search,'');
  if(outcome==='answered') assert.ok(body.evidence?.length);
  return {turn,rows:body.answer?.rows};
}
try {
  const desk=await open(1280);
  await desk.waitForFunction(()=>document.querySelector('#stat-records')?.textContent === '813');
  assert.match((await desk.locator('#overview-title').innerText()).replace(/\s+/g, ' '), /talk to public data/i);
  assert.equal(await desk.locator('#stat-distributions').innerText(), '2,120');
  assert.equal(await desk.locator('#stat-sources').innerText(), '15');
  assert.equal(await desk.locator('#stat-verified').innerText(), '76');
  await layout(desk);
  console.log('PASS overview: live coverage 813 / 2,120 / 15 / 76');
  const ns=await ask(desk,"What were the five most popular girls' names in Nova Scotia in 2024?");
  assert.deepEqual(ns.rows[0],[1,'CHARLOTTE',35]);
  assert.match(await ns.turn.locator('.answer-section table').innerText(),/charlotte/i);
  const later=await ask(desk,'And in 2025?');
  assert.deepEqual(ns.rows.filter(r=>r[0]===3),[[3,'ISLA',29],[3,'OLIVIA',29]]);
  assert.equal(later.rows.length,8);
  assert.deepEqual(later.rows[0],[1,'CHARLOTTE',43]);
  assert.deepEqual(later.rows.filter(r=>r[0]===5),['AMELIA','IVY','LILY','NORA'].map(name=>[5,name,24]));
  const [replayed]=await Promise.all([desk.waitForResponse(r=>r.url().startsWith(base+'/dcp/questions/replay/')),ns.turn.getByText('Replay this answer',{exact:true}).click()]);
  assert.equal((await replayed.json()).replayStatus,'unchanged');
  console.log('PASS desktop: 2024 Charlotte 35, 2025 tied cutoff, fresh replay unchanged');
  await desk.click('[data-view="discover"]');await desk.fill('#node-query','jobless rate');
  const [found]=await Promise.all([desk.waitForResponse(r=>r.url()===base+'/dcp/search_nodes'),desk.press('#node-query','Enter')]);
  const hits=(await found.json()).results;
  const ix=hits.findIndex(h=>h.nodeId==='concept:measure:unemployment-rate');assert.ok(ix>=0);
  const [inspected]=await Promise.all([desk.waitForResponse(r=>r.url()===base+'/dcp/get_node'),desk.locator('.node-hit-btn').nth(ix).click()]);
  const details=await inspected.json();assert.equal(details.node.nodeId,hits[ix].nodeId);assert.ok(details.relationships.edges.length);
  await layout(desk);console.log('PASS discovery: synonym, detail, connected nodes');
  const sql=await desk.request.post(base+'/dcp/sql',{data:{sql:"SELECT geo, year, value FROM eurostat:demo_gind#population WHERE geo = 'DE' AND year = 2023 LIMIT 1"}});
  assert.equal(sql.status(),200);assert.equal((await sql.json()).rows[0][2],83118501);
  console.log('PASS SQL: Eurostat DE');
  const catalog=await (await desk.request.get(base+'/dcp/datasets')).json();
  assert.equal(catalog.datasets.length,15);
  assert.equal(catalog.verifiedCount,76);
  assert.equal(catalog.verifiedDatasets.length,76);
  await desk.click('[data-view="explore"]');
  await desk.waitForFunction(()=>/15 registered sources · 76 verified connectors/.test(document.querySelector('#list-meta')?.textContent||''));
  assert.equal(await desk.locator('#dataset-list .ds-item').count(),91);
  assert.equal(await desk.locator('#dataset-list .ds-item .badge', {hasText:'verified'}).count(),76);
  await layout(desk);
  console.log('PASS explore: 15 registered sources + 76 verified connectors listed');
  for (const [name, source] of [['Hugging Face dataset catalog', 'huggingface'], ['Kaggle dataset catalog', 'kaggle']]) {
    await desk.locator('#dataset-list .ds-item').filter({ hasText: name }).click();
    await desk.waitForFunction((expected) => document.querySelector('#ds-title')?.textContent === expected && /rows/.test(document.querySelector('#preview-meta')?.textContent || ''), name, { timeout: 30000 });
    assert.equal(await desk.locator('#ds-title').innerText(), name);
    assert.ok(await desk.locator('#preview-result table').count() >= 1, `${source} preview should render rows`);
  }
  console.log('PASS providers: Hugging Face and Kaggle live previews render');
  await desk.goto(base+'/docs.html');
  assert.match((await desk.locator('h1').innerText()).trim(), /^talk to public data$/i);
  assert.ok(await desk.locator('.docs-toc a').count() >= 8);
  assert.ok(await desk.locator('.docs-main table').count() >= 2);
  await layout(desk);
  console.log('PASS docs: TOC, reference tables and layout');
  const docsMobile=await open(390);
  await docsMobile.goto(base+'/docs.html');
  await docsMobile.waitForSelector('.docs-main');
  await layout(docsMobile);
  await docsMobile.close();
  console.log('PASS docs mobile: 390px layout');
  const mobile=await open(390);
  const de=await ask(mobile,'What was the population of Germany on 1 January 2023?');
  assert.ok(de.rows[0].includes(83118501));assert.match((await de.turn.locator('table').first().innerText()).replace(/\D/g,''),/83118501/);
  const ca=await open(320);
  const refusal=await ask(ca,"What were the five most popular girls' names in California in 2023?",'ineligible-licence');
  assert.equal(await refusal.turn.locator('.answer-section table').count(),0);
  assert.deepEqual(errors,[]);
  console.log('PASS mobile: Germany 83118501 (390px), California refusal (320px), no overflow or browser errors');
} finally { await browser.close(); }
