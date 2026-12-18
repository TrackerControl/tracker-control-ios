-- Only the owner and explicitly authorised analysers may claim work. Both the
-- web endpoint and direct clients use this single atomic scheduling operation.
CREATE FUNCTION public.claim_analysis(
    wanted_version integer, stale_days integer, timeout_minutes integer, requested_id text
) RETURNS TABLE (appid text, analysis_claim_token uuid)
LANGUAGE sql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
    WITH candidate AS (
        SELECT a.appid FROM public.apps a
        WHERE a.appid ~ '^[A-Za-z0-9][A-Za-z0-9.-]*$'
          AND a.appid !~ '[.]$' AND length(a.appid) <= 255
          AND (requested_id IS NULL OR lower(a.appid) = lower(requested_id))
          AND (
            a.status = 'queued'
            OR (a.status = 'processing'
                AND a.processing_started < now() - timeout_minutes * interval '1 minute')
            OR ((a.status = 'analysed' OR (a.status = 'failed' AND a.failure_retryable))
                AND (a.analysisversion IS DISTINCT FROM wanted_version
                     OR a.analysed < now() - stale_days * interval '1 day'))
          )
        ORDER BY CASE WHEN a.details->>'reviews' ~ '^[0-9]+$'
                      THEN (a.details->>'reviews')::integer ELSE 0 END DESC, a.added ASC
        LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    UPDATE public.apps a SET status = 'processing', processing_started = now(),
        analysis_claim_token = gen_random_uuid()
    FROM candidate c WHERE a.appid = c.appid
    RETURNING a.appid, a.analysis_claim_token;
$$;
REVOKE ALL ON FUNCTION public.claim_analysis(integer, integer, integer, text) FROM PUBLIC;

-- Only the deployment controls the schedule. The Pi cannot shorten a lease,
-- request a particular app or force a reanalysis by changing the version.
CREATE TABLE public.analyser_policy (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    wanted_version integer NOT NULL,
    stale_days integer NOT NULL,
    timeout_minutes integer NOT NULL
);

CREATE FUNCTION public.claim_next_analysis()
RETURNS TABLE (appid text, analysis_claim_token uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT job.* FROM public.analyser_policy p
    CROSS JOIN LATERAL public.claim_analysis(
        p.wanted_version, p.stale_days, p.timeout_minutes, NULL
    ) job;
$$;
REVOKE ALL ON FUNCTION public.claim_next_analysis() FROM PUBLIC;

CREATE TABLE public.analyser_heartbeat (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    seen_at timestamptz NOT NULL
);

CREATE FUNCTION public.analyser_check_in() RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    INSERT INTO public.analyser_heartbeat (seen_at) VALUES (now())
    ON CONFLICT (singleton) DO UPDATE SET seen_at = excluded.seen_at;
$$;
REVOKE ALL ON FUNCTION public.analyser_check_in() FROM PUBLIC;

-- Notifications are public within the database. Send no IDs or claim tokens.
CREATE FUNCTION public.wake_analyser() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pg_catalog.pg_notify('analysis_queued', '');
    RETURN NULL;
END;
$$;
CREATE TRIGGER wake_analyser AFTER INSERT OR UPDATE OF status ON public.apps
    FOR EACH ROW WHEN (NEW.status = 'queued') EXECUTE FUNCTION public.wake_analyser();
