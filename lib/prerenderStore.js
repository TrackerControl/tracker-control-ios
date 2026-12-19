'use strict';

// R2's REST API is suitable for a handful of bulk uploads per build. Keep
// its bucket-scoped token separate from the zone's cache purge credential.
function createStore(env = process.env, send = fetch) {
  const { CLOUDFLARE_ACCOUNT_ID: account, PRERENDER_BUCKET: bucket, PRERENDER_TOKEN: token } = env;
  if (!bucket && !token && env.PRERENDER_ENABLED !== 'true') return null;
  if (!/^[a-f0-9]{32}$/i.test(account || '') || !/^[a-z0-9-]{3,63}$/.test(bucket || '') || !token)
    throw new Error('Configure CLOUDFLARE_ACCOUNT_ID, PRERENDER_BUCKET and PRERENDER_TOKEN together');

  const base = `https://api.cloudflare.com/client/v4/accounts/${account}/r2/buckets/${bucket}/objects/`;
  return async function put(key, body, timeout = 60000) {
    const response = await send(base + key.split('/').map(encodeURIComponent).join('/'), {
      method: 'PUT', redirect: 'error', body,
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/octet-stream' },
      signal: AbortSignal.timeout(timeout)
    });
    if (!response.ok || !(await response.json()).success)
      throw new Error('R2 upload failed (HTTP ' + response.status + ')');
  };
}

// A cache purge alone would let the Worker serve the previous report again.
// R2 supplies the marker timestamp. Keep markers across concurrent builds.
async function invalidateSnapshots(urls, options = {}) {
  try {
    const put = createStore(options.env, options.fetch);
    if (!put) return true;
    const ids = new Set();
    for (const url of urls) {
      const match = new URL(url).pathname.match(/^\/(?:da\/)?analysis\/([a-zA-Z0-9.-]+)$/);
      if (match) ids.add(match[1].toLowerCase());
    }
    if (!ids.size) return true;
    // Bound the cost of administrative bulk refetches.
    const keys = ids.size > 10 ? ['dirty/all'] : ['dirty/summary', ...Array.from(ids, id => 'dirty/report/' + id)];
    await Promise.all(keys.map(async key => {
      try {
        await put(key, '1', 3000);
      } catch {
        await put(key, '1', 3000);
      }
    }));
    return true;
  } catch (error) {
    console.error('Snapshot invalidation failed:', error.message);
    return false;
  }
}

module.exports = { createStore, invalidateSnapshots };
