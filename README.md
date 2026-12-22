# TrackerControl for iOS

TrackerControl for iOS is a web service and analyser pipeline for finding trackers in iOS apps. It is inspired by [TrackerControl for Android](https://trackercontrol.org) and related research on privacy analysis for mobile apps.

The project has two parts:

- A Node.js/Express website where people can search App Store apps and view tracker reports.
- An analyser worker that downloads free App Store apps, analyses them on an actual iPhone, and uploads the results back to the website.

The website also includes jurisdiction analysis, showing which companies and countries control detected tracking infrastructure.

## Features

- Search free iOS apps from the App Store.
- Queue apps for analysis by popularity and staleness.
- Detect embedded tracker signatures and declared tracking domains.
- Store current and historical analysis results.
- Show tracker, permission, and jurisdiction summaries.
- Reverse lookup: which apps contain a given tracker or a given company's trackers.
- An about page explaining how apps are analysed, and what a report does and does not tell you.
- Sitemap, `robots.txt`, canonical links, and Open Graph/Twitter card metadata.
- Run the analyser from macOS or a Raspberry Pi host.

Only free App Store apps are queued for analysis. The queue prioritises apps with more stored App Store reviews, then rechecks stale analyses over time.

## Repository Layout

```text
analyser/      App download, install, scan, and upload scripts
lib/           Shared website helpers, including jurisdiction analysis
migrations/    SQL migrations
models/        PostgreSQL access layer
routes/        Express routes and analyser API endpoints
scripts/       Maintenance scripts
views/         Pug templates
public/        Browser assets
static/        Static image assets
```

## Public Pages

| Path | Purpose |
| --- | --- |
| `/` | Search and headline statistics |
| `/analysis/:appId` | Per-app tracker, permission, and jurisdiction report |
| `/statistics` | Aggregate jurisdiction statistics |
| `/trackers`, `/companies` | Directories of every tracker and company seen in an analysed app |
| `/tracker/:slug`, `/company/:slug` | Reverse lookup: the apps a tracker or company was found in |
| `/about` | How apps are analysed, what a report means, jurisdiction labels, project background and contact |
| `/sitemap.xml`, `/robots.txt` | Crawler metadata |

Danish translations remain available in the source but are disabled by default.
Cloudflare temporarily redirects GET and HEAD requests for /da and /da/* to
the English paths on ios.trackercontrol.org, preserving the query string.
The website also redirects old public links and uses HTTP 307 for cached
Danish form submissions. To restore Danish, deploy with DANISH_ENABLED=true,
remove both Danish Single Redirects in Cloudflare and purge the iOS hostname.

The reverse lookup pages are served from an inverted index built by
`lib/reverseIndex.js` and cached under `CACHE_DIR` alongside the aggregate site
data. It is rebuilt whenever the set of stored analyses changes, so no extra
work happens per request.

`CACHE_DIR` is a persistent volume in production, so cache entries outlive the
code that wrote them. An entry is only rebuilt when the set of stored analyses
changes, which cannot detect a change in how the cached data is *derived*.
After editing `buildSiteData` or `buildReverseIndex`, bump `SCHEMA_VERSION` in
`lib/cache.js` so the deploy discards entries built by the previous logic —
otherwise the old figures are served until the next analysis lands.

## Requirements

Website:

- Node.js
- npm
- PostgreSQL
- `DATABASE_URL` pointing at an empty PostgreSQL database (the schema is created by running `node scripts/migrate.js`)

Analyser:

- An iPhone reachable over SSH
- `trackerscan` installed on the iPhone
- Matching `UPLOAD_PASSWORD` on the website and analyser

## Website Setup

Install dependencies:

```sh
npm install
```

Create a root `.env` file:

```sh
DATABASE_URL=postgres://user:password@host:5432/database
UPLOAD_PASSWORD=change-me
CURRENT_ANALYSIS_VERSION=4
BODY_LIMIT=25mb
PUBLIC_FORM_BODY_LIMIT=100kb
APP_STORE_CACHE_RETENTION_DAYS=90
PORT=3000
CLOUDFLARE_API_TOKEN=change-me
CLOUDFLARE_ZONE_ID=change-me
```

`BODY_LIMIT` applies to authenticated analyser JSON and text uploads.
`PUBLIC_FORM_BODY_LIMIT` is the smaller limit for the public analysis request form.
`APP_STORE_CACHE_RETENTION_DAYS` controls how long cached App Store metadata is kept.

Set `SITE_URL` in production to the public origin, for example
`SITE_URL=https://ios.trackercontrol.org`. Canonical links, Open Graph URLs,
`robots.txt`, and `sitemap.xml` use it. Without it, those URLs are derived from
the request in development, which yields `http://` links when TLS is terminated
by a proxy. It is required in production, so an untrusted Host header cannot
become a public canonical URL — the server refuses to start without it rather
than answering 500 on every route.

Rate limits are applied per IP over a five-minute window, and published pages
are budgeted separately from the App Store entry points because `sitemap.xml`
points crawlers at every app, tracker and company URL. `RATE_LIMIT_BROWSE_MAX`
(default 300) covers `GET`/`HEAD` of the published pages, which are served from
the cached site data. `RATE_LIMIT_FORM_MAX` (default 20) covers everything else,
including `/search` and `/request/:appId` — these are `GET`s so that Cloudflare
can challenge them, but each one reaches the App Store, so they are budgeted as
the form submissions they are rather than as page views. Authenticated analyser
traffic is exempt from both. `robots.txt` disallows both paths as well, so a
crawler neither spends App Store calls nor collects challenge interstitials.

### Bot protection

Cloudflare also blocks selected bulk crawlers on GET and HEAD requests to
`ios.trackercontrol.org`. The WAF matches user-agent strings case-insensitively.
Run `bash scripts/check-crawler-rules.sh` to test the blocked names and three
search crawler controls on a public tracker page. This checks how the edge
treats those strings without verifying crawler identity. Changes to the list
must be applied in Cloudflare as well as in the check.

Everything that costs an App Store call is protected by Cloudflare WAF rules
rather than by a widget in the page. The app itself carries no challenge code, so
nothing can shift the layout and a visitor verifies at most once per Challenge
Passage window (30 minutes by default).

Both protected steps are GETs, because a Cloudflare challenge renders an
interstitial and replays the original request — which it cannot do for a POST
body:

- **Search** is `GET /search?search=…`.
- **Requesting an analysis** starts at `GET /request/:appId`, the confirmation
  page for an app that is not in the database yet. It lives on its own path so a
  rule can cover it without challenging every published report under
  `/analysis/:appId`. Passing it clears the visitor for the `POST /analysis/:appId`
  that the page submits.

Because the protection lives at the edge, it only holds while the origin is
reachable through Cloudflare alone. The deployment relies on that: Railway serves
the site only via the proxied domain, and the analyser reaches it the same way.

If a direct origin URL is ever exposed, set `CLOUDFLARE_ORIGIN_SECRET` and have a
Cloudflare Transform Rule add a matching `X-Origin-Verify` header to every
request for the zone — `lib/originGate.js` then rejects anything without it,
exempting the `/healthz` probes Railway sends to the container. Unset, the check
is inert.

Cloudflare dashboard setup — all on the free plan, on the zone
**trackercontrol.org**. The account-level WAF page is an Enterprise add-on and is
*not* what you want:

1. **Security → WAF → Custom rules**, two rules with action *Managed Challenge*:
   - `(http.request.uri.path eq "/search" or http.request.uri.path eq "/da/search")`
   - `(starts_with(http.request.uri.path, "/request/") or starts_with(http.request.uri.path, "/da/request/"))`
   Optionally a third as a backstop:
   - `(http.request.method eq "POST" and (starts_with(http.request.uri.path, "/analysis/") or starts_with(http.request.uri.path, "/da/analysis/")))`
2. **Security → Settings → Challenge Passage** sets how long one solved challenge
   lasts.

### On-demand report caching

An optional [Cloudflare Worker and private R2 bucket](docs/report-cache.md)
cache public pages on first use without a time limit. Changes invalidate the
affected app and shared views. A new web deployment invalidates every page.
No scheduled publisher is required.

### Cache purging

Configure the Cloudflare cache rule for public GET and HEAD requests with
Edge TTL set to bypass when origin headers are absent and Browser TTL set to
respect the origin. Successful canonical reports use a seven-day shared TTL,
tracker and company lookups one day, and the homepage, statistics and
directories six hours. HTML browser caching is limited to five minutes.
Content-versioned assets are immutable for one year. Pending and failed
reports, search results and errors use no-store.

When using the administrative refetch script, configure SITE_URL and the
purge credentials below so it can invalidate the previous report immediately.
Purge the iOS hostname after deployments that change templates or asset URLs.

The published pages are cached at the Cloudflare edge, which cannot see the
origin invalidate its own cache, so uploading an analysis also purges the URLs
that analysis changed in both languages: the app's report, the homepage,
`/statistics`, `/trackers`, `/companies` and `/sitemap.xml`. The tracker and company pages it
also changes are left to expire on their own, because purge-by-URL takes at
most 30 URLs per call.

Set `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ZONE_ID` to enable it — unset, the
purge is inert and pages expire as before. The token needs one permission,
**Zone → Cache Purge**, on the zone (My Profile → API Tokens → Create Token →
Custom token); the zone ID is on the zone's Overview page.

Run migrations:

```sh
npm run migrate
```

Start the website:

```sh
npm run watch
```

For production:

```sh
npm run start
```

Open `http://localhost:3000` if `PORT=3000` is set.

## Analyser Setup

Copy the example config:

```sh
cp analyser/.env.example analyser/.env
```

Follow the [PostgreSQL queue rollout](#postgresql-analyser-queue) before starting the analyser. Set at least:

```sh
ANALYSER_DATABASE_URL_FILE=/etc/tracker-ios/queue.url
SERVER=https://your-server.example
UPLOAD_PASSWORD=change-me
ANALYSIS_VERSION=4
ANALYSIS_MODE=trackerscan
TRACKERSCAN_CMD="ssh iphone trackerscan"
TRACKERSCAN_SIGNATURES=/var/mobile/ios_signatures_v2.json
TRACKERSCAN_SIGNATURE_SET=ios-v2
```

Log in to `ipatool` once on the analyser host:

```sh
ipatool auth login
```

Run the queue processor:

```sh
bash analyser/processQueue.sh
```

To claim at most one eligible job and exit without waiting for new work:

```sh
RUN_ONCE=1 bash analyser/processQueue.sh
```

The default analysis path uses `trackerscan` and uploads analysis version 4. The legacy Frida flow is still available with:

```sh
ANALYSIS_MODE=frida bash analyser/processQueue.sh
```

The analyser has conservative download and retry limits by default. Tune these in `analyser/.env` only if the host, network, and storage can handle the extra load.

## Raspberry Pi Analyser

The analyser can run on Linux/arm64. A Raspberry Pi needs `node`, `python3`, `unzip`, `zip`, `curl`, `openssh-client`, `libimobiledevice` tools, `ideviceinstaller`, and a Linux arm64 `ipatool`.

Use the installer:

```sh
sudo bash scripts/setup-raspi-analyser.sh
```

See [raspberry-pi-analyser.md](raspberry-pi-analyser.md) for the full setup, including systemd, SSH aliases, `ipatool`, and RAM-backed IPA storage.
For maintenance, use `sudo bash /opt/tracker-control-ios/scripts/manage-raspi-ipatool.sh upgrade` (or `reauth` for interactive login recovery); the guide documents pinned upgrades, checksum verification, rollback copies, and service-state handling.

## Queue And Operations

The analyser claims work through PostgreSQL. The website accepts results over HTTPS:

- `POST /uploadAnalysis` stores successful analysis results when sent with the assignment's `X-Analysis-Claim-Token` header.
- `POST /reportAnalysisFailure` stores failed analysis results when sent with the assignment's `X-Analysis-Claim-Token` header.

Analyzer requests authenticate with `Authorization: Bearer $UPLOAD_PASSWORD`.
Authentication and assignment tokens serve different purposes: the bearer token authorises the analyser, while the assignment token prevents an expired worker from overwriting a newer result.

To requeue a specific app, run `node scripts/queue-refetch.js --appid=com.spotify.client` in an administrative checkout, review the dry run and repeat with `--apply`. This snapshots and clears the previous result. The app enters the normal priority queue. Do not put administrative credentials on the Pi.

`GET /healthz` returns `200` when the website can reach PostgreSQL.

Useful maintenance commands:

```sh
npm test
npm run queue-status
npm run priority-report -- --limit=20
npm run backup-db
npm run migrate
```

Reset one app for a fresh analysis:

```sh
npm run reset-app -- --appid=com.google.ios.youtube --apply
```

Without `--apply`, the reset command runs as a dry run.

## Analysis Versions

Set `CURRENT_ANALYSIS_VERSION=4` on the website when version 4 results should be treated as current.

The queue will reprocess apps when:

- They have never been analysed.
- Their analysis version is stale.
- Their analysis is older than `STALE_ANALYSIS_DAYS`.
- A previous processing marker has expired after `PROCESSING_TIMEOUT_MINUTES`.

The default stale window is 180 days. The default processing timeout is 120 minutes.

## Tracker Metadata

`exodusTrackers.json` holds the Exodus Privacy tracker catalogue that report pages use to link a detected tracker to its Exodus entry and show its category badges.
It is display data only: detection comes from the analyser signatures in `analyser/data/`, so a stale file costs a link and some badges, never a missed tracker.

Refresh it with:

```bash
node scripts/update-exodus-trackers.js            # fetch and rewrite the file
node scripts/update-exodus-trackers.js --check    # validate only, never write
```

The script keeps only the fields the views read, sorts keys and categories, and rewrites the file only when the content actually changed — Exodus returns categories in an unstable order, so writing the raw response would bury real changes under dozens of spurious ones.
The `Update Exodus trackers` workflow runs it monthly and opens a PR when something changed, so the data is never fetched during a build or at boot where an Exodus outage could take a deployment down with it.

## Credits

- [Oxford SOCIAM Project](https://sociam.org/mobile-app-x-ray)
- [PlatformControl](https://www.platformcontrol.org)
- [Exodus Privacy](https://exodus-privacy.eu.org)
- [frida-ios-hook](https://github.com/noobpk/frida-ios-hook)

## License

This project is licensed under AGPLv3.

## PostgreSQL analyser queue

The analyser uses a dedicated PostgreSQL session with `LISTEN analysis_queued`. It subscribes before trying to claim a job. When the queue is empty, the database returns the time until the next stale result, retry or expired lease, capped at one day. The Pi requests TCP keepalives after 45 seconds of inactivity and reconnects at least every 15 minutes while idle to recover from silently dropped sessions. These checks only reach PostgreSQL. Committed queue changes and scheduling policy changes wake the listener sooner. Failed connections retry after 30 seconds. A listener may keep the database running and public TCP traffic may incur egress charges.

The analyser checks download limits and the circuit breaker before each claim. The claim function returns a bundle ID and one-use token. Results and failures go over HTTPS for validation, history and cache invalidation.

### Rollout

1. Wait for in-flight work to finish and stop all old analysers before deploying the website. The HTTP queue endpoint is removed. Run `node scripts/migrate.js` and start the web service. Migration 015 requires PostgreSQL 13+ and the public schema. The web process publishes its scheduling policy before accepting requests. Running migrations alone leaves it unchanged. Keep the analyser version aligned with the website. Use the same database owner for migrations and the web process.
2. As the database owner, create a dedicated login in the application database. Set its password interactively with psql. Check that the login inherits no other roles or public table access. Grant only the no-argument claim function.

```sql
CREATE ROLE tracker_analyser LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
\password tracker_analyser
GRANT USAGE ON SCHEMA public TO tracker_analyser;
GRANT EXECUTE ON FUNCTION public.claim_next_analysis() TO tracker_analyser;
```

3. Use a session-capable PostgreSQL endpoint reachable from the Pi. Keep secrets outside the checkout. Create a file readable only by the analyser user (mode 0600) containing a single URL of the form `postgresql://tracker_analyser:URL_ENCODED_PASSWORD@HOST:PORT/DATABASE`, without query parameters. Keep `SERVER` and `UPLOAD_PASSWORD` for completion requests.
4. Verify TLS using the normal trust store or provide the cluster CA. For a Railway proxy serving a certificate for `localhost`, obtain both public certificates through the trusted database administration channel (check the server's `ssl_ca_file` and `ssl_cert_file`). Never copy private keys. Set both certificate paths below. The CA validates the chain and the pinned leaf replaces the hostname check. Refresh the pin on certificate rotation. Do not trust a certificate collected solely from an unauthenticated connection.
5. Update the Pi checkout including `analyser/postgresQueue.js` and the existing Node dependencies. Set the following in `analyser/.env`, omitting certificate settings that do not apply.

```sh
ANALYSER_DATABASE_URL_FILE=/etc/tracker-ios/queue.url
ANALYSER_DATABASE_CA_FILE=/etc/tracker-ios/ca.crt
ANALYSER_DATABASE_CERT_FILE=/etc/tracker-ios/server.crt
```

6. Start `tracker-control-ios-analyser`. Verify idle HTTP polling ceases and a newly queued app completes. To roll back, stop the analysers between jobs and restore the previous website and analyser versions together.

For integration tests, set `QUEUE_TEST_DATABASE_URL` to an **empty disposable database** with permission to create roles, then run `node --test test/postgresQueue.test.js`. The test applies all migrations and creates a test role. CI uses an ephemeral PostgreSQL service.
