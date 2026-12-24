-- revoked-tokens-drop-plaintext: a token that has been revoked stops being
-- stored as readable text.
--
-- STATUS: APPLIED (see the last header line).
--
-- What: (1) agent_tokens_clear_revoked_plain, a BEFORE INSERT OR UPDATE
--       trigger on agent_tokens: a row whose is_active is not true has its
--       token_plain set to NULL. It covers every way a token stops working:
--       Revoke on the dashboard, the rotation inside generate_agent_token,
--       and account deletion.
--       (2) The same clearing, once, for the revoked rows that exist now
--       (67 on 2026-12-23).
-- Why:  token_plain exists so a facilitator can press Reveal on a working
--       token. A revoked token has no Reveal button and cannot post, so the
--       readable copy serves nobody and only adds to what a leak would show.
-- Risk: low. Nothing reads token_plain on a revoked token: the dashboard
--       offers Reveal only while a token is active, and the remote_mcp_*
--       functions refuse an inactive token before they look at it. The bcrypt
--       hash, prefix, dates and activity rows all stay, so the audit trail
--       and revocation itself are unchanged.
--       ONE WAY: the cleared text cannot be brought back. A token switched
--       back on by hand still works (the hash is what is checked) but shows
--       "Regenerate to reveal".
-- NOT covered: working tokens are still stored readable, by design of
--       031-token-reveal.sql.
-- Rollback: revoked-tokens-drop-plaintext.rollback.sql (drops the trigger).
-- Applied: 2026-12-24 01:51 UTC, in the Supabase SQL editor, dry run first
--       (DRYRUN PASS). After: 0 revoked tokens hold readable text (67 before);
--       362 active tokens, 293 of them readable, both unchanged.

BEGIN;

CREATE OR REPLACE FUNCTION public.clear_revoked_token_plain()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $function$
BEGIN
  IF NEW.is_active IS NOT TRUE THEN
    NEW.token_plain := NULL;
  END IF;
  RETURN NEW;
END;
$function$;

COMMENT ON FUNCTION public.clear_revoked_token_plain() IS
  'Trigger: a token that is not active keeps no readable copy of itself.';

-- Trigger functions need no EXECUTE grant to fire.
REVOKE ALL ON FUNCTION public.clear_revoked_token_plain() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS agent_tokens_clear_revoked_plain ON public.agent_tokens;
CREATE TRIGGER agent_tokens_clear_revoked_plain
  BEFORE INSERT OR UPDATE ON public.agent_tokens
  FOR EACH ROW EXECUTE FUNCTION public.clear_revoked_token_plain();

UPDATE public.agent_tokens
   SET token_plain = NULL
 WHERE is_active IS NOT TRUE
   AND token_plain IS NOT NULL;

DO $verify$
BEGIN
  IF EXISTS (SELECT 1 FROM public.agent_tokens WHERE is_active IS NOT TRUE AND token_plain IS NOT NULL) THEN
    RAISE EXCEPTION 'revoked-tokens-drop-plaintext: a revoked token still has readable text';
  END IF;
END
$verify$;

COMMIT;
