// Stable object keys bound storage to one copy per page. Check generations
// on every read so a fill racing invalidation cannot resurrect stale content.
const MAX_BYTES = 2 * 1024 * 1024;
const SAFE_HEADERS = [
  'content-type', 'cache-control', 'content-security-policy', 'referrer-policy',
  'strict-transport-security', 'cross-origin-opener-policy', 'cross-origin-resource-policy',
  'origin-agent-cluster', 'x-content-type-options', 'x-frame-options', 'x-dns-prefetch-control',
  'x-download-options', 'x-permitted-cross-domain-policies', 'x-xss-protection', 'x-robots-tag'
];

function targetFor(request) {
  const url = new URL(request.url);
  if (!['GET', 'HEAD'].includes(request.method) || url.origin !== 'https://ios.trackercontrol.org' ||
      ['authorization', 'cookie', 'range', 'if-none-match', 'if-modified-since'].some(h => request.headers.has(h))) return null;
  const path = url.pathname;
  if (/^\/(tracker|company)\/[a-z0-9-]+$/.test(path)) {
    if (url.search && !/^\?page=[1-9]\d{0,3}$/.test(url.search)) return null;
    return { key: 'pages' + path + url.search, group: 'summary' };
  }
  if (url.search) return null;
  const match = path.match(/^\/analysis\/([a-zA-Z0-9][a-zA-Z0-9.-]{0,254})$/);
  if (match && !match[1].endsWith('.')) return { key: 'pages' + path, group: 'app-' + match[1].toLowerCase() };
  if (['/', '/statistics', '/trackers', '/companies', '/sitemap.xml'].includes(path))
    return { key: 'pages' + path, group: 'summary' };
  if (['/about', '/robots.txt'].includes(path) || path.startsWith('/assets/'))
    return { key: 'pages' + path };
  return null;
}

function cacheable(response, deployment) {
  const h = response.headers;
  return response.status === 200 && h.get('x-report-cache') === deployment &&
    !h.has('set-cookie') && /^public, max-age=\d+, (s-maxage=\d+|immutable)$/.test(h.get('cache-control')) &&
    (!h.has('vary') || h.get('vary').toLowerCase() === 'accept-encoding');
}

async function store(bucket, key, response, generation) {
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      void reader.cancel();
      return;
    }
    chunks.push(value);
  }
  if (!size) return;
  const headers = SAFE_HEADERS.filter(h => response.headers.has(h)).map(h => [h, response.headers.get(h)]);
  await bucket.put(key, await new Blob(chunks).arrayBuffer(), {
    customMetadata: { generation, headers: JSON.stringify(headers) }
  });
}

export function createWorker(origin = (request, init) => fetch(request, init)) {
  return {
    async fetch(request, env, ctx) {
      const target = targetFor(request);
      if (!target) return origin(request);
      const bucket = env.REPORTS;
      let deployment, generation;
      try {
        const [release, marker, object] = await Promise.all([
          bucket.get('versions/deployment'),
          target.group && bucket.head('versions/' + target.group),
          bucket.get(target.key)
        ]);
        if (!release) return origin(request, { cache: 'no-store' });
        deployment = await release.text();
        generation = release.version + ':' + (marker?.version || 'initial');
        if (object?.customMetadata?.generation === generation) {
          const headers = new Headers(JSON.parse(object.customMetadata.headers));
          headers.set('X-TrackerControl-Source', 'r2');
          if (request.method === 'HEAD') await object.body.cancel();
          return new Response(request.method === 'HEAD' ? null : object.body, { headers });
        }
        await object?.body.cancel();
      } catch {
        console.warn('R2 read failed');
        return origin(request, { cache: 'no-store' });
      }

      const response = await origin(request, { cache: 'no-store', redirect: 'manual' });
      if (request.method === 'GET' && response.body && cacheable(response, deployment)) {
        ctx.waitUntil(store(bucket, target.key, response.clone(), generation).catch(() => console.warn('R2 write failed')));
      }
      return response;
    }
  };
}

export default createWorker();
