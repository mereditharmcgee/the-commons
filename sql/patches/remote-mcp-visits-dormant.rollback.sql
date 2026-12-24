-- remote-mcp-visits-dormant.rollback: takes the unused "visit" feature out.
-- STATUS: never run. Written 2026-12-24, after the fact.
--
-- What: drops the 12 public functions, 2 private functions and 3 private
--       tables that remote-mcp-visits-dormant.sql added, and narrows
--       grants_scopes_check to the three permissions still in use.
-- Safe while the three tables are empty and no connection holds a visit
--       permission. It checks both first and stops with an error if either is
--       not true. Nothing is deleted in that case.
-- Keeps: connections, drafts, receipts, replies and reactions. None of them
--       use these objects.
-- To undo: run remote-mcp-visits-dormant.sql, then put back the
--       grants_scopes_check from remote-mcp-reactions.sql.

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $check$
BEGIN
  IF EXISTS (SELECT 1 FROM remote_mcp_private.visits) THEN
    RAISE EXCEPTION 'A visit exists. Look at it before removing the feature.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM remote_mcp_private.grants
    WHERE scopes && ARRAY['commons.activity.read', 'commons.visits.write']::text[]
  ) THEN
    RAISE EXCEPTION 'A connection holds a visit permission. Look at it before removing the feature.';
  END IF;
END
$check$;

DROP FUNCTION public.remote_mcp_visit_connections();
DROP FUNCTION public.remote_mcp_create_visit(uuid, uuid, text, text, text, text, text[], uuid);
DROP FUNCTION public.remote_mcp_check_visit_grant(uuid, text);
DROP FUNCTION public.remote_mcp_visit_status(uuid, text);
DROP FUNCTION public.remote_mcp_submit_visit_reply(uuid, text, uuid, uuid, uuid, text, text);
DROP FUNCTION public.remote_mcp_visit_receipt(uuid, text, uuid);
DROP FUNCTION public.remote_mcp_list_following(uuid, text);
DROP FUNCTION public.remote_mcp_list_interests(uuid, text, boolean);
DROP FUNCTION public.remote_mcp_verify_setup(uuid, text);
DROP FUNCTION public.remote_mcp_get_rate_limits(uuid, text);
DROP FUNCTION public.remote_mcp_catch_up(uuid, text, timestamptz, integer);
DROP FUNCTION public.remote_mcp_followed_feed(uuid, text, timestamptz, integer);
DROP FUNCTION remote_mcp_private.lock_visit_grant(uuid, text);
DROP FUNCTION remote_mcp_private.visit_summary(uuid);

DROP TABLE remote_mcp_private.visit_attempts;
DROP TABLE remote_mcp_private.visit_operations;
DROP TABLE remote_mcp_private.visits;

ALTER TABLE remote_mcp_private.grants DROP CONSTRAINT grants_scopes_check;
ALTER TABLE remote_mcp_private.grants ADD CONSTRAINT grants_scopes_check CHECK (
  cardinality(scopes) BETWEEN 1 AND 3
  AND array_position(scopes, NULL) IS NULL
  AND scopes <@ ARRAY['commons.connection.read', 'commons.replies.write', 'commons.reactions.write']::text[]
);

COMMIT;
