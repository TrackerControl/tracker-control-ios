const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { test } = require('node:test');
const { Client } = require('pg');
const { claimOrWait, connectionOptions } = require('../analyser/postgresQueue');
const { syncAnalyserPolicy } = require('../lib/syncAnalyserPolicy');

class Stub extends EventEmitter {
  calls = [];
  delay = 86400;
  async connect() {}
  async end() { this.closed = true; }
  async query(sql) {
    this.calls.push(sql);
    if (sql.includes('claim_next')) this.emit('checking');
    return { rows: [{ appid: null, wait_seconds: this.delay }] };
  }
}

test('remembers a wake during the empty claim and closes before returning', async () => {
  const client = new Stub();
  client.on('checking', () => client.emit('notification', { channel: 'analysis_queued' }));
  assert.equal(await claimOrWait(client, { waitMs: 60000 }), null);
  assert.equal(client.calls[0], 'LISTEN analysis_queued');
  assert.equal(client.closed, true);
});

test('one shot never waits and periodic checks bound missed notifications', async () => {
  for (const wait of [0, 5]) {
    const client = new Stub();
    assert.equal(await claimOrWait(client, { waitMs: wait }), null);
    assert.equal(client.calls.includes('LISTEN analysis_queued'), Boolean(wait));
  }
});

test('uses an earlier database deadline before the reconnect limit', async t => {
  const client = new Stub();
  client.delay = 73;
  const timeout = t.mock.method(global, 'setTimeout', callback => { callback(); });
  assert.equal(await claimOrWait(client), null);
  assert.equal(timeout.mock.calls[0].arguments[1], 73000);
});

test('a silent listener is recycled after 15 minutes even with a day-long deadline', async t => {
  const client = new Stub();
  const timeout = t.mock.method(global, 'setTimeout', callback => { callback(); });
  assert.equal(await claimOrWait(client), null);
  assert.equal(timeout.mock.calls[0].arguments[1], 900000);
  assert.ok(client.closed);
});

test('connection loss releases the listener for a fresh attempt', async () => {
  const client = new Stub();
  client.on('checking', () => client.emit('error', new Error('dropped')));
  await assert.rejects(claimOrWait(client), /disconnected/);
  assert.equal(client.closed, true);
});

