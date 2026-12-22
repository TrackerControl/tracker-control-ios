'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { randomUUID } = require('node:crypto');

function configuration(env = process.env) {
  const { CLOUDFLARE_ACCOUNT_ID: account, REPORT_CACHE_BUCKET: bucket, REPORT_CACHE_TOKEN: token } = env;
  if (!bucket && !token) return null;
  if (!/^[a-f0-9]{32}$/i.test(account || '') || !/^[a-z0-9-]{3,63}$/.test(bucket || '') || !token)
    throw new Error('Configure CLOUDFLARE_ACCOUNT_ID, REPORT_CACHE_BUCKET and REPORT_CACHE_TOKEN together');
  return { base: `https://api.cloudflare.com/client/v4/accounts/${account}/r2/buckets/${bucket}/objects/versions/`, token };
}

async function marker(config, key, body, send) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const response = await send(config.base + key, {
        method: body ? 'PUT' : 'GET', redirect: 'error', body,
        headers: { authorization: 'Bearer ' + config.token, 'content-type': 'application/octet-stream' },
        signal: AbortSignal.timeout(3000)
      });
      if (!body && response.status === 404) return null;
      if (!body && response.ok) return await response.text();
      if (body && response.ok && (await response.json()).success) return true;
    } catch { /* Retry without logging credentials or response bodies. */ }
    if (attempt < 3) await delay(200 * 2 ** attempt);
  }
  throw new Error('R2 marker failed after four attempts: ' + key);
}

// Railway reuses its deployment ID across sleep/wake cycles. Never rotate
// the marker just because the web process has restarted.
async function syncDeployment(env = process.env, send = fetch, purge = async () => {}) {
  const config = configuration(env);
  if (!config) return;
  const id = env.RAILWAY_DEPLOYMENT_ID;
  if (!id) throw new Error('RAILWAY_DEPLOYMENT_ID is required for R2 caching');
  if (await marker(config, 'deployment', undefined, send) === id) return;
  await purge(env, send);
  await marker(config, 'deployment', id, send);
}

async function invalidateReports(urls, options = {}) {
  const config = configuration(options.env);
  if (!config) return true;
  const keys = new Set();
  for (const url of urls) {
    const match = new URL(url).pathname.match(/^\/(?:da\/)?analysis\/([a-zA-Z0-9.-]+)$/);
    if (match) keys.add('app-' + match[1].toLowerCase());
  }
  if (!keys.size) return true;
  // Lookup pages display the corpus size, percentages and latest analysis
  // date. They depend on the same data as the homepage and directories.
  keys.add('summary');
  const pending = Array.from(keys);
  let ok = true;
  while (pending.length) {
    const results = await Promise.allSettled(pending.splice(0, 5).map(key =>
      marker(config, key, randomUUID(), options.fetch || fetch)));
    for (const result of results) {
      if (result.status === 'rejected') {
        console.error(result.reason.message);
        ok = false;
      }
    }
  }
  return ok;
}

module.exports = { configuration, invalidateReports, syncDeployment };
