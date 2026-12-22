# On-demand R2 caching

An optional Worker stores public English pages and versioned assets on first
use. There is no scheduled build or expiry. Each request checks the deployment
and relevant data version in R2 before using a cached page. A miss fetches
the current page from Railway and stores the result in the background.

## What changes

- Uploads, failures, requeues, replays and metadata refreshes change the
  affected app's version. Other app reports retain their entries.
- These operations also change one shared version for the homepage, statistics,
  directories, tracker and company pages (including pagination) and sitemap.
  Every lookup displays corpus-wide totals, percentages or the latest analysis
  date. About, robots.txt and content-versioned assets ignore analysis changes.
- On startup the website compares Railway's deployment ID with the stored
  value. A new deployment purges the hostname from the CDN and changes the
  deployment marker. A normal wake leaves the cache intact. Old objects
  become unreachable immediately and are overwritten on demand, not scanned
  or physically deleted in bulk. A late write carrying an old version is
  ignored. Browser caching remains separate.
- Only explicitly marked public responses up to 2 MiB are stored. Pending
  and failed reports, search, form submissions, uploads, cookies, credentials,
  unknown URLs and arbitrary query variants bypass R2. Danish stays disabled.

## Rollout

1. Create a private R2 bucket named `trackercontrol-ios-reports`. Disable
   public access and remove any previous expiry rules on this bucket.
   Never delete individual version markers to invalidate pages.
2. On Railway configure `CLOUDFLARE_ACCOUNT_ID`, `REPORT_CACHE_BUCKET`,
   `REPORT_CACHE_TOKEN` (dedicated Cloudflare API bearer token with R2
   object read/write on this bucket), `SITE_URL`, `CLOUDFLARE_ZONE_ID`
   and `CLOUDFLARE_API_TOKEN` (zone cache purge). Configure the same settings
   wherever metadata refresh, refetch and replay scripts run. Keep credentials
   out of Wrangler. The web service also requires `RAILWAY_DEPLOYMENT_ID`,
   supplied by Railway. Without the bucket and R2 token this feature is off.
3. Deploy the website before enabling the Worker. Verify the origin's
   `X-Report-Cache` matches the deployment ID on a completed report.
   Test against a staging bucket first, changing the Worker hostname and
   routes together. Deploy with `wrangler deploy --config worker/wrangler.jsonc`.
   Keep the proxied Railway DNS record, WAF and origin verification.
   Enable fail-open for quota exhaustion because report pages and analysis
   request forms share URLs.
4. Fetch a canonical report twice without cookies. Allow time for the
   background write. Check for `X-TrackerControl-Source: r2` on the second
   request. Check that an upload refreshes the report and homepage but
   preserves a different report. Verify a new web deployment causes misses.

## Failure and recovery

R2 read failures fall back to Railway. Marker writes retry three times.
A persistent failure is logged and reported as a failed purge without
rejecting a committed analysis. A missed invalidation or out-of-band database
edit can leave stale pages indefinitely. Repair by deploying the website
again. Startup fails if the deployment marker cannot be synchronised.
For rollback remove the Worker routes first, purge the hostname and then
remove the R2 settings. Monitor R2 operations, write errors and object storage.
