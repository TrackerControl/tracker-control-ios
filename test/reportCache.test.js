'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { purgeAfterAnalysis, purgeDeployment } = require('../lib/cloudflarePurge');
const { configuration, syncDeployment } = require('../lib/reportCache');
const site = 'https://ios.trackercontrol.org';
const path = '/analysis/com.Example';
const env = { REPORT_CACHE_BUCKET: 'test-reports', REPORT_CACHE_TOKEN: 'test', CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32) };
function report(text, extra = {}) {
  return new Response(text, { headers: {
    'content-type': 'text/html; charset=utf-8', 'x-report-cache': 'public-v1',
    'cache-control': 'public, max-age=300, s-maxage=604800', 'content-security-policy': "default-src 'self'", ...extra
  }});
}

async function setup(origin) {
  const { createWorker } = await import('../worker/report-cache.mjs');
  const records = new Map(), pending = [], calls = [];
  let version = 0;
  const bucket = {
    async head(key) { return records.get(key); },
    async get(key) {
      const row = records.get(key);
      return row && { ...row, text: async () => row.data, body: new Response(row.data).body };
    },
    async put(key, data, opts) { records.set(key, { data, customMetadata: opts?.customMetadata, version: String(++version) }); }
  };
  await bucket.put('versions/deployment', 'public-v1');
  const worker = createWorker((req, opts) => {
    calls.push({ req, opts });
    return origin ? origin(req) : report('response ' + calls.length);
  });
  const read = (url = path, opts = {}) => worker.fetch(new Request(site + url, opts),
    { REPORTS: bucket }, { waitUntil: p => pending.push(p) });
  return { records, bucket, read, calls, flush: () => Promise.all(pending) };
}

test('cache fills only on demand, serves GET and HEAD and retains entries indefinitely', async () => {
  const { read, flush, calls, records } = await setup();
  assert.equal(await (await read()).text(), 'response 1');
  assert.equal(calls[0].opts.cache, 'no-store');
  await flush();
  const hit = await read();
  assert.equal(await hit.text(), 'response 1');
  assert.equal(hit.headers.get('x-trackercontrol-source'), 'r2');
  assert.equal(hit.headers.get('content-security-policy'), "default-src 'self'");
  assert.equal(await (await read(path, { method: 'HEAD' })).text(), '');
  assert.equal(calls.length, 1);
  records.get("pages" + path).uploaded = new Date(0);
  assert.equal(await (await read()).text(), 'response 1');
  await flush();
});

test('report and shared pages rotate together without touching other apps or static pages', async () => {
  const { read, bucket, flush, calls } = await setup();
  const changed = [path, '/', '/statistics', '/trackers', '/companies', '/tracker/abc?page=2', '/company/a', '/sitemap.xml'];
  const unchanged = ['/analysis/other', '/about', '/robots.txt', '/assets/hash/file.js'];
  for (const url of [...changed, ...unchanged]) await (await read(url)).text();
  await flush();
  const put = bucket.put;
  const send = async (url, init) => {
    if (init.method === 'PUT') await put(url.split('/objects/')[1], init.body);
    return Response.json({ success: true });
  };
  assert.equal(await purgeAfterAnalysis(site, 'COM.EXAMPLE', { env, token: 'zone', zoneId: 'test', fetch: send }), true);
  const before = calls.length;
  for (const url of unchanged) assert.equal((await read(url)).headers.get('x-trackercontrol-source'), 'r2');
  assert.equal(calls.length, before);
  for (const url of changed) await (await read(url)).text();
  assert.equal(calls.length, before + changed.length);
  await flush();
});

test('a late fill cannot restore an invalidated response', async () => {
  const { read, bucket, flush } = await setup();
  const put = bucket.put;
  const gate = Promise.withResolvers();
  bucket.put = async (...args) => { await gate.promise; return put(...args); };
  await (await read()).text();
  await put('versions/app-com.example', 'changed');
  gate.resolve();
  await flush();
  assert.equal(await (await read()).text(), 'response 2');
  await flush();
});

test('deploys clear all pages and a cold start preserves the current generation', async () => {
  const { read, bucket, records, flush } = await setup();
  let purges = 0;
  const deploy = id => syncDeployment({
    ...env, SITE_URL: site, CLOUDFLARE_API_TOKEN: 'purge', CLOUDFLARE_ZONE_ID: 'test', RAILWAY_DEPLOYMENT_ID: id
  }, send, purgeDeployment);
  const send = async (_, init) => {
    if (init.method === 'POST') {
      purges++;
      assert.deepEqual(JSON.parse(init.body), { hosts: ['ios.trackercontrol.org'] });
      return Response.json({ success: true });
    }
    if (init.method === 'GET') return new Response(records.get('versions/deployment').data);
    await bucket.put('versions/deployment', init.body);
    return Response.json({ success: true });
  };
  for (const url of [path, '/', '/about']) await (await read(url)).text();
  await flush();
  await deploy('public-v1');
  assert.equal(purges, 0);
  assert.equal((await read()).headers.get('x-trackercontrol-source'), 'r2');
  await deploy('new');
  assert.equal(purges, 1);
  for (const url of [path, '/', '/about']) assert.equal((await read(url)).headers.get('x-trackercontrol-source'), null);
});

test('bypass all other routes, writes, variants and sensitive requests', async () => {
  const { read, calls, bucket } = await setup();
  bucket.head = () => assert.fail('Unexpected R2 access');
  for (const url of ['/search', '/uploadAnalysis', '/reportAnalysisFailure', '/healthz', '/request/x',
    '/da/analysis/com.example', '/analysis/a/b', path + '?page=1', '/analysis/%61']) await read(url);
  for (const opts of [{ method: 'POST' }, { headers: { cookie: 'session=example' } }, { headers: { authorization: 'Bearer test' } },
    { headers: { range: 'bytes=0-8' } }, { headers: { 'if-none-match': 'x' } }]) await read(path, opts);
  assert.ok(calls.every(call => !call.opts));
});

test('never store unmarked, pending, private, oversized, redirected or failed responses', async () => {
  for (const response of [new Response('pending'), report('pending', { 'cache-control': 'no-store' }),
    report('private', { 'set-cookie': 'x=1' }), report('wrong', { vary: 'Cookie' }),
    report('x'.repeat(2097153)), Response.redirect(site, 303), new Response('error', { status: 503 })]) {
    const { read, flush, records } = await setup(() => response);
    assert.equal(await read(), response);
    await flush();
    assert.equal(records.size, 1);
  }
});

test('R2 failures still serve the origin and failed invalidation retries are observable', async t => {
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  assert.throws(() => configuration({ REPORT_CACHE_TOKEN: 'partial' }), /Configure/);
  const { read, bucket, flush } = await setup();
  bucket.put = async () => { throw Error('offline'); };
  assert.equal(await (await read()).text(), 'response 1');
  await flush();
  bucket.get = bucket.put;
  assert.equal(await (await read()).text(), 'response 2');
  let attempts = 0;
  assert.equal(await purgeAfterAnalysis(site, 'com.test', {
    env, token: 'zone', zoneId: 'test', fetch: async (url, init) => {
      if (init.method === 'PUT') { attempts++; throw Error('offline'); }
      return Response.json({ success: true });
    }
  }), false);
  assert.equal(attempts, 8);
  assert.equal(console.error.mock.callCount(), 2);
});
