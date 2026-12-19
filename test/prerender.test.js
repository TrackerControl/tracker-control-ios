'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { buildSnapshot, renderSite, verifySlugs } = require('../scripts/prerender');
const { createStore, invalidateSnapshots } = require('../lib/prerenderStore');

const site = 'https://example.test';
const started = Date.now() - 120000;
const config = { CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), PRERENDER_BUCKET: 'test-pages', PRERENDER_TOKEN: 'unit-test' };

function storage() {
  const data = new Map();
  return {
    data,
    async put(key, body) { data.set(key, Buffer.from(body)); },
    async head(key) { return data.has(key) ? { uploaded: new Date() } : null; },
    async get(key, options) {
      if (!data.has(key)) return null;
      if (!options) return { size: data.get(key).length, json: async () => JSON.parse(data.get(key)) };
      const { offset, length } = options.range;
      return { body: new Response(data.get(key).subarray(offset, offset + length)).body, range: options.range };
    }
  };
}

async function edge(bucket) {
  const { createWorker } = await import('../worker/prerender.mjs');
  const worker = createWorker(async () => new Response('origin', { status: 418 }));
  return (url, opts) => worker.fetch(new Request(site + url, opts), { PAGES: bucket });
}

const page = body => new Response(body, { headers: { 'cache-control': 'public, max-age=300' } });

test('render real English and Danish views and serve byte ranges, including versioned assets', async t => {
  process.env.SITE_URL = site;
  process.env.CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-pages-'));
  t.after(() => fs.rmSync(process.env.CACHE_DIR, { recursive: true, force: true }));
  process.env.CLOUDFLARE_ORIGIN_SECRET = 'test-secret';
  const apps = require('../models/Apps');
  const row = {
    appid: 'com.example.test', status: 'analysed', analysed: new Date(),
    details: { title: 'Én app 🐾', version: '1.0', reviews: 42, primaryGenre: 'Games' },
    analysis: { success: true, trackers: { 'Google Firebase Analytics': {} } }
  };
  t.mock.method(apps, 'getSiteDataSignature', async () => ({ appCount: 1 }));
  t.mock.method(apps, 'getAllApps', async () => [row]);
  t.mock.method(apps, 'findApp', async () => ({ ...row }));
  const app = require('../server');
  const routes = require('../routes');
  const paths = await routes.publicPaths({ trackerSlugs: { 'google firebase analytics': 'historical-slug' } });
  assert.equal((await routes.slugMap()).trackerSlugs['google firebase analytics'], 'historical-slug');
  const bucket = storage();
  const result = await renderSite(app, paths, bucket.put, site, started);
  assert.equal(result.count, paths.length + app.locals.versionedFiles.length);
  const read = await edge(bucket);
  for (const url of ['/', '/da/', '/statistics', '/company/alphabet', '/robots.txt', '/sitemap.xml',
    '/da/tracker/historical-slug', '/analysis/com.example.test', '/da/analysis/com.example.test']) {
    const response = await read(url);
    assert.equal(response.status, 200, url);
    assert.equal(response.headers.get('x-trackercontrol-source'), 'prerender');
    assert.ok(response.headers.has('content-security-policy'));
    assert.equal(response.headers.has('set-cookie'), false);
    const body = await response.text();
    if (url.startsWith('/da')) assert.match(body, /lang="da-DK"/);
    if (url.includes('/analysis/')) assert.match(body, /Én app 🐾/);
  }
  const image = await read(app.locals.assetPrefix + '/images/trackercontrol.png');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), fs.readFileSync('public/images/trackercontrol.png'));
  assert.equal(await (await read('/about', { method: 'HEAD' })).text(), '');
  for (const url of ['/analysis/com.unknown', '/analysis/com.example.test?x=1', '/search', '/request/id',
    '/healthz', '/uploadAnalysis', '/reportAnalysisFailure', '/current.json']) assert.equal((await read(url)).status, 418);
  for (const opts of [{ method: 'POST' }, { headers: { authorization: 'Bearer test' } }, { headers: { range: 'bytes=0-5' } }])
    assert.equal((await read('/analysis/com.example.test', opts)).status, 418);

  const put = createStore(config, async (url, options) => {
    assert.equal(options.headers.authorization, 'Bearer unit-test');
    assert.equal(options.method, 'PUT');
    await bucket.put(url.split('/objects/')[1], options.body);
    return Response.json({ success: true });
  });
  await put('dirty/report/com.example.test', '1');
  assert.equal((await read('/da/analysis/com.example.test')).status, 418);
  assert.equal((await read('/analysis/com.example.test')).status, 418);
  assert.equal((await read('/')).status, 200);
  await put('dirty/summary', '1');
  assert.equal((await read('/')).status, 418);
  assert.equal((await read('/company/alphabet')).status, 200);
  await put('dirty/all', '1');
  assert.equal((await read('/company/alphabet')).status, 418);
});

