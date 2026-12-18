const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { test } = require('node:test');
const { Client } = require('pg');
const { claimOrWait, connectionOptions } = require('../analyser/postgresQueue');
const { claimAnalysis, syncAnalyserPolicy } = require('../lib/claimAnalysis');

class Stub extends EventEmitter {
  calls = [];
  async connect() {}
  async end() { this.closed = true; }
  async query(sql) {
    this.calls.push(sql);
    if (sql.includes('claim_next')) this.emit('checking');
    return { rows: [] };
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
    assert.ok(client.calls.includes('SELECT public.analyser_check_in()'));
  }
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
  const role = 'queue_test_pi_' + process.pid;
  await db.query('CREATE ROLE ' + role + ' NOLOGIN');
  await db.query('GRANT EXECUTE ON FUNCTION public.claim_next_analysis(), public.analyser_check_in() TO ' + role);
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
    'SELECT * FROM claim_analysis(1,1,1,NULL)']) {
    await assert.rejects(limited.query(sql), { code: '42501' });
  }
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
  assert.equal((await db.query('SELECT 1 FROM analyser_heartbeat')).rowCount, 1);
  await db.query("INSERT INTO apps (appid,details) VALUES ('com.example.one','{}')");
  assert.equal((await notified)[0].payload, '');
  assert.equal(await waiting, null);
  const claims = await Promise.all([claimOrWait(pi(), { waitMs: 0 }), claimAnalysis(db)]);
  assert.equal(claims.filter(Boolean).length, 1);
  const first = claims.find(Boolean);
  assert.equal(first.appid, 'com.example.one');
  assert.ok(first.analysis_claim_token);
  await db.query("UPDATE apps SET processing_started = now() - interval '1 day'");
  const retry = await claimOrWait(pi(), { waitMs: 0 });
  assert.notEqual(retry.analysis_claim_token, first.analysis_claim_token);
  await db.query("UPDATE apps SET status='failed', failure_retryable=false, analysis_claim_token=NULL");
  assert.equal(await claimOrWait(pi(), { waitMs: 0 }), null);
  await db.query("UPDATE apps SET status='analysed', analysed=now(), analysisversion=987");
  assert.equal(await claimAnalysis(db), null);
  assert.equal(await claimOrWait(pi(), { waitMs: 0 }), null);
  await syncAnalyserPolicy(db);
  assert.equal((await claimOrWait(pi(), { waitMs: 0 })).appid, first.appid);
  await db.query("UPDATE apps SET status='queued', analysis_claim_token=NULL");
  assert.equal((await claimAnalysis(db, 'COM.EXAMPLE.ONE')).appid, first.appid);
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
  assert.equal(opts.ssl.rejectUnauthorized, true);
  assert.equal(opts.ssl.checkServerIdentity('localhost', { subject: { CN: 'localhost' } }).code,
    'ERR_TLS_CERT_ALTNAME_INVALID');
  assert.throws(() => connectionOptions(file, null, cert), /requires a private CA/);
  const { ssl } = connectionOptions(file, cert, cert);
  assert.equal(ssl.rejectUnauthorized, true);
  assert.equal(ssl.checkServerIdentity('proxy.example', new X509Certificate(pem)), undefined);
  assert.match(ssl.checkServerIdentity('proxy.example', { raw: Buffer.from('other') }).message, /Unexpected/);
});

test('heartbeat mode never listens or claims', async () => {
  const client = new Stub();
  assert.equal(await claimOrWait(client, { heartbeatOnly: true }), null);
  assert.deepEqual(client.calls, ['SELECT public.analyser_check_in()']);
  assert.ok(client.closed);
});

test('the throttled shell checks in throughout a pause and isolates the helper environment', t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'tc-pause-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.copyFileSync(path.join(__dirname, '../analyser/processQueue.sh'), dir + '/processQueue.sh');
  fs.writeFileSync(dir + '/.env', [
    'UPLOAD_PASSWORD=test', 'APPLE_PASS=test', 'RUN_ONCE=1',
    'ANALYSER_DATABASE_URL_FILE=/url', 'ANALYSER_DATABASE_CA_FILE=/ca',
    'ANALYSER_DATABASE_CERT_FILE=/cert', 'MAX_DAILY_DOWNLOAD_BYTES=1',
    'CIRCUIT_BREAKER_SLEEP=1801'
  ].join('\n'));
  fs.writeFileSync(dir + '/node', `#!/bin/sh
    if [ -n "$UPLOAD_PASSWORD$APPLE_PASS" ]; then echo leaked >> events; fi
    echo "$* $RUN_ONCE $ANALYSER_DATABASE_URL_FILE $ANALYSER_DATABASE_CA_FILE $ANALYSER_DATABASE_CERT_FILE" >> events
    if [ "$2" = "--heartbeat" ]; then exit 1; fi
  `, { mode: 0o755 });
  fs.writeFileSync(dir + '/sleep', `#!/bin/sh
    echo "sleep $1" >> events
    printf '%s\\n0\\n' "$(date +%Y-%m-%d)" > daily-download-bytes.txt
  `, { mode: 0o755 });
  const result = require('node:child_process').spawnSync('bash', ['-c',
    'printf "%s\\n1\\n" "$(date +%Y-%m-%d)" > daily-download-bytes.txt && bash processQueue.sh'
  ], { cwd: dir, env: { PATH: dir + ':' + process.env.PATH }, timeout: 5000, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const heartbeat = 'postgresQueue.js --heartbeat 1 /url /ca /cert';
  assert.deepEqual(fs.readFileSync(dir + '/events', 'utf8').trim().split('\n'), [
    heartbeat, 'sleep 900', heartbeat, 'sleep 900', heartbeat, 'sleep 1',
    'postgresQueue.js 1 /url /ca /cert'
  ]);
});
