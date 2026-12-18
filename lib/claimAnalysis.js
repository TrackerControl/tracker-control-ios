const { isValidAppId } = require('./appId');
const {
  CURRENT_ANALYSIS_VERSION, STALE_ANALYSIS_DAYS, PROCESSING_TIMEOUT_MINUTES
} = require('./analysisPolicy');

// Publish the website's effective policy before accepting traffic. Both
// transports read the same row, including during rolling deployments.
async function syncAnalyserPolicy(db) {
  await db.query(`
    INSERT INTO public.analyser_policy (wanted_version, stale_days, timeout_minutes)
    VALUES ($1, $2, $3)
    ON CONFLICT (singleton) DO UPDATE SET
      wanted_version = excluded.wanted_version,
      stale_days = excluded.stale_days,
      timeout_minutes = excluded.timeout_minutes
  `, [CURRENT_ANALYSIS_VERSION, STALE_ANALYSIS_DAYS, PROCESSING_TIMEOUT_MINUTES]);
}

async function claimAnalysis(db, requestedId = null) {
  if (requestedId !== null && !isValidAppId(requestedId)) {
    throw new TypeError('Invalid App Store bundle ID');
  }
  const result = await db.query(`
    SELECT job.* FROM public.analyser_policy p
    CROSS JOIN LATERAL public.claim_analysis(
      p.wanted_version, p.stale_days, p.timeout_minutes, $1
    ) job
  `, [requestedId]);
  return result.rows[0] || null;
}

module.exports = { claimAnalysis, syncAnalyserPolicy };
