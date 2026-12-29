// Production Node adapter for the existing Worker entry point. No request logs.
import { createServer } from 'node:http';
import { lookup } from 'node:dns';
import { networkInterfaces } from 'node:os';
import { readFileSync, readdirSync } from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { gzipSync } from 'node:zlib';
import { Agent } from 'undici';
import worker from '../src/index.js';
import { isPublicAddress, validateFetchUrl } from '../src/safe-fetch.js';

const publicHost = 'data.ryancook.name';
const port = 8817;
const maxBody = 65536;
const nativeFetch = globalThis.fetch;

// Resolve as part of the TLS socket connection. Use only validated IPv4
// addresses; Node still verifies the certificate against the original name.
export function publicLookup(host, options, callback, resolver = lookup) {
  resolver(host, { all: true, family: 4 }, (err, records) => {
    const local = new Set(Object.values(networkInterfaces()).flat().map(r => r.address));
    if (err || !records?.length || records.some(r => r.family !== 4 || !isPublicAddress(r.address) || local.has(r.address))) {
      return callback(new Error('No public destination'));
    }
    if (options.all) return callback(null, records);
    callback(null, records[0].address, 4);
  });
}

export function outboundFetch() {
  const agent = new Agent({ connect: { lookup: publicLookup, family: 4, timeout: 9000 },
    connections: 4, keepAliveTimeout: 5000, keepAliveMaxTimeout: 20000 });
  // IP literals bypass net.lookup, so check even automatic redirects at dispatch.
  const dispatcher = { dispatch(opts, handler) {
    const u = validateFetchUrl(opts.origin, null, { requireRegistered: false });
    if (u.hostname.replace(/\.$/, '') === publicHost) throw new Error('Recursive origin');
    return agent.dispatch(opts, handler);
  } };
  return (input, init = {}) => nativeFetch(input, { ...init, dispatcher });
}

export function memoryCache(maxBytes = 48 * 1024 * 1024, now = Date.now) {
  const entries = new Map();
  let size = 0;
  function drop(key) {
    const old = entries.get(key);
    if (old) { size -= old.size; entries.delete(key); }
  }
  const expire = () => { for (const [k, v] of entries) if (v.until <= now()) drop(k); };
  const timer = setInterval(expire, 30000);
  timer.unref();
  return {
    async match(req) {
      const e = entries.get(req.url);
      if (!e || e.until <= now()) { drop(req.url); return; }
      return new Response(e.bytes, { headers: e.headers });
    },
    async put(req, res) {
      const cc = res.headers.get('cache-control') || '';
      const ttl = Math.min(3600, Number(cc.match(/\bmax-age=(\d+)/i)?.[1] || 0));
      if (!ttl || /private|no-store|no-cache/i.test(cc) || res.status !== 200 || req.method !== 'GET') return;
      const bytes = new Uint8Array(await res.arrayBuffer());
      const cost = bytes.byteLength + Buffer.byteLength(req.url);
      if (cost > maxBytes) return;
      expire(); drop(req.url);
      while (size + cost > maxBytes || entries.size >= 256) drop(entries.keys().next().value);
      entries.set(req.url, { bytes, headers: new Headers(res.headers), size: cost, until: now() + ttl * 1000 });
      size += cost;
    },
  };
}

const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json',
  '.jsonld': 'application/ld+json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.woff2': 'font/woff2', '.woff': 'font/woff',
  '.md': 'text/markdown', '.txt': 'text/plain' };