// Use a disposable empty DB only. Never read the production DATABASE_URL.
const url = process.env.QUEUE_TEST_DATABASE_URL;
test('real PostgreSQL migration, restricted role, wake and competing claims', { skip: !url, timeout: 20000 }, async t => {
  const { runMigrations } = require('../scripts/migrate');
  const db = new Client({ connectionString: url });
  await db.connect();
  t.after(() => db.end());
  assert.equal((await db.query("SELECT to_regclass('public.apps') AS existing")).rows[0].existing, null);
  const migrations = require('node:path').join(__dirname, '../migrations');
  await runMigrations(db, migrations);
  assert.equal((await db.query('SELECT * FROM analyser_policy')).rowCount, 0);
  await syncAnalyserPolicy(db);
  await db.query('UPDATE analyser_policy SET wanted_version = 987');
  await runMigrations(db, migrations);
  assert.equal((await db.query('SELECT wanted_version FROM analyser_policy')).rows[0].wanted_version, 987);
  // Exercise the real listing projection against the migrated JSONB columns.
  await db.query('BEGIN');
  try {
    await db.query("INSERT INTO apps (appid, status, analysis) VALUES ('com.report', 'analysed', $1), ('com.legacy', 'analysed', $2)", [
      JSON.stringify({ success: true, trackers: { Example: {} }, raw: 'omit' }), JSON.stringify(['legacy'])
    ]);
    const rows = await require('../models/Apps').getAllApps(db);
    assert.deepEqual(rows.find(r => r.appid === 'com.report').analysis, { success: true, trackers: { Example: {} } });
    assert.deepEqual(rows.find(r => r.appid === 'com.legacy').analysis, ['legacy']);
  } finally {
    await db.query('ROLLBACK');
  }
  const role = 'queue_test_pi_' + process.pid;
  await db.query('CREATE ROLE ' + role + ' NOLOGIN');
  await db.query('GRANT EXECUTE ON FUNCTION public.claim_next_analysis() TO ' + role);
  function pi() {
    const client = new Client({ connectionString: url });
    const connect = client.connect.bind(client);
    client.connect = async () => {
      await connect();
      await client.query('SET ROLE ' + role);
    };
    return client;
  }
  const limited = pi();
  await limited.connect();
  t.after(() => limited.end());
  for (const sql of ['SELECT * FROM apps', 'UPDATE analyser_policy SET stale_days = 0',
    'SELECT * FROM analyser_policy']) {
    await assert.rejects(limited.query(sql), { code: '42501' });
  }
  async function nextDelay() {
    const { rows } = await limited.query('SELECT * FROM public.claim_next_analysis()');
    assert.equal(rows[0].appid, null);
    assert.equal(rows[0].analysis_claim_token, null);
    return rows[0].wait_seconds;
  }
  assert.equal(await nextDelay(), 86400);
  const listener = pi();
  const notified = once(listener, 'notification');
  const query = listener.query.bind(listener);
  listener.query = async sql => {
    const result = await query(sql);
    if (sql.includes('claim_next')) listener.emit('checked');
    return result;
  };
  const checked = once(listener, 'checked');
  const waiting = claimOrWait(listener, { waitMs: 5000 });
  await checked;
  await db.query("INSERT INTO apps (appid,details) VALUES ('com.example.one','{}')");
  assert.equal((await notified)[0].payload, '');
  assert.equal(await waiting, null);
  const claims = await Promise.all([claimOrWait(pi(), { waitMs: 0 }), claimOrWait(pi(), { waitMs: 0 })]);
  assert.equal(claims.filter(Boolean).length, 1);
  const first = claims.find(Boolean);
  assert.equal(first.appid, 'com.example.one');
  assert.ok(first.analysis_claim_token);
  await db.query("UPDATE analyser_policy SET timeout_minutes=10, stale_days=1");
  assert.ok(Math.abs(await nextDelay() - 600) < 5);
  await db.query("UPDATE apps SET processing_started = now() - interval '1 day'");
  const retry = await claimOrWait(pi(), { waitMs: 0 });
  assert.notEqual(retry.analysis_claim_token, first.analysis_claim_token);
  await db.query("UPDATE apps SET status='failed', failure_retryable=false, analysis_claim_token=NULL");
  assert.equal(await claimOrWait(pi(), { waitMs: 0 }), null);
  await db.query("UPDATE apps SET status='analysed', analysed=now(), analysisversion=987");
  assert.equal(await nextDelay(), 86400);
  await db.query("UPDATE apps SET analysed=now() - interval '23 hours'");
  assert.ok(Math.abs(await nextDelay() - 3600) < 5);
  await db.query("UPDATE apps SET status='failed', failure_retryable=true");
  assert.ok(Math.abs(await nextDelay() - 3600) < 5);
  assert.equal(await claimOrWait(pi(), { waitMs: 0 }), null);
  await syncAnalyserPolicy(db);
  assert.equal((await claimOrWait(pi(), { waitMs: 0 })).appid, first.appid);
  await db.query("UPDATE apps SET status='queued', analysis_claim_token=NULL");
  await db.query("INSERT INTO apps (appid,details) VALUES ('com.example.popular', '{\"reviews\": 21}')");
  assert.equal((await claimOrWait(pi(), { waitMs: 0 })).appid, 'com.example.popular');
  assert.equal((await claimOrWait(pi(), { waitMs: 0 })).appid, first.appid);
});

