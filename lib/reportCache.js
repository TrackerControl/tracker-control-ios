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

async function invalidateReports(urls, options = {}) {
  const config = configuration(options.env);
  if (!config) return true;
  const ids = new Set();
  for (const url of urls) {
    const match = new URL(url).pathname.match(/^\/(?:da\/)?analysis\/([a-zA-Z0-9.-]+)$/);
    if (match) ids.add(match[1].toLowerCase());
  }
  const send = options.fetch || fetch;
  let ok = true;
  for (const id of ids) {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const response = await send(config.base + id, {
          method: 'PUT', redirect: 'error', body: randomUUID(),
          headers: { authorization: 'Bearer ' + config.token, 'content-type': 'application/octet-stream' },
          signal: AbortSignal.timeout(3000)
        });
        if (response.ok && (await response.json()).success) break;
      } catch { /* Retry without logging credentials or response bodies. */ }
      if (attempt === 3) {
        console.error('R2 report invalidation failed after four attempts:', id);
        ok = false;
      } else {
        await delay(200 * 2 ** attempt);
      }
    }
  }
  return ok;
}

module.exports = { configuration, invalidateReports };
