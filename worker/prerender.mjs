// Route only on the public website hostname. Railway remains authoritative
// for writes, personalised requests, unrecognised URLs and missing snapshots.
const MAX_AGE = 24 * 60 * 60 * 1000;

function eligible(request, url) {
  if (!['GET', 'HEAD'].includes(request.method) || request.headers.has('authorization') ||
      request.headers.has('range')) return false;
  const path = url.pathname.replace(/^\/da(?=\/)/, '');
  if (/^\/(tracker|company)\/[a-z0-9-]+$/.test(path))
    return !url.search || /^\?page=[1-9]\d*$/.test(url.search);
  if (url.search) return false;
  return ['/', '/statistics', '/about', '/companies', '/trackers'].includes(path) ||
    /^\/analysis\/[a-zA-Z0-9.-]+$/.test(path) || url.pathname.startsWith('/assets/') ||
    ['/robots.txt', '/sitemap.xml'].includes(url.pathname);
}

export function createWorker(origin = request => fetch(request)) {
  let manifest, refreshAt = 0;
  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      const path = url.pathname + url.search;
      if (!eligible(request, url)) return origin(request);

      try {
        const bucket = env.PAGES;
        if (Date.now() >= refreshAt) {
          const object = await bucket.get('current.json');
          if (!object) return origin(request);
          manifest = await object.json();
          refreshAt = Date.now() + 30000;
        }
        const snapshot = manifest;
        const entry = snapshot.pages[path];
        if (!entry || snapshot.site !== url.origin || !Number.isFinite(snapshot.started) ||
            Date.now() - snapshot.started >= MAX_AGE) return origin(request);

        // A report upload or manual requeue can race a rebuild. A marker
        // written since the build began wins even after the manifest switches.
        const report = url.pathname.match(/^\/(?:da\/)?analysis\/([^/]+)$/);
        if (!path.startsWith('/assets/')) {
          const markers = ['dirty/all'];
          if (report) markers.push('dirty/report/' + report[1].toLowerCase());
          else if (!/^\/(?:da\/)?(?:tracker|company)\//.test(path)) markers.push('dirty/summary');
          const changes = await Promise.all(markers.map(key => bucket.head(key)));
          if (changes.some(change => change && change.uploaded.getTime() >= snapshot.started - 60000))
            return origin(request);
        }

        const [part, offset, length, header] = entry;
        const object = await bucket.get('snapshots/' + snapshot.generation + '/' + part, {
          range: { offset, length }
        });
        if (!object) return origin(request);
        if (object.range?.offset !== offset || object.range?.length !== length) {
          await object.body.cancel();
          return origin(request);
        }
        const headers = new Headers(snapshot.headers[header]);
        headers.set('X-TrackerControl-Source', 'prerender');
        if (request.method === 'HEAD') await object.body.cancel();
        return new Response(request.method === 'HEAD' ? null : object.body, { headers });
      } catch {
        console.error('Snapshot read failed, falling back to origin');
        return origin(request);
      }
    }
  };
}

export default createWorker();
