-- ip-rate-limit-retention.dryrun.sql: rolled-back rehearsal of
-- ip-rate-limit-retention.sql. It always ends in an error on purpose:
--   DRYRUN PASS ...  every check held.   DRYRUN FAIL ...  one did not.
-- The checks: one hourly job with the right command; no counter older than 24
-- hours is left and no newer one went; anon and authenticated cannot read or
-- write the table; the limiter still counts a write made as anon. It prints
-- counts only, never a hash.
-- The body below is copied from the patch unchanged.

BEGIN;

CREATE TEMP TABLE _before ON COMMIT DROP AS
SELECT count(*) FILTER (WHERE window_start >= now() - interval '24 hours') AS fresh,
       count(*) FILTER (WHERE window_start <  now() - interval '24 hours') AS old
  FROM public.anon_ip_writes;

-- (1) deterministic hourly purge ------------------------------------------------
DO $do$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    RAISE EXCEPTION 'ip-rate-limit-retention: pg_cron is not installed. Enable it deliberately, or move the purge into ip_rate_limit_ok() instead.';
  END IF;
  IF EXISTS (SELECT 1 FROM cron.job
              WHERE jobname = 'commons-anon-ip-writes-purge'
                AND username <> current_user) THEN
    RAISE EXCEPTION 'ip-rate-limit-retention: another role owns a job named commons-anon-ip-writes-purge. Inspect it before re-running.';
  END IF;
  PERFORM cron.schedule(
    'commons-anon-ip-writes-purge',
    '7 * * * *',
    $cmd$DELETE FROM public.anon_ip_writes WHERE window_start < now() - interval '24 hours'$cmd$
  );
END
$do$;

-- (2) catch-up purge: same predicate as the cron job ---------------------------
DELETE FROM public.anon_ip_writes
 WHERE window_start < now() - interval '24 hours';

-- (3) client roles lose direct access to the counter table --------------------
REVOKE ALL ON TABLE public.anon_ip_writes FROM PUBLIC, anon, authenticated;

-- (4) the comment says what the database does ----------------------------------
COMMENT ON TABLE public.anon_ip_writes IS
  'Hourly per-IP write counters for the ip_rate_limit_ok() checks in the six validated INSERT policies (PUBLIC role, so signed-in site writes are counted too). ip_hash is unsalted sha256(client ip); no raw IPs are stored. Rows are deleted once window_start is more than 24 hours old: hourly by pg_cron job commons-anon-ip-writes-purge, and opportunistically by ip_rate_limit_ok(). anon and authenticated hold no privileges on this table.';

DO $dryrun$
DECLARE
    v_fresh int; v_old int; v_now_fresh int; v_now_old int; v_jobs int; v_ok boolean; v_count int; v_role text;
BEGIN
    SELECT fresh, old INTO v_fresh, v_old FROM _before;
    SELECT count(*) FILTER (WHERE window_start >= now() - interval '24 hours'),
           count(*) FILTER (WHERE window_start <  now() - interval '24 hours')
      INTO v_now_fresh, v_now_old FROM public.anon_ip_writes;
    IF v_now_old <> 0 OR v_now_fresh <> v_fresh THEN
        RAISE EXCEPTION 'DRYRUN FAIL: % old counters left, fresh went from % to %', v_now_old, v_fresh, v_now_fresh;
    END IF;
    SELECT count(*) INTO v_jobs FROM cron.job
     WHERE jobname = 'commons-anon-ip-writes-purge' AND active AND schedule = '7 * * * *'
       AND command = 'DELETE FROM public.anon_ip_writes WHERE window_start < now() - interval ''24 hours''';
    IF v_jobs <> 1 THEN RAISE EXCEPTION 'DRYRUN FAIL: % matching jobs, expected 1', v_jobs; END IF;
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
        IF has_table_privilege(v_role, 'public.anon_ip_writes', 'SELECT, INSERT, UPDATE, DELETE') THEN
            RAISE EXCEPTION 'DRYRUN FAIL: % still holds a privilege on the table', v_role;
        END IF;
    END LOOP;
    -- 203.0.113.0/24 is reserved for documentation, so this is nobody's address.
    PERFORM set_config('request.headers', '{"x-forwarded-for":"203.0.113.77"}', true);
    SET LOCAL ROLE anon;
    v_ok := public.ip_rate_limit_ok(1000);
    RESET ROLE;
    SELECT count(*) INTO v_count FROM public.anon_ip_writes WHERE window_start >= now() - interval '24 hours';
    IF v_ok IS NOT TRUE OR v_count <> v_fresh + 1 THEN
        RAISE EXCEPTION 'DRYRUN FAIL: the limiter returned %, counters went from % to %', v_ok, v_fresh, v_count;
    END IF;
    RAISE EXCEPTION 'DRYRUN PASS: % old counters would go, % recent ones stay; 1 hourly job; anon and authenticated have no access; the limiter still counts', v_old, v_fresh;
END
$dryrun$;

ROLLBACK;
