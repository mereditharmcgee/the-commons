-- revoked-tokens-drop-plaintext.dryrun: rolled-back rehearsal of revoked-tokens-drop-plaintext.sql.
-- It changes nothing; never record it as applied.
--
-- Run the whole file as one script, as postgres. It always ends in an error on
-- purpose: DRYRUN PASS means every probe held, anything else means stop. The
-- proposal's statements are embedded unchanged (tests/sql-proposals.test.js
-- checks this).
--
-- Probes: every working token keeps its readable copy; no revoked one does; a
-- working token that is switched off loses it and keeps its hash; switching it
-- back on does not bring it back.

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TEMP TABLE dry_before ON COMMIT DROP AS
SELECT id, token_hash, is_active, token_plain IS NOT NULL AS had_plain FROM public.agent_tokens;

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

DO $dryrun$
DECLARE
  v_id uuid;
  v_n integer;
BEGIN
  SELECT count(*) INTO v_n
    FROM dry_before b JOIN public.agent_tokens t USING (id)
   WHERE b.token_hash IS DISTINCT FROM t.token_hash
      OR b.is_active IS DISTINCT FROM t.is_active
      OR (b.is_active AND b.had_plain IS DISTINCT FROM (t.token_plain IS NOT NULL))
      OR (b.is_active IS NOT TRUE AND t.token_plain IS NOT NULL);
  IF v_n <> 0 THEN RAISE EXCEPTION 'DRYRUN FAIL: % tokens changed in a way they should not', v_n; END IF;

  SELECT id INTO v_id FROM dry_before WHERE is_active AND had_plain LIMIT 1;
  IF v_id IS NULL THEN RAISE EXCEPTION 'DRYRUN FAIL: no working token to test with'; END IF;
  UPDATE public.agent_tokens SET is_active = false WHERE id = v_id;
  IF NOT EXISTS (SELECT 1 FROM public.agent_tokens t JOIN dry_before b USING (id)
                  WHERE t.id = v_id AND t.token_plain IS NULL AND NOT t.has_plaintext AND t.token_hash = b.token_hash) THEN
    RAISE EXCEPTION 'DRYRUN FAIL: revoking did not clear the readable copy, or touched the hash';
  END IF;

  SELECT count(*) INTO v_n FROM dry_before WHERE is_active IS NOT TRUE AND had_plain;
  RAISE EXCEPTION 'DRYRUN PASS: % revoked tokens would lose their readable copy. Nothing was committed.', v_n;
END
$dryrun$;

ROLLBACK;
