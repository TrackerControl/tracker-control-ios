'use strict';

const fs = require('node:fs');
const { checkServerIdentity } = require('node:tls');
const { X509Certificate } = require('node:crypto');
const { Client } = require('pg');
const { isValidAppId } = require('../lib/appId');

// Never inherit the website's owner connection or let URL options override TLS.
// Read the database password from disk. The shell passes only the file paths.
function connectionOptions(file, caFile, certFile) {
  const url = new URL(fs.readFileSync(file, 'utf8').trim());
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.search || url.hash ||
      !url.hostname || !url.username || !url.password || url.pathname.length < 2) {
    throw new Error('Invalid analyser database URL');
  }
  const ssl = {
    rejectUnauthorized: true,
    // pg wraps an existing socket and omits SNI for IP literals. Always
    // verify the configured target, even when TLS defaults to localhost.
    checkServerIdentity: (_host, cert) => checkServerIdentity(url.hostname, cert)
  };
  if (caFile) ssl.ca = fs.readFileSync(caFile);
  if (certFile) {
    // Railway's proxy may serve a cluster-specific certificate for localhost.
    // Still require a valid chain, then verify the exact leaf instead of DNS.
    if (!caFile) throw new Error('A pinned database certificate requires a private CA');
    const pinned = new X509Certificate(fs.readFileSync(certFile));
    ssl.checkServerIdentity = (_host, cert) => {
      if (!pinned.raw.equals(cert.raw)) return new Error('Unexpected database certificate');
    };
  }
  return {
    host: url.hostname, port: Number(url.port || 5432),
    database: decodeURIComponent(url.pathname.slice(1)),
    user: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
    ssl,
    connectionTimeoutMillis: 15000, query_timeout: 30000, keepAlive: true,
    application_name: 'tracker-control-ios-analyser'
  };
}

// A wake only means "check again". Return to Bash to recheck download limits
// before claiming. LISTEN commits before the claim so no enqueue can slip
// between an empty result and going to sleep.
async function claimOrWait(client, { waitMs = 15 * 60 * 1000, heartbeatOnly = false } = {}) {
  let wake;
  const event = new Promise(resolve => { wake = resolve; });
  const disconnected = () => wake('disconnect');
  client.on('error', disconnected);
  client.on('end', disconnected);
  client.on('notification', msg => {
    if (msg.channel === 'analysis_queued') wake('queue');
  });
  let timer;
  try {
    await client.connect();
    if (!heartbeatOnly && waitMs) await client.query('LISTEN analysis_queued');
    await client.query('SELECT public.analyser_check_in()');
    if (heartbeatOnly) return null;
    const { rows } = await client.query('SELECT * FROM public.claim_next_analysis()');
    if (rows.length) return rows[0];
    if (waitMs) {
      timer = setTimeout(() => wake('timeout'), waitMs);
      if (await event === 'disconnect') throw new Error('Listener disconnected');
    }
    return null;
  } finally {
    clearTimeout(timer);
    await client.end();
  }
}

async function main() {
  const options = connectionOptions(
    process.env.ANALYSER_DATABASE_URL_FILE,
    process.env.ANALYSER_DATABASE_CA_FILE,
    process.env.ANALYSER_DATABASE_CERT_FILE
  );
  const row = await claimOrWait(new Client(options), {
    waitMs: process.env.RUN_ONCE === '1' ? 0 : undefined,
    heartbeatOnly: process.argv[2] === '--heartbeat'
  });
  if (!row) return;
  if (!isValidAppId(row.appid) || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(row.analysis_claim_token)) {
    throw new Error('Invalid assignment');
  }
  process.stdout.write(row.appid + ' ' + row.analysis_claim_token);
}

if (require.main === module) {
  main().catch(error => {
    // Connection errors can contain credentials. Only log a diagnostic code.
    console.error('PostgreSQL queue unavailable:', error.code || error.name);
    process.exitCode = 1;
  });
}

module.exports = { claimOrWait, connectionOptions };
