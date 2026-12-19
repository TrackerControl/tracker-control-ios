#!/usr/bin/env node
'use strict';

const { once } = require('node:events');
const { isDeepStrictEqual } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createStore } = require('../lib/prerenderStore');

const PART_SIZE = 8 * 1024 * 1024;
const HEADERS = [
  'content-type', 'cache-control', 'content-security-policy', 'referrer-policy',
  'strict-transport-security', 'cross-origin-opener-policy', 'cross-origin-resource-policy',
  'origin-agent-cluster', 'x-content-type-options', 'x-frame-options', 'x-dns-prefetch-control',
  'x-download-options', 'x-permitted-cross-domain-policies', 'x-xss-protection', 'x-robots-tag'
];

async function liveSlugs(site) {
  const response = await fetch(site + '/prerender-slugs', { redirect: 'error', signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error('Origin slug check failed: HTTP ' + response.status);
  const map = await response.json();
  if (!map.trackerSlugs || !map.companySlugs) throw new Error('Missing origin slug maps');
  return map;
}

function verifySlugs(seed, live, local) {
  if (!isDeepStrictEqual(seed, live) || !isDeepStrictEqual(seed, local))
    throw new Error('Origin slug assignments changed or differ from the snapshot');
}

async function renderWithRetry(render, pathname) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await render(pathname);
      const degraded = response.status === 200 && !pathname.includes('/analysis/') &&
        !response.headers.get('cache-control')?.startsWith('public,');
      const retryable = degraded || response.status >= 500;
      if (!retryable || attempt === 2 || response.headers.has('set-cookie')) return response;
      await response.body?.cancel();
    } catch (error) {
      if (attempt === 2) throw error;
    }
    await delay(200 * (attempt + 1));
  }
}

// Keep both the root pointer and every independently parsed shard bounded.
const MAX_INDEX_BYTES = 64 * 1024;
async function writeIndex(pages, generation, put) {
  const starts = [];
  let shard = {}, size = 2;
  async function flush() {
    await put('snapshots/' + generation + '/index-' + starts.length, JSON.stringify(shard));
    starts.push(Object.keys(shard)[0]);
    shard = {};
    size = 2;
  }
  for (const key of Object.keys(pages).sort()) {
    const bytes = Buffer.byteLength(JSON.stringify(key) + ':' + JSON.stringify(pages[key])) + 1;
    if (bytes + 2 > MAX_INDEX_BYTES) throw new Error('Oversized page key');
    if (size + bytes > MAX_INDEX_BYTES) await flush();
    shard[key] = pages[key];
    size += bytes;
  }
  await flush();
  return starts;
}

// Store complete responses back-to-back. The Worker reads one byte range per
// request. No per-page upload or filesystem path derived from a bundle ID.
async function buildSnapshot({ paths, render, put, site, started, partSize = PART_SIZE, verify }) {
  const generation = randomUUID();
  const pages = Object.create(null);
  const headers = [];
  let chunks = [], offset = 0, part = 0, skipped = 0;
  async function flush() {
    if (!chunks.length) return;
    await put('snapshots/' + generation + '/' + part, Buffer.concat(chunks));
    part++;
    chunks = [];
    offset = 0;
  }

  for (const pathname of paths) {
    const response = await renderWithRetry(render, pathname);
    const policy = response.headers.get('cache-control') || '';
    const report = /^\/(?:da\/)?analysis\//.test(pathname);
    if (report && (response.status === 303 || (response.status === 200 && policy.includes('no-store')))) {
      // A report may have been requeued between discovery and rendering.
      await response.body?.cancel();
      skipped++;
      continue;
    }
    if (response.status !== 200 || !policy.startsWith('public,') || response.headers.has('set-cookie'))
      throw new Error('Unpublishable response for ' + pathname + ' (' + response.status + ')');
    const data = Buffer.from(await response.arrayBuffer());
    if (!data.length || data.length > partSize) throw new Error('Unexpected page size for ' + pathname);
    if (offset + data.length > partSize) await flush();
    const meta = JSON.stringify(Object.fromEntries(HEADERS.filter(h => response.headers.has(h))
      .map(h => [h, response.headers.get(h)])));
    let header = headers.indexOf(meta);
    if (header < 0) header = headers.push(meta) - 1;
    pages[pathname] = [part, offset, data.length, header];
    chunks.push(data);
    offset += data.length;
  }
  await flush();
  const count = Object.keys(pages).length;
  if (!Object.keys(pages).some(p => p.startsWith('/analysis/'))) throw new Error('No completed reports');
  const starts = await writeIndex(pages, generation, put);
  const manifest = JSON.stringify({ generation, site, started, headers: headers.map(h => JSON.parse(h)), starts });
  if (Buffer.byteLength(manifest) > MAX_INDEX_BYTES) throw new Error('Oversized snapshot manifest');
  if (verify) await verify();
  // Switch readers only after all referenced objects have been uploaded.
  await put('current.json', manifest);
  return { generation, count, skipped, parts: part };
}

async function renderSite(app, paths, put, site, started, verify) {
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    const secret = process.env.CLOUDFLARE_ORIGIN_SECRET;
    const render = pathname => fetch(base + pathname, {
      redirect: 'manual', signal: AbortSignal.timeout(60000),
      headers: secret ? { 'x-origin-verify': secret } : {}
    });
    const assets = app.locals.versionedFiles.map(file => app.locals.assetPrefix + '/' + file);
    return await buildSnapshot({ paths: [...assets, ...paths], render, put, site, started, verify });
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

async function main() {
  require('dotenv').config();
  const site = process.env.SITE_URL?.trim().replace(/\/+$/, '');
  if (!site || !/^https:\/\//.test(site) || new URL(site).origin !== site || !process.env.DATABASE_URL)
    throw new Error('Set DATABASE_URL and SITE_URL (canonical HTTPS origin without trailing slash)');
  if (process.argv.slice(2).some(arg => arg !== '--publish')) throw new Error('Usage: node scripts/prerender.js [--publish]');
  const publish = process.argv.includes('--publish');
  const put = publish ? createStore() : async () => {};
  if (!put) throw new Error('Missing R2 configuration');
  const started = Date.now();
  // These overrides apply only in this isolated build process. Never send
  // thousands of requests to the deployed service or share its disk cache.
  process.env.CACHE_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-prerender-'));
  process.env.RATE_LIMIT_BROWSE_MAX = '1000000';
  process.env.NODE_ENV = 'production';
  try {
    const app = require('../server');
    app.set('view cache', true);
    const routes = require('../routes');
    const seed = publish ? await liveSlugs(site) : undefined;
    const paths = await routes.publicPaths(seed);
    const verify = async () => verifySlugs(seed, await liveSlugs(site), await routes.slugMap());
    const result = await renderSite(app, paths, put, site, started, publish ? verify : undefined);
    console.log(publish ? 'Published' : 'Dry run', result);
  } finally {
    await fs.rm(process.env.CACHE_DIR, { recursive: true, force: true });
  }
}

if (require.main === module) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

module.exports = { buildSnapshot, renderSite, verifySlugs };
