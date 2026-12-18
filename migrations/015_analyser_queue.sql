-- Only the website publishes the scheduling policy. The analyser receives
-- a single claim or the delay until work next falls due.
CREATE TABLE public.analyser_policy (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    wanted_version integer NOT NULL,
    stale_days integer NOT NULL,
    timeout_minutes integer NOT NULL
);

-- Use one eligibility rule for both claiming and sleeping. NULL means the
-- app needs an explicit requeue. Exclude invalid legacy IDs (migration 003).
CREATE FUNCTION public.analysis_due_at(a public.apps, p public.analyser_policy)
RETURNS timestamptz LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
    SELECT CASE
        WHEN a.appid !~ '^[A-Za-z0-9][A-Za-z0-9.-]*$'
          OR a.appid ~ '[.]$' OR length(a.appid) > 255 THEN NULL
        WHEN a.status = 'queued' THEN now()
        WHEN a.status = 'processing' THEN
            a.processing_started + p.timeout_minutes * interval '1 minute'
        WHEN a.status = 'analysed' OR (a.status = 'failed' AND a.failure_retryable) THEN
            CASE WHEN a.analysisversion IS DISTINCT FROM p.wanted_version THEN now()
                 ELSE a.analysed + p.stale_days * interval '1 day' END
    END;
$$;
REVOKE ALL ON FUNCTION public.analysis_due_at(public.apps, public.analyser_policy) FROM PUBLIC;

CREATE FUNCTION public.claim_next_analysis()
RETURNS TABLE (appid text, analysis_claim_token uuid, wait_seconds integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    policy public.analyser_policy;
    next_due timestamptz;
BEGIN
    SELECT * INTO STRICT policy FROM public.analyser_policy;
    RETURN QUERY
    WITH candidate AS (
        SELECT a.appid FROM public.apps a
        WHERE public.analysis_due_at(a, policy) <= now()
        ORDER BY CASE WHEN a.details->>'reviews' ~ '^[0-9]+$'
                      THEN (a.details->>'reviews')::integer ELSE 0 END DESC, a.added ASC
        LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    UPDATE public.apps a SET status = 'processing', processing_started = now(),
        analysis_claim_token = gen_random_uuid()
    FROM candidate c WHERE a.appid = c.appid
    RETURNING a.appid, a.analysis_claim_token, NULL::integer;
    IF FOUND THEN RETURN; END IF;

    SELECT min(public.analysis_due_at(a, policy)) INTO next_due FROM public.apps a;
    -- Retry a locked candidate after a short delay. Even an empty queue gets
    -- a daily safety check in case a notification was missed.
    RETURN QUERY SELECT NULL::text, NULL::uuid,
        CASE WHEN next_due IS NULL THEN 86400
             ELSE greatest(1, least(86400, ceil(extract(epoch FROM next_due - clock_timestamp()))))::integer END;
END;
$$;
REVOKE ALL ON FUNCTION public.claim_next_analysis() FROM PUBLIC;

-- Never send bundle IDs or claim tokens. A new lease, result or policy can
-- also move the next deadline forward while another analyser is asleep.
CREATE FUNCTION public.wake_analyser() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pg_catalog.pg_notify('analysis_queued', '');
    RETURN NULL;
END;
$$;
CREATE TRIGGER wake_analyser
    AFTER INSERT OR UPDATE OF status, processing_started, analysed, analysisversion, failure_retryable
    ON public.apps FOR EACH ROW EXECUTE FUNCTION public.wake_analyser();
CREATE TRIGGER wake_on_policy_change AFTER INSERT OR UPDATE ON public.analyser_policy
    FOR EACH ROW EXECUTE FUNCTION public.wake_analyser();
