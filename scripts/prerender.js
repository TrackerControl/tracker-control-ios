#!/usr/bin/env node
'use strict';

const { once } = require('node:events');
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

// Store complete responses back-to-back. The Worker reads one byte range per
// request. No per-page upload or filesystem path derived from a bundle ID.
async function buildSnapshot({ paths, render, put, site, started, partSize = PART_SIZE }) {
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
    const response = await render(pathname);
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
  const manifest = { generation, site, started, headers: headers.map(h => JSON.parse(h)), pages };
  // Switch readers only after all referenced objects have been uploaded.
  await put('current.json', JSON.stringify(manifest));
  return { generation, count, skipped, parts: part };
}

async function renderSite(app, paths, put, site, started) {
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
    return await buildSnapshot({ paths: [...assets, ...paths], render, put, site, started });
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
    const paths = await require('../routes').publicPaths();
    const result = await renderSite(app, paths, put, site, started);
    console.log(publish ? 'Published' : 'Dry run', result);
  } finally {
    await fs.rm(process.env.CACHE_DIR, { recursive: true, force: true });
  }
}

if (require.main === module) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

module.exports = { buildSnapshot, renderSite };
