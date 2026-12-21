'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { purgeAfterAnalysis } = require('../lib/cloudflarePurge');
const { configuration } = require('../lib/reportCache');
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
      return row && { ...row, json: async () => JSON.parse(row.data) };
    },
    async put(key, data) { records.set(key, { data, uploaded: new Date(), version: String(++version) }); }
  };
  const worker = createWorker((req, opts) => {
    calls.push({ req, opts });
    return origin ? origin(req) : report('response ' + calls.length);
  });
  const read = (url = path, opts = {}) => worker.fetch(new Request(site + url, opts),
    { REPORTS: bucket }, { waitUntil: p => pending.push(p) });
  return { records, bucket, read, calls, flush: () => Promise.all(pending) };
}

test('cache fills only on demand, serves GET and HEAD and refreshes after six hours', async () => {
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
  records.values().next().value.uploaded = new Date(Date.now() - 21600000);
  assert.equal(await (await read()).text(), 'response 2');
  await flush();
});

test('one marker retires both locales even when an old fill finishes after invalidation', async () => {
  const { read, bucket, flush, calls } = await setup();
  const put = bucket.put;
  const gate = Promise.withResolvers();
  bucket.put = async (...args) => { await gate.promise; return put(...args); };
  await (await read()).text();
  await (await read('/da' + path)).text();
  const writes = [];
  assert.equal(await purgeAfterAnalysis(site, 'COM.EXAMPLE', {
    env, token: 'zone', zoneId: 'test', fetch: async (url, init) => {
      writes.push(init.method);
      if (init.method === 'PUT') {
        assert.equal(init.headers.authorization, 'Bearer test');
        await put(url.split('/objects/')[1], init.body);
      }
      return Response.json({ success: true });
    }
  }), true);
  assert.deepEqual(writes, ['PUT', 'POST']);
  gate.resolve();
  await flush();
  assert.equal(await (await read()).text(), 'response 3');
  assert.equal(await (await read('/da' + path)).text(), 'response 4');
  await flush();
  assert.equal(await (await read()).text(), 'response 3');
  assert.equal(calls.length, 4);
});

test('bypass all other routes, writes, variants and sensitive requests', async () => {
  const { read, calls, bucket } = await setup();
  bucket.head = () => assert.fail('Unexpected R2 access');
  for (const url of ['/search', '/uploadAnalysis', '/reportAnalysisFailure', '/healthz', '/request/x',
    '/tracker/abc', '/analysis/a/b', path + '?page=1', '/analysis/%61']) await read(url);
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
    assert.equal(records.size, 0);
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
  assert.equal(attempts, 4);
  assert.equal(console.error.mock.callCount(), 1);
});
