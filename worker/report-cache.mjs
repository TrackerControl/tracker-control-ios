// The same generation covers both languages. Invalidation advances the R2
// version, so even a late write from an older request is unreachable.
const MAX_AGE = 6 * 60 * 60;
const MAX_BYTES = 2 * 1024 * 1024;
const SAFE_HEADERS = [
  'content-type', 'cache-control', 'content-security-policy', 'referrer-policy',
  'strict-transport-security', 'cross-origin-opener-policy', 'cross-origin-resource-policy',
  'origin-agent-cluster', 'x-content-type-options', 'x-frame-options', 'x-dns-prefetch-control',
  'x-download-options', 'x-permitted-cross-domain-policies', 'x-xss-protection', 'x-robots-tag'
];

function report(request) {
  const url = new URL(request.url);
  if (!['GET', 'HEAD'].includes(request.method) || url.protocol !== 'https:' ||
      url.host !== 'ios.trackercontrol.org' || url.search ||
      ['authorization', 'cookie', 'range', 'if-none-match', 'if-modified-since'].some(h => request.headers.has(h))) return null;
  const match = url.pathname.match(/^\/(da\/)?analysis\/([a-zA-Z0-9][a-zA-Z0-9.-]{0,254})$/);
  if (!match || match[2].endsWith('.')) return null;
  return { id: match[2].toLowerCase(), path: url.pathname };
}

function cacheable(response) {
  const h = response.headers;
  return response.status === 200 && h.get('x-report-cache') === 'public-v1' &&
    h.get('content-type')?.startsWith('text/html') && !h.has('set-cookie') &&
    h.get('cache-control') === 'public, max-age=300, s-maxage=604800' &&
    (!h.has('vary') || h.get('vary').toLowerCase() === 'accept-encoding');
}

async function store(bucket, key, response) {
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
  await bucket.put(key, JSON.stringify({ headers, html: await new Blob(chunks).text() }));
}

export function createWorker(origin = (request, init) => fetch(request, init)) {
  return {
    async fetch(request, env, ctx) {
      const target = report(request);
      if (!target) return origin(request);

      const bucket = env.REPORTS;
      let key;
      try {
        const marker = await bucket.head('versions/' + target.id);
        key = 'reports/v1/' + (marker?.version || 'initial') + target.path;
        const object = await bucket.get(key);
        if (object) {
          const age = Math.max(0, Math.floor((Date.now() - object.uploaded.getTime()) / 1000));
          if (age < MAX_AGE) {
            const { headers, html } = await object.json();
            if (typeof html !== 'string' || !html) throw new Error('Invalid cached report');
            const out = new Headers(headers);
            out.set('X-TrackerControl-Source', 'r2');
            out.set('Cache-Control', 'public, max-age=' + Math.min(300, MAX_AGE - age));
            return new Response(request.method === 'HEAD' ? null : html, { headers: out });
          }
          await object.body?.cancel();
        }
      } catch {
        console.warn('Report cache read failed');
        return origin(request, { cache: 'no-store' });
      }

      // Never refill from a previous CDN generation. Return the response
      // immediately and persist only explicitly approved, complete HTML.
      const response = await origin(request, { cache: 'no-store', redirect: 'manual' });
      if (request.method === 'GET' && response.body && cacheable(response)) {
        ctx.waitUntil(store(bucket, key, response.clone()).catch(() => console.warn('Report cache write failed')));
      }
      return response;
    }
  };
}

export default createWorker();
