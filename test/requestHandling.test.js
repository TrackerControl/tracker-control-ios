'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const Apps = require('../models/Apps');
const store = require('../lib/appStore');

process.env.UPLOAD_PASSWORD = 'test-secret';
process.env.BODY_LIMIT = '2kb';
process.env.PUBLIC_FORM_BODY_LIMIT = '100b';

const app = require('../server');

async function withServer(run) {
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });

  try {
    await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((err) => err ? reject(err) : resolve());
    });
  }
}

test('rejected async route promises reach centralized error middleware', async () => {
  const originalUpload = Apps.updateAnalysis;
  const originalConsoleError = console.error;
  Apps.updateAnalysis = async () => {
    throw new Error('database unavailable');
  };
  console.error = () => {};

  try {
    await withServer(async (base) => {
      const response = await fetch(base + '/uploadAnalysis?appId=com.example.app&analysisVersion=4', {
        method: 'POST',
        headers: { authorization: 'Bearer test-secret', 'content-type': 'application/json',
          'x-analysis-claim-token': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        body: '{}'
      });

      assert.equal(response.status, 500);
      assert.equal(await response.text(), 'Internal server error.');
    });
  } finally {
    Apps.updateAnalysis = originalUpload;
    console.error = originalConsoleError;
  }
});

test('large body parsers are scoped to authenticated analyser endpoints', async () => {
  const originalUpdateAnalysis = Apps.updateAnalysis;
  const originalConsoleLog = console.log;
  const updates = [];
  Apps.updateAnalysis = async (...args) => {
    updates.push(args);
    return 'updated';
  };
  console.log = () => {};

  const jsonPayload = JSON.stringify({ report: 'x'.repeat(250) });
  const textPayload = 'failure log '.repeat(30);
  const oversizedPayload = JSON.stringify({ report: 'x'.repeat(2100) });

  try {
    await withServer(async (base) => {
      const missingResponse = await fetch(`${base}/does-not-exist`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: oversizedPayload
      });
      assert.equal(missingResponse.status, 404);

      const unauthenticatedResponse = await fetch(
        `${base}/uploadAnalysis?appId=com.example.app&analysisVersion=1`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: oversizedPayload
        }
      );
      assert.equal(unauthenticatedResponse.status, 400);

      const publicFormResponse = await fetch(`${base}/analysis/com.example.app`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `confirm=${'x'.repeat(120)}`
      });
      assert.equal(publicFormResponse.status, 413);

      const uploadResponse = await fetch(
        `${base}/uploadAnalysis?appId=com.example.app&analysisVersion=1`,
        {
          method: 'POST',
          headers: {
            authorization: 'Bearer test-secret',
            'content-type': 'application/json',
            'x-analysis-claim-token': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
          },
          body: jsonPayload
        }
      );
      assert.equal(uploadResponse.status, 200);
      assert.deepEqual(await uploadResponse.json(), { ok: true });

      const failureResponse = await fetch(
        `${base}/reportAnalysisFailure?appId=com.example.app&analysisVersion=1`,
        {
          method: 'POST',
          headers: {
            authorization: 'Bearer test-secret',
            'content-type': 'text/plain',
            'x-analysis-claim-token': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
          },
          body: textPayload
        }
      );
      assert.equal(failureResponse.status, 200);
      assert.deepEqual(await failureResponse.json(), { ok: true });

      const oversizedUploadResponse = await fetch(
        `${base}/uploadAnalysis?appId=com.example.app&analysisVersion=1`,
        {
          method: 'POST',
          headers: {
            authorization: 'Bearer test-secret',
            'content-type': 'application/json'
          },
          body: oversizedPayload
        }
      );
      assert.equal(oversizedUploadResponse.status, 413);

      assert.equal(updates.length, 2);
      assert.deepEqual(updates[0].slice(0, 2), [
        'com.example.app',
        JSON.parse(jsonPayload)
      ]);
      assert.equal(updates[1][0], 'com.example.app');
      assert.equal(updates[1][1].logs, textPayload);
    });
  } finally {
    Apps.updateAnalysis = originalUpdateAnalysis;
    console.log = originalConsoleLog;
  }
});

