import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { toolDefinitions } from "../src/nodes/tools.js";
const origin = "https://example.test";
const post = (path, data) => worker.fetch(new Request(origin+path, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
}), {}, {});

test("OpenAPI publishes the actual two tool schemas and the separate conversation API", async () => {
  const { paths } = await (await worker.fetch(new Request(origin+"/dcp/openapi.json"), {}, {})).json();
  for (const { function: fn } of toolDefinitions) {
    assert.deepEqual(paths[`/dcp/${fn.name}`].post.requestBody.content["application/json"].schema, fn.parameters);
  }
  assert.ok(paths["/dcp/search"].get && paths["/dcp/questions"].post && !paths["/dcp/questions"].get);
});

test("cold open, warm open, query and canonical replay keep the original time and truncation", async t => {
  const store = new Map();
  const previous = globalThis.caches;
  t.after(() => { if (previous) globalThis.caches=previous; else delete globalThis.caches; });
  globalThis.caches = { default: {
    async put(key, value) { store.set(key.url, await value.text()); },
    async match(key) { if (store.has(key.url)) return new Response(store.get(key.url)); },
  } };
  const mock=t.mock.method(globalThis, "fetch", async input => String(input).startsWith("https://cloudflare-dns.com/dns-query?")
    ? Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] }) : new Response(
    "label,value\n"+"abc,1\n".repeat(50001), { headers: { "content-type": "text/csv", "cache-control": "public,max-age=90" } }));
  const req={url:"https://data.example.gov/sample.csv", limit:2};
  const first=await (await post("/dcp/open",req)).json();
  assert.equal(first.truncated,true);
  assert.equal(first.receipt.cache,"miss");
  const later=await (await post("/dcp/open",req)).json();
  const query=await (await post("/dcp/query",{view:first.view,limit:1})).json();
  const replay=await (await worker.fetch(new Request(query.receipt.canonical),{},{})).json();
  for (const hit of [later,query,replay]) {
    assert.equal(hit.receipt.fetchedAt,first.receipt.fetchedAt);
    assert.equal(hit.receipt.cache,"hit");
    assert.equal(hit.receipt.temporaryCopy,true);
    assert.equal(hit.truncated,true);
    assert.equal(hit.receipt.complete,false);
  }
  const reads=mock.mock.calls.filter(c => c.arguments[0] === req.url);
  assert.equal(reads.length,1);
  assert.equal(store.size,1);
});

test("legacy open revalidates every redirect before reading the next resource", async t => {
  const opens=[];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const target = new URL(url);
    if (target.hostname === "cloudflare-dns.com") {
      const allowed = target.searchParams.get("name") === "data.example.test";
      return Response.json({ Answer: [{ type: 1, data: allowed ? "93.184.216.34" : "127.0.0.1" }] });
    }
    assert.equal(init.redirect,"manual");
    opens.push(url);
    return Response.redirect("https://local.example.test/rows.csv",302);
  });
  const response=await post("/dcp/open",{url:"https://data.example.test/redirect.csv"});
  assert.equal(response.status,400);
  assert.equal((await response.json()).code,"blocked-url");
  assert.deepEqual(opens,["https://data.example.test/redirect.csv"]);
});
