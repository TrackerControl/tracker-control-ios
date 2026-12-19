# Pre-rendering TrackerControl for iOS

The website works without this integration. A separate scheduled process renders
the English and Danish public pages from PostgreSQL using the same Express
handlers and Pug templates. The process binds only to loopback. Publication reads the public slug map from the origin before rendering and
again before switching snapshots. Dry runs stay local. Search, requests for new analyses, uploads, health
checks, unknown URLs, redirects and non-public responses stay on the origin.

## Try it without publishing

Use the repository root, an installed backend and a migrated database with
completed analyses. Set `DATABASE_URL` and `SITE_URL` (the canonical HTTPS
origin). Run `node scripts/prerender.js`. This renders the whole site, checks
response headers and prints counts without uploading anything. No R2 credentials
are needed for a dry run. The process uses a temporary cache and compiles
templates once. It reads the database directly, so use a read-only login with
access to the source tables where possible.

## Enable publication

1. Create a **private** R2 bucket named `trackercontrol-ios-pages`. Disable
   public bucket access. Set a lifecycle rule deleting objects under
   `snapshots/` after three days to clean up old and interrupted builds.
   Apply the same retention to `dirty/` markers. Keep `current.json`.
2. Create a dedicated [Cloudflare API token for R2 object writes](https://developers.cloudflare.com/api/r2/objects/methods/put/)
   restricted to that bucket. Use a bearer token, not S3 access keys. Keep
   the existing zone purge token separate. Configure these variables on the
   scheduled publisher, the website and any administrative refetch process.

   | Variable | Value |
   | --- | --- |
   | PRERENDER_ENABLED | Set to true on the website to require complete credentials and serve the uncached slug map |
   | `CLOUDFLARE_ACCOUNT_ID` | Cloudflare account ID |
   | `PRERENDER_BUCKET` | `trackercontrol-ios-pages` |
   | `PRERENDER_TOKEN` | Bucket-scoped bearer token stored as a secret |
   | `SITE_URL` | `https://ios.trackercontrol.org` |

3. Deploy the website with invalidation enabled **before** routing traffic to
   the Worker. Set up a separate Railway cron service from the same commit
   with `DATABASE_URL` and the settings above. Run
   `node scripts/prerender.js --publish` once, then every six hours
   (`0 */6 * * *` UTC). Use one publisher at a time. Rebuild when changing
   templates, routes or assets. Check that the job exited successfully and
   the bucket has a new `current.json`.
4. Deploy the Worker with `wrangler deploy --config worker/wrangler.jsonc`
   using an authenticated Wrangler installation. The routes assume a proxied
   DNS record with Railway as the origin. Keep the existing WAF, origin
   verification and cache purge settings. The Worker needs only the private
   R2 binding, no database or publisher credentials. Remove any older wildcard
   route. Uploads, health checks, search and request pages are outside these
   routes. Enable fail-open in Cloudflare for quota exhaustion, as analysis
   form submissions share a URL with report pages.
5. Check `curl -I https://ios.trackercontrol.org/analysis/app.organicmaps`
   and the corresponding Danish URL. Look for HTTP 200 and
   `X-TrackerControl-Source: prerender`. Check a known tracker, a company,
   an asset and a paginated lookup. Verify that search and pending reports
   lack this header, and that a completed upload immediately bypasses the
   previous snapshot. Check Railway request counts and Cloudflare Worker
   errors, CPU usage and R2 operations after rollout.

## Freshness and failure behaviour

Each build writes unique parts of up to 8 MiB and publishes the index last.
The index maps a public URL to one [R2 byte range](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/#ranged-reads)
and a set of response headers. This avoids an upload per page. The Worker
keeps the index in memory for up to 30 seconds. A missing, unreadable or
day-old snapshot falls back to the existing origin path. The manifest and
individual index shards are limited to 64 KiB each. Concurrent requests share
loads. Transient server errors and incomplete public directory views get two
retries. Persistent errors abort publication. Enable failed-job alerts for the
scheduled service and investigate any missed publication before the snapshot expires.

Successful analyses, reported failures and administrative requeues write
invalidation markers before the usual CDN purge. Both languages of the
affected report, summary pages and the sitemap fall back to the origin until
a fresh build. More than ten requeues at once invalidate the entire HTML
snapshot. Marker checks include a one-minute clock margin. Failed marker
writes are retried once, then logged and reported as a failed purge without
rejecting a completed upload. If invalidation fails,
remove the Worker route or publish a fresh snapshot and purge affected URLs.

Tracker and company lists and changes made directly in PostgreSQL (including
metadata refreshes) appear on the next build. Publication requires the uncached /prerender-slugs endpoint. The job seeds
its reverse index from those assignments and refuses to publish if the live or
rendered mappings differ at the end of the build. Non-canonical query variants fall back to the website.
R2 reads and Worker invocations have their own usage limits and costs.

To roll back, remove the Worker route first. Confirm the origin responds,
then stop the schedule and remove the snapshot settings. Leave the existing
Cloudflare cache rules and purge credentials in place.