test('database credentials cannot disable TLS and pinning requires the exact leaf and a CA', t => {
  const fs = require('node:fs');
  const { X509Certificate } = require('node:crypto');
  const dir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'tc-pg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = dir + '/url';
  const cert = dir + '/server.crt';
  const pem = require('node:tls').rootCertificates[0];
  fs.writeFileSync(cert, pem);
  const base = 'postgresql://pi:encoded%40password@proxy.example:1234/app';
  fs.writeFileSync(file, base + '?sslmode=disable');
  assert.throws(() => connectionOptions(file), /Invalid analyser/);
  fs.writeFileSync(file, base);
  const opts = connectionOptions(file);
  assert.equal(opts.password, 'encoded@password');
  assert.equal(opts.keepAlive, true);
  assert.equal(opts.keepAliveInitialDelayMillis, 45000);
  assert.equal(opts.ssl.rejectUnauthorized, true);
  assert.equal(opts.ssl.checkServerIdentity('localhost', { subject: { CN: 'localhost' } }).code,
    'ERR_TLS_CERT_ALTNAME_INVALID');
  assert.throws(() => connectionOptions(file, null, cert), /requires a private CA/);
  const { ssl } = connectionOptions(file, cert, cert);
  assert.equal(ssl.rejectUnauthorized, true);
  assert.equal(ssl.checkServerIdentity('proxy.example', new X509Certificate(pem)), undefined);
  assert.match(ssl.checkServerIdentity('proxy.example', { raw: Buffer.from('other') }).message, /Unexpected/);
});

test('one-shot shell isolates credentials and rejects obsolete flags, missing config and exhausted limits', t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'tc-pause-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.copyFileSync(path.join(__dirname, '../analyser/processQueue.sh'), dir + '/processQueue.sh');
  fs.writeFileSync(dir + '/.env', [
    'UPLOAD_PASSWORD=test', 'APPLE_PASS=test', 'RUN_ONCE=0',
    'ANALYSER_DATABASE_URL_FILE=./url', 'ANALYSER_DATABASE_CA_FILE=/ca',
    'ANALYSER_DATABASE_CERT_FILE=/cert', 'MAX_DAILY_DOWNLOAD_BYTES=1',
    'CIRCUIT_BREAKER_SLEEP=1801'
  ].join('\n'));
  fs.writeFileSync(dir + '/url', 'stub');
  fs.writeFileSync(dir + '/node', `#!/bin/sh
    if [ -n "$UPLOAD_PASSWORD$APPLE_PASS" ]; then echo leaked >> events; fi
    echo "$* $RUN_ONCE $ANALYSER_DATABASE_URL_FILE $ANALYSER_DATABASE_CA_FILE $ANALYSER_DATABASE_CERT_FILE" >> events
  `, { mode: 0o755 });
  const { spawnSync } = require('node:child_process');
  const run = (extra = {}) => spawnSync('bash', ['processQueue.sh'], {
    cwd: dir, env: { PATH: dir + ':' + process.env.PATH, RUN_ONCE: '1', ...extra }, timeout: 5000, encoding: 'utf8'
  });
  assert.match(run({ ONLY_APP_ID: 'com.example.test' }).stderr, /retired/);
  assert.equal(run().status, 0);
  assert.equal(fs.readFileSync(dir + '/events', 'utf8').trim(), 'postgresQueue.js 1 ./url /ca /cert');
  fs.writeFileSync(dir + '/events', '');
  const counter = dir + '/daily-download-bytes.txt';
  fs.writeFileSync(counter, fs.readFileSync(counter, 'utf8').replace(/\n0\n$/, '\n1\n'));
  const capped = run();
  assert.equal(capped.status, 1);
  assert.match(capped.stdout, /Daily download limit reached/);
  fs.unlinkSync(dir + '/url');
  assert.match(run().stderr, /ANALYSER_DATABASE_URL_FILE/);
  assert.equal(fs.readFileSync(dir + '/events', 'utf8'), '');
});
