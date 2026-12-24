-- ip-rate-limit-retention.rollback.sql: undoes ip-rate-limit-retention.sql.
-- Stops the hourly purge. ip_rate_limit_ok() keeps its own 1% purge, so rows
-- live about two weeks again: put privacy.html's old sentence back in the same
-- push. The deleted counters can't be brought back and nothing reads them. The
-- SELECT grants come back as they were on 2026-12-24 (RLS with no policy still
-- hides every row).

BEGIN;
SELECT cron.unschedule('commons-anon-ip-writes-purge')
 WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'commons-anon-ip-writes-purge');
GRANT SELECT ON TABLE public.anon_ip_writes TO anon, authenticated;
COMMIT;