test('skip pending pages, preserve pagination and never publish partial generations', async () => {
  const bucket = storage();
  const options = {
    site, started, partSize: 24, put: bucket.put, paths: ['/analysis/ready', '/analysis/pending', '/tracker/abc?page=2'],
    render: async p => p.endsWith('pending') ? new Response('wait', { headers: { 'cache-control': 'no-store' } }) : page(p)
  };
  const result = await buildSnapshot(options);
  assert.equal(result.skipped, 1);
  assert.equal(result.parts, 2);
  const manifest = bucket.data.get('current.json');
  for (const response of [new Response('error', { status: 503 }), new Response('private', {
    headers: { 'cache-control': 'public, max-age=300', 'set-cookie': 'test=1' }
  })]) {
    await assert.rejects(buildSnapshot({ ...options, render: async () => response }), /Unpublishable/);
  }
  await assert.rejects(buildSnapshot({ ...options, put: async key => {
    if (key.endsWith('/1')) throw new Error('upload interrupted');
  }}), /interrupted/);
  assert.equal(bucket.data.get('current.json'), manifest);
  const read = await edge(bucket);
  assert.equal(await (await read('/tracker/abc?page=2')).text(), '/tracker/abc?page=2');
  assert.equal((await read('/analysis/pending')).status, 418);
  bucket.data.delete('snapshots/' + result.generation + '/0');
  assert.equal((await read('/analysis/ready')).status, 418);
  await buildSnapshot({ ...options, started: Date.now() - 86400001 });
  assert.equal((await (await edge(bucket))('/analysis/ready')).status, 418);
});

test('invalidation marks both locales and summaries, bounding bulk writes', async () => {
  const keys = [];
  const send = async url => {
    keys.push(url.split('/objects/')[1]);
    return Response.json({ success: true });
  };
  const { purgeUrls } = require('../lib/cloudflarePurge');
  const opts = { env: config, fetch: send, token: '' };
  await purgeUrls([site + '/analysis/com.Example', site + '/da/analysis/com.Example'], opts);
  assert.deepEqual(keys, ['dirty/summary', 'dirty/report/com.example']);
  await invalidateSnapshots(Array.from({ length: 11 }, (_, i) => site + '/analysis/app' + i), opts);
  assert.equal(keys.at(-1), 'dirty/all');
  await assert.rejects(createStore(config, async () => Response.json({ success: false }))('current.json', 'test'), /upload failed/);
});

test('retry degraded views and reject a changed slug map before switching generations', async () => {
  const bucket = storage();
  const seed = { trackerSlugs: { a: 'a', b: 'a-2' } };
  const changed = { trackerSlugs: { b: 'a', a: 'a-2' } };
  const options = { site, started, paths: ['/', '/analysis/ok'], put: bucket.put };
  let attempts = 0;
  await buildSnapshot({ ...options, render: async () => {
    if (++attempts === 1) return new Response('partial', { headers: { 'cache-control': 'no-store' } });
    return page('ready');
  }});
  assert.equal(attempts, 3);
  const current = bucket.data.get('current.json');
  for (const [live, local] of [[seed, changed], [changed, seed]]) {
    await assert.rejects(buildSnapshot({ ...options, render: async () => page('new'),
      verify: () => verifySlugs(seed, live, local) }), /slug assignments/);
    assert.equal(bucket.data.get('current.json'), current);
  }
});

test('large builds bound index sizes and simultaneous cold reads share each lookup', async () => {
  const bucket = storage();
  const paths = Array.from({ length: 3000 }, (_, i) => '/analysis/com.example.' + i);
  await buildSnapshot({ site, started, paths, render: async p => page(p), put: bucket.put });
  const shards = [...bucket.data].filter(([key]) => key.includes('/index-'));
  assert.ok(shards.length > 1);
  assert.ok(shards.every(([, data]) => data.length <= 65536));
  const reads = [];
  const original = bucket.get;
  bucket.get = async (key, options) => {
    if (!options) reads.push(key);
    return original(key, options);
  };
  const read = await edge(bucket);
  const responses = await Promise.all(Array.from({ length: 8 }, () => read(paths[0])));
  for (const response of responses) assert.equal(await response.text(), paths[0]);
  assert.equal(reads.length, 2);
  for (const [, data] of shards) {
    const key = Object.keys(JSON.parse(data))[0];
    assert.equal(await (await read(key)).text(), key);
  }
});

test('enabled sites require credentials and report persistent marker failures even after CDN success', async t => {
  assert.throws(() => createStore({ PRERENDER_ENABLED: 'true' }), /Configure/);
  const { purgeUrls } = require('../lib/cloudflarePurge');
  t.mock.method(console, 'error', () => {});
  let attempts = 0;
  const opts = { env: config, token: 'test', zoneId: 'test', fetch: async url => {
    if (url.includes('dirty/report/') && ++attempts !== 2) throw new Error('marker failed');
    return Response.json({ success: true });
  }};
  assert.equal(await purgeUrls([site + '/analysis/com.test'], opts), true);
  assert.equal(attempts, 2);
  assert.equal(await purgeUrls([site + '/analysis/com.test'], opts), false);
  assert.equal(attempts, 4);
});

test('Worker routes exclude uploads, search, request and health endpoints', () => {
  const { routes } = JSON.parse(fs.readFileSync('worker/wrangler.jsonc'));
  for (const path of ['/uploadAnalysis', '/reportAnalysisFailure', '/search', '/da/search',
    '/request/app', '/da/request/app', '/healthz', '/prerender-slugs']) {
    const url = 'ios.trackercontrol.org' + path;
    assert.equal(routes.some(({ pattern }) => pattern.endsWith('*')
      ? url.startsWith(pattern.slice(0, -1)) : url === pattern), false, path);
  }
});
