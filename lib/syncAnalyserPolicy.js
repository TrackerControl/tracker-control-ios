const {
  CURRENT_ANALYSIS_VERSION, STALE_ANALYSIS_DAYS, PROCESSING_TIMEOUT_MINUTES
} = require('./analysisPolicy');

async function syncAnalyserPolicy(db) {
  await db.query(`
    INSERT INTO public.analyser_policy AS p (wanted_version, stale_days, timeout_minutes)
    VALUES ($1, $2, $3)
    ON CONFLICT (singleton) DO UPDATE SET
      wanted_version = excluded.wanted_version,
      stale_days = excluded.stale_days,
      timeout_minutes = excluded.timeout_minutes
    WHERE (p.wanted_version, p.stale_days, p.timeout_minutes)
      IS DISTINCT FROM (excluded.wanted_version, excluded.stale_days, excluded.timeout_minutes)
  `, [CURRENT_ANALYSIS_VERSION, STALE_ANALYSIS_DAYS, PROCESSING_TIMEOUT_MINUTES]);
}

module.exports = { syncAnalyserPolicy };
