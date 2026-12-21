# On-demand report caching

The optional Cloudflare Worker serves completed English and Danish app reports
from a private R2 bucket. There is no scheduled build, separate publisher or
database connection in the Worker. Only a GET for a report someone actually
visits can populate R2. The first request still reaches Railway. A hit normally
costs two R2 reads (the generation and the report) and a Worker invocation.

## Enable

1. Create a private R2 bucket named `trackercontrol-ios-reports`. Disable
   public access. Expire `reports/` objects after two days to reclaim old
   generations. Leave `versions/` alone. Deleting a version can re-expose a
   previously cached object.
2. On the Railway website and any administrative refetch process set
   `CLOUDFLARE_ACCOUNT_ID`, `REPORT_CACHE_BUCKET=trackercontrol-ios-reports`
   and `REPORT_CACHE_TOKEN`. Use a Cloudflare API bearer token restricted to
   [R2 object writes](https://developers.cloudflare.com/api/r2/objects/methods/put/)
   for that bucket. Keep the existing zone purge token separate. Keep `SITE_URL`
   set to the canonical HTTPS origin. Without the new bucket and token the
   site does not opt reports into R2. Partial configuration fails startup.
3. Deploy the website first. Check that a completed report returns
   `X-Report-Cache: public-v1` from the origin. Pending, processing and failed
   reports must not include it. Verify the setup on a staging hostname and
   bucket first, adjusting the hostname in the Worker and its routes together.
4. Use `wrangler deploy --config worker/wrangler.jsonc` with an authenticated
   Wrangler installation. Keep the existing proxied Railway DNS record and
   origin verification. Remove any older wildcard Worker route. Enable fail-open
   for quota exhaustion because report pages and analysis request forms share
   URLs. Only the two report prefixes use this Worker. No secrets go in Wrangler.
5. Fetch the same canonical report twice, allowing the background write to
   finish between requests. The second response should include
   `X-TrackerControl-Source: r2` and no corresponding Railway request.
   Repeat for Danish. Verify an upload or refetch makes both variants miss,
   and pending pages keep refreshing. Monitor Worker errors and R2 operations.

## Freshness and failure behaviour

A miss bypasses the CDN cache to avoid persisting a stale response after a
purge. Only canonical, explicitly public HTML up to 2 MiB is stored. HEAD can
read existing reports. Search, uploads, query variants and form submissions
continue to the existing site. Other pages keep their current CDN rules.

Successful uploads, failure reports and administrative requeues advance one
R2 version per app before purging the CDN. Each locale has its own body under
that version. A slow old fill cannot overwrite the new generation. Marker
writes retry three times with exponential backoff. Persistent failures are
logged and reported as a failed purge. The committed analysis stays successful.
An R2 entry expires after six hours even if invalidation fails or metadata
changes outside the upload flow. Browser caches may retain a page for five minutes.

Remove the Worker routes first to roll back. Then remove the bucket and token
settings from the website and refetch process. Keep the ordinary CDN rules.
Use an empty bucket or bump the Worker cache namespace when changing templates
or versioned asset URLs, and purge the hostname as usual.