function assets() {
  // Build an exact path table once. Never turn untrusted request paths into file names.
  const files = new Map();
  function add(dir, prefix) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
      const name = prefix + entry.name, path = join(dir, entry.name);
      if (entry.isDirectory()) { add(path, name + '/'); continue; }
      const mime = types[extname(name)];
      if (!mime || !entry.isFile()) continue;
      const raw = readFileSync(path);
      files.set(name, { raw, mime, gzip: raw.length > 768 ? gzipSync(raw) : null });
    }
  }
  add(fileURLToPath(new URL('../public/', import.meta.url)), '/');
  files.set('/', files.get('/index.html'));
  return { async fetch(req) {
    const path = new URL(req.url).pathname;
    const file = files.get(path) || files.get('/404.html');
    const zipped = file.gzip && /\bgzip\b/i.test(req.headers.get('accept-encoding') || '');
    const headers = new Headers({ 'content-type': file.mime + '; charset=utf-8', vary: 'Accept-Encoding', 'cache-control': 'no-cache' });
    // A proxy-injected analytics beacon conflicts with the app's self-only CSP.
    if (file.mime === 'text/html') headers.set('cache-control', 'no-cache, no-transform');
    if (zipped) headers.set('content-encoding', 'gzip');
    return new Response(zipped ? file.gzip : file.raw, { status: files.has(path) ? 200 : 404, headers });
  } };
}

export function makeServer(app = worker) {
  const env = { ASSETS: assets() };
  const limits = new Map();
  let active = 0;
  const server = createServer({ maxHeaderSize: 16384, headersTimeout: 10000, requestTimeout: 15000 }, async (req, res) => {
    const fail = status => { res.writeHead(status, { 'cache-control':'no-store', connection:'close' }); res.end(); };
    const host = req.headers.host;
    const local = `127.0.0.1:${server.address()?.port}`;
    if (host !== publicHost && host !== local) return fail(421);
    if (!['GET','HEAD','POST','OPTIONS'].includes(req.method)) return fail(405);
    if (!/^\/(?!\/)/.test(req.url) || req.url.includes('\\') || req.url.length > 12288) return fail(400);
    if (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity') return fail(415);
    if (+req.headers['content-length'] > maxBody) return fail(413);
    const origin = host === publicHost ? `https://${publicHost}` : `http://${local}`;
    const url = new URL(req.url, origin);
    if (url.origin !== origin) return fail(400);
    if (url.pathname.startsWith('/dcp/')) {
      const key = req.headers['cf-connecting-ip'] || req.socket.remoteAddress;
      const minute = Math.floor(Date.now() / 60000);
      if (limits.get(key)?.minute !== minute) {
        if (limits.size >= 4096) limits.delete(limits.keys().next().value);
        limits.set(key, { minute, count: 0 });
      }
      if (++limits.get(key).count > 180) return fail(429);
    }
    if (active >= 16) return fail(503);
    active++;
    const abort = new AbortController();
    res.once('close', () => { if (!res.writableFinished) abort.abort(); });
    const deadline = setTimeout(() => { abort.abort(); res.destroy(); }, 45000);
    try {
      const chunks = [];
      let total = 0;
      for await (const chunk of req) {
        total += chunk.length;
        if (total > maxBody) return fail(413);
        chunks.push(chunk);
      }
      const headers = new Headers();
      for (const name of ['accept','content-type','accept-encoding']) if (req.headers[name]) headers.set(name, req.headers[name]);
      const request = new Request(url, { method: req.method === 'HEAD' ? 'GET' : req.method, headers,
        body: req.method === 'POST' ? Buffer.concat(chunks) : undefined, signal: abort.signal });
      const response = await app.fetch(request, env, { waitUntil(p) { Promise.resolve(p).catch(() => {}); } });
      const outgoing = Object.fromEntries(response.headers);
      if (url.pathname.startsWith('/dcp/')) outgoing['cache-control'] = 'no-store';
      if (outgoing['content-type']?.includes('ndjson')) outgoing['x-accel-buffering'] = 'no';
      res.writeHead(response.status, outgoing);
      if (!response.body || req.method === 'HEAD') { await response.body?.cancel(); return res.end(); }
      await pipeline(Readable.fromWeb(response.body), res);
    } catch {
      if (!res.headersSent && !res.destroyed) fail(500); else res.destroy();
    } finally { active--; clearTimeout(deadline); }
  });
  server.maxConnections = 96;
  server.keepAliveTimeout = 5000;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  globalThis.fetch = outboundFetch();
  globalThis.caches = { default: memoryCache() };
  const server = makeServer();
  server.listen(port, '127.0.0.1', () => console.info('Open Data origin ready on loopback'));
  process.once('SIGTERM', () => server.close(() => process.exit(0)));
}
