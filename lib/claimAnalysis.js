const { isValidAppId } = require('./appId');
const {
  CURRENT_ANALYSIS_VERSION, STALE_ANALYSIS_DAYS, PROCESSING_TIMEOUT_MINUTES
} = require('./analysisPolicy');

async function claimAnalysis(db, requestedId = null) {
  if (requestedId !== null && !isValidAppId(requestedId)) {
    throw new TypeError('Invalid App Store bundle ID');
  }
  const result = await db.query('SELECT * FROM public.claim_analysis($1, $2, $3, $4)', [
    CURRENT_ANALYSIS_VERSION, STALE_ANALYSIS_DAYS, PROCESSING_TIMEOUT_MINUTES, requestedId
  ]);
  return result.rows[0] || null;
}

module.exports = { claimAnalysis };