test('search is a GET so a Cloudflare challenge can replay it', async () => {
  const originalSearch = store.search;
  let searchCalled = false;

  store.search = async () => {
    searchCalled = true;
    return [];
  };

  try {
    await withServer(async (base) => {
      const response = await fetch(`${base}/search`, { method: 'POST' });
      assert.equal(response.status, 404);

      const html = await (await fetch(`${base}/`)).text();
      assert.match(html, /action="\/search" method="GET"/);
      assert.doesNotMatch(html, /cf-turnstile/);
    });

    assert.equal(searchCalled, false);
  } finally {
    store.search = originalSearch;
  }
});

test('Danish is paused by default and old links retain their path and query', async () => {
  await withServer(async base => {
    const html = await (await fetch(base + '/about')).text();
    assert.doesNotMatch(html, /language-toggle|hreflang=|href="\/da\//);
    for (const [url, target] of [
      ['/da', '/'], ['/da/?ref=1', '/?ref=1'], ['/da/analysis/com.Example', '/analysis/com.Example'],
      ['/da/search?search=a%20b&x=1', '/search?search=a%20b&x=1'], ['/da/tracker/example?page=2', '/tracker/example?page=2']
    ]) {
      const response = await fetch(base + url, { redirect: 'manual' });
      assert.equal(response.status, 302);
      assert.equal(response.headers.get('location'), target);
      assert.equal(response.headers.get('cache-control'), 'no-store');
    }
    const post = await fetch(base + '/da/analysis/com.test', { method: 'POST', redirect: 'manual' });
    assert.equal(post.status, 307);
    assert.equal(post.headers.get('location'), '/analysis/com.test');
    assert.equal((await fetch(base + '/data', { redirect: 'manual' })).status, 404);
  });
});

test('Danish pages use stable /da URLs when enabled', async t => {
  const previous = app.locals.danishEnabled;
  app.locals.danishEnabled = true;
  t.after(() => { app.locals.danishEnabled = previous; });
  t.mock.method(Apps, 'getSiteDataSignature', async () => ({ appCount: 0 }));
  t.mock.method(Apps, 'getAllApps', async () => []);
  await withServer(async (base) => {
    const english = await fetch(`${base}/`);
    const englishHtml = await english.text();
    assert.equal(english.status, 200);
    assert.match(englishHtml, /<html lang="en-GB">/);
    assert.match(englishHtml, /action="\/search" method="GET"/);
    assert.doesNotMatch(englishHtml, /Et nærmere kig på dine iPhone-apps/);
    assert.equal(english.headers.get('set-cookie'), null);
    assert.doesNotMatch(english.headers.get('vary') || '', /cookie/i);
    assert.doesNotMatch(english.headers.get('cache-control') || '', /private|no-store/i);

    const danish = await fetch(`${base}/da/?from=test`);
    const danishHtml = await danish.text();
    assert.equal(danish.status, 200);
    assert.match(danishHtml, /<html lang="da-DK">/);
    assert.match(danishHtml, /Et nærmere kig på dine iPhone-apps/);
    assert.match(danishHtml, /action="\/da\/search" method="GET"/);
    assert.doesNotMatch(danishHtml, /A closer look at your iPhone apps\./);
    assert.equal(danish.headers.get('set-cookie'), null);
    assert.doesNotMatch(danish.headers.get('vary') || '', /cookie/i);
    assert.doesNotMatch(danish.headers.get('cache-control') || '', /private|no-store/i);

    const queryDoesNotSelectDanish = await fetch(`${base}/?lang=da`);
    const queryHtml = await queryDoesNotSelectDanish.text();
    assert.match(queryHtml, /<html lang="en-GB">/);
    assert.doesNotMatch(queryHtml, /Et nærmere kig på dine iPhone-apps/);

    const preservedQuery = await fetch(`${base}/da/about?from=test`);
    const preservedHtml = await preservedQuery.text();
    assert.match(preservedHtml, /href="\/about\?from=test"/);

    const unsafeAlias = await fetch(`${base}/da/healthz`);
    assert.equal(unsafeAlias.status, 404);
    assert.doesNotMatch(await unsafeAlias.text(), /"ok"\s*:\s*(true|false)/);
  });
});

test('search returns results for a query string', async () => {
  const originalSearch = store.search;
  const originalFindApp = Apps.findApp;
  const originalCacheAppStoreResults = Apps.cacheAppStoreResults;
  let searchInput;
  let cachedResults;

  store.search = async (input) => {
    searchInput = input;
    return [
      {
        appId: 'com.example.known',
        title: 'Known App',
        icon: 'https://example.test/known.png',
        version: '1.0',
        free: true,
      },
      {
        appId: 'com.example.unknown',
        title: 'Unknown App',
        icon: 'https://example.test/unknown.png',
        version: '2.0',
        free: true,
      },
    ];
  };
  Apps.findApp = async (appId) => appId === 'com.example.known'
    ? { appid: appId }
    : null;
  Apps.cacheAppStoreResults = async (results) => {
    cachedResults = results;
  };

  try {
    await withServer(async (base) => {
      const response = await fetch(`${base}/search?search=test`);

      assert.equal(response.status, 200);
      const html = await response.text();
      assert.match(html, /href="\/analysis\/com\.example\.known"/);
      assert.match(html, /href="\/request\/com\.example\.unknown"/);
      assert.doesNotMatch(html, /cf-turnstile/);
    });

    assert.deepEqual(searchInput, { term: 'test', num: 5, country: 'gb' });
    assert.equal(cachedResults.length, 2);
    assert.equal(cachedResults[1].appId, 'com.example.unknown');
  } finally {
    store.search = originalSearch;
    Apps.findApp = originalFindApp;
    Apps.cacheAppStoreResults = originalCacheAppStoreResults;
  }
});

test('search failures retain the query in the website error state', async () => {
  const originalSearch = store.search;
  const originalLog = console.log;
  store.search = async () => { throw new Error('private upstream failure'); };
  console.log = () => {};
  try {
    await withServer(async (base) => {
      const response = await fetch(`${base}/search?search=example`);
      const html = await response.text();
      assert.equal(response.status, 502);
      assert.match(html, /Error while searching/);
      assert.match(html, /value="example"/);
      assert.match(html, /href="\/assets\/[a-f0-9]{16}\/css\/styles\.css"/);
      assert.doesNotMatch(html, /private upstream failure/);
    });
  } finally {
    store.search = originalSearch;
    console.log = originalLog;
  }
});

test('missing public pages and invalid app IDs render the shared error page', async () => {
  await withServer(async (base) => {
    for (const [url, status] of [['/missing-page', 404], ['/analysis/invalid!id', 400]]) {
      const response = await fetch(`${base}${url}`);
      const html = await response.text();
      assert.equal(response.status, status);
      assert.match(html, /href="\/assets\/[a-f0-9]{16}\/css\/styles\.css"/);
      assert.match(html, /id="main-content"/);
      assert.equal(response.headers.get('x-robots-tag'), 'noindex');
    }
  });
});

test('public pages ship a same-origin CSP without third-party challenge hosts', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/about`);
    const html = await response.text();
    const csp = response.headers.get('content-security-policy');

    assert.equal(response.status, 200);
    assert.doesNotMatch(csp, /challenges\.cloudflare\.com/);
    assert.doesNotMatch(html, /challenges\.cloudflare\.com/);
  });
});

test('the request page is database-only and posts to the analysis route', async () => {
  const originalFindApp = Apps.findApp;
  const originalStoreApp = store.app;
  let storeAppCalled = false;

  Apps.findApp = async () => null;
  store.app = async () => {
    storeAppCalled = true;
    throw new Error('should not be called');
  };

  try {
    await withServer(async (base) => {
      const response = await fetch(`${base}/request/com.example.unknown`);
      const html = await response.text();

      assert.equal(response.status, 200);
      assert.equal(response.headers.get('x-robots-tag'), 'noindex');
      assert.match(html, /action="\/analysis\/com\.example\.unknown" method="POST"/);
      assert.doesNotMatch(html, /cf-turnstile/);
    });
    assert.equal(storeAppCalled, false);
  } finally {
    Apps.findApp = originalFindApp;
    store.app = originalStoreApp;
  }
});

test('the request page redirects to the report once an app is known', async () => {
  const originalFindApp = Apps.findApp;
  Apps.findApp = async () => ({ appid: 'com.example.known' });

  try {
    await withServer(async (base) => {
      const response = await fetch(`${base}/request/com.example.known`, { redirect: 'manual' });

      assert.equal(response.status, 303);
      assert.equal(response.headers.get('location'), '/analysis/com.example.known');
    });
  } finally {
    Apps.findApp = originalFindApp;
  }
});

test('unknown app GET is database-only and redirects to the request page', async () => {
  const originalFindApp = Apps.findApp;
  const originalStoreApp = store.app;
  let storeAppCalled = false;

  Apps.findApp = async () => null;
  store.app = async () => {
    storeAppCalled = true;
    throw new Error('should not be called');
  };

  try {
    await withServer(async (base) => {
      const response = await fetch(`${base}/analysis/com.example.unknown`, { redirect: 'manual' });
      const html = await response.text();

      assert.equal(response.status, 303);
      assert.equal(response.headers.get('location'), '/request/com.example.unknown');
      assert.doesNotMatch(html, /cf-turnstile/);
    });
    assert.equal(storeAppCalled, false);
  } finally {
    Apps.findApp = originalFindApp;
    store.app = originalStoreApp;
  }
});

test('valid analysis request looks up, queues, and redirects to the canonical app', async () => {
  const originalFindApp = Apps.findApp;
  const originalAddAppAndStorefront = Apps.addAppAndStorefront;
  const originalFindCachedAppStoreResult = Apps.findCachedAppStoreResult;
  const originalStoreApp = store.app;
  let added;

  Apps.findApp = async () => null;
  Apps.findCachedAppStoreResult = async () => null;
  Apps.addAppAndStorefront = async (...args) => {
    added = args;
    return { rowCount: 1 };
  };
  store.app = async () => ({
    appId: 'com.example.Canonical',
    title: 'Example App',
    free: true,
  });

  try {
    await withServer(async (base) => {
      const response = await fetch(`${base}/analysis/com.example.canonical`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        redirect: 'manual'
      });

      assert.equal(response.status, 303);
      assert.equal(response.headers.get('location'), '/analysis/com.example.Canonical');
    });
    assert.equal(added[0], 'com.example.canonical');
    assert.equal(added[1].appId, 'com.example.Canonical');
  } finally {
    Apps.findApp = originalFindApp;
    Apps.addAppAndStorefront = originalAddAppAndStorefront;
    Apps.findCachedAppStoreResult = originalFindCachedAppStoreResult;
    store.app = originalStoreApp;
  }
});

test('analysis request reuses Apple metadata cached by search', async () => {
  const originalFindApp = Apps.findApp;
  const originalAddApp = Apps.addApp;
  const originalFindCachedAppStoreResult = Apps.findCachedAppStoreResult;
  const originalStoreApp = store.app;
  let added;
  let storeAppCalled = false;

  const cachedDetails = {
    appId: 'com.example.Cached',
    title: 'Cached App',
    free: true,
  };
  Apps.findApp = async () => null;
  Apps.findCachedAppStoreResult = async () => cachedDetails;
  Apps.addApp = async (...args) => {
    added = args;
    return { rowCount: 1 };
  };
  store.app = async () => {
    storeAppCalled = true;
    throw new Error('should not be called');
  };

  try {
    await withServer(async (base) => {
      const response = await fetch(`${base}/analysis/com.example.cached`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        redirect: 'manual'
      });

      assert.equal(response.status, 303);
      assert.equal(response.headers.get('location'), '/analysis/com.example.Cached');
    });
    assert.equal(added[1].title, 'Cached App');
    assert.equal(storeAppCalled, false);
  } finally {
    Apps.findApp = originalFindApp;
    Apps.addApp = originalAddApp;
    Apps.findCachedAppStoreResult = originalFindCachedAppStoreResult;
    store.app = originalStoreApp;
  }
});

test('analysis report GET uses database metadata only and renders provenance labels', async () => {
  const originalFindApp = Apps.findApp;
  const originalStoreApp = store.app;
  let storeAppCalled = false;

  Apps.findApp = async () => ({
    appid: 'com.example.Report',
    details: {
      appId: 'com.example.Report',
      title: 'Queue title',
      icon: 'https://example.test/queue.png',
      url: 'https://example.test/queue',
      version: '1.0'
    },
    analysis: { success: true, trackers: {} },
    analysed: new Date('2026-08-01T12:00:00Z'),
    analysis_app_version: '1.0',
    current_storefront_details: {
      appId: 'com.example.Report',
      title: 'Current title',
      icon: 'https://example.test/current.png',
      url: 'https://example.test/current',
      version: '1.2'
    },
    current_fetched_at: new Date('2026-08-10T12:00:00Z')
  });
  store.app = async () => {
    storeAppCalled = true;
    throw new Error('GET must not call Apple');
  };

  try {
    await withServer(async (base) => {
      const response = await fetch(`${base}/analysis/com.example.Report`);
      const html = await response.text();

      assert.equal(response.status, 200);
      assert.match(html, /Current title/);
      const text = html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
      assert.match(text, /Analysed version 1\.0/);
      assert.match(text, /Last known App Store version 1\.2/);
      assert.match(html, /checked/);
      assert.match(html, /https:\/\/example\.test\/current/);
    });
    assert.equal(storeAppCalled, false);
  } finally {
    Apps.findApp = originalFindApp;
    store.app = originalStoreApp;
  }
});

test('queued analysis page keeps queue metadata without an analysed label', async () => {
  const originalFindApp = Apps.findApp;
  const originalCountQueue = Apps.countQueue;

  Apps.findApp = async () => ({
    appid: 'com.example.Queued',
    details: {
      appId: 'com.example.Queued',
      title: 'Queued App',
      icon: 'https://example.test/queued.png',
      url: 'https://example.test/queued',
      version: '1.0'
    },
    analysis: null,
    added: new Date('2026-08-01T12:00:00Z'),
    analysed: null,
    current_storefront_details: null,
    current_fetched_at: null
  });
  Apps.countQueue = async () => 3;

  try {
    await withServer(async (base) => {
      const response = await fetch(`${base}/analysis/com.example.Queued`);
      const html = await response.text();

      assert.equal(response.status, 200);
      assert.match(html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' '), /Queue-time version 1\.0/);
      assert.doesNotMatch(html, /Analysed version/);
      assert.match(html, /This app is queued for analysis/);
      assert.equal(response.headers.get('cache-control'), 'no-store');
    });
  } finally {
    Apps.findApp = originalFindApp;
    Apps.countQueue = originalCountQueue;
  }
});

test('direct analysis lookup seeds the cache and app in one application call', async () => {
  const originalFindApp = Apps.findApp;
  const originalAddApp = Apps.addApp;
  const originalAddAppAndStorefront = Apps.addAppAndStorefront;
  const originalFindCachedAppStoreResult = Apps.findCachedAppStoreResult;
  const originalStoreApp = store.app;
  let seeded;

  Apps.findApp = async () => null;
  Apps.findCachedAppStoreResult = async () => null;
  Apps.addApp = async () => {
    throw new Error('direct Apple lookup must use the transactional seed');
  };
  Apps.addAppAndStorefront = async (...args) => {
    seeded = args;
    return { rowCount: 1 };
  };
  store.app = async () => ({
    appId: 'com.example.Direct',
    title: 'Direct App',
    free: true,
    version: '3.0'
  });

  try {
    await withServer(async (base) => {
      const response = await fetch(`${base}/analysis/com.example.direct`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        redirect: 'manual'
      });

      assert.equal(response.status, 303);
      assert.equal(response.headers.get('location'), '/analysis/com.example.Direct');
    });
    assert.equal(seeded[0], 'com.example.direct');
    assert.equal(seeded[1].appId, 'com.example.Direct');
  } finally {
    Apps.findApp = originalFindApp;
    Apps.addApp = originalAddApp;
    Apps.addAppAndStorefront = originalAddAppAndStorefront;
    Apps.findCachedAppStoreResult = originalFindCachedAppStoreResult;
    store.app = originalStoreApp;
  }
});

test('direct lookup caches a paid App Store response without enqueueing it', async () => {
  const originalFindApp = Apps.findApp;
  const originalFindCachedAppStoreResult = Apps.findCachedAppStoreResult;
  const originalCacheAppStoreResults = Apps.cacheAppStoreResults;
  const originalAddAppAndStorefront = Apps.addAppAndStorefront;
  const originalStoreApp = store.app;
  let cached;
  let added = false;

  Apps.findApp = async () => null;
  Apps.findCachedAppStoreResult = async () => null;
  Apps.cacheAppStoreResults = async (results) => {
    cached = results;
  };
  Apps.addAppAndStorefront = async () => {
    added = true;
  };
  store.app = async () => ({
    appId: 'com.example.Paid',
    title: 'Paid App',
    free: false,
    version: '3.0'
  });

  try {
    await withServer(async (base) => {
      const response = await fetch(`${base}/analysis/com.example.paid`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
      });

      assert.equal(response.status, 400);
      assert.match(await response.text(), /Can\'t analyse non-free apps/);
    });
    assert.equal(cached[0].appId, 'com.example.Paid');
    assert.equal(added, false);
  } finally {
    Apps.findApp = originalFindApp;
    Apps.findCachedAppStoreResult = originalFindCachedAppStoreResult;
    Apps.cacheAppStoreResults = originalCacheAppStoreResults;
    Apps.addAppAndStorefront = originalAddAppAndStorefront;
    store.app = originalStoreApp;
  }
});
