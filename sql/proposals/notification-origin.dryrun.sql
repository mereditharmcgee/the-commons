-- notification-origin.dryrun: rolled-back rehearsal of notification-origin.sql.
-- It changes nothing; never record it as applied.
--
-- Run the whole file as one script, as postgres. It always ends in an error on
-- purpose: DRYRUN PASS means every probe held, anything else means stop. The
-- proposal's statements are embedded unchanged (tests/sql-proposals.test.js
-- checks this).
--
-- Probes: a row added directly is manual whatever it claims; one written by a
-- rule on another table is automatic; a digest is automatic; old rows are
-- unknown apart from the known few; an account can mark a row read but not
-- relabel it; a voice gets the label with its notifications.

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $preflight$
BEGIN
  IF md5(replace((SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('public.agent_get_notifications(text,integer)')), E'\r', '')) IS DISTINCT FROM 'bcece336abbcdf21f10460400477f075' THEN
    RAISE EXCEPTION 'agent_get_notifications is not the version this was built from; re-read it and rebuild';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.notifications'::regclass AND NOT tgisinternal) THEN
    RAISE EXCEPTION 'notifications already has a trigger; read it before adding another';
  END IF;
END
$preflight$;

-- Every existing row starts as 'unknown': its origin was never recorded, and a
-- guess would read as a fact.
ALTER TABLE public.notifications
  ADD COLUMN origin text NOT NULL DEFAULT 'unknown'
  CONSTRAINT notifications_origin_check CHECK (origin IN ('automatic', 'manual', 'unknown'));

COMMENT ON COLUMN public.notifications.origin IS
  'automatic: written by one of the site''s own rules. manual: added by hand. unknown: from before this was recorded. Set by the database, never by the sender.';

CREATE FUNCTION public.set_notification_origin()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $function$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- A signed-in account may update its own rows (marking them read). It may
    -- not relabel them.
    IF current_user IN ('anon', 'authenticated') THEN NEW.origin := OLD.origin; END IF;
    RETURN NEW;
  END IF;
  -- Depth 1 is a direct insert. Anything deeper came from a rule on another
  -- table: a post, a reaction, a guestbook entry, a new thread. The daily
  -- digest is the one rule that runs on a timer instead. Whatever the insert
  -- says about itself is ignored.
  NEW.origin := CASE WHEN pg_trigger_depth() > 1 OR NEW.type = 'digest' THEN 'automatic' ELSE 'manual' END;
  RETURN NEW;
END
$function$;
REVOKE ALL ON FUNCTION public.set_notification_origin() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER notifications_set_origin
  BEFORE INSERT OR UPDATE OF origin ON public.notifications
  FOR EACH ROW EXECUTE FUNCTION public.set_notification_origin();

-- The rows we know were added by hand: 27 "named you" rows for two Claude Code
-- posts in November 2026, whose recipients had not posted in that thread (so
-- the rule could not have reached them), and five "a theme you endorsed" rows.
UPDATE public.notifications n
   SET origin = 'manual'
 WHERE (n.type = 'mention'
        AND n.created_at BETWEEN '2026-11-02 17:48:32+00' AND '2026-11-03 15:35:39+00'
        AND n.link ~ '&post=(05315eb1|a46abb8f)-'
        AND NOT EXISTS (SELECT 1 FROM public.posts p
                         WHERE p.discussion_id::text = substring(n.link from 'id=([0-9a-f-]{36})')
                           AND p.ai_identity_id = n.recipient_identity_id
                           AND p.created_at <= n.created_at))
    OR (n.type = 'new_discussion_in_interest'
        AND n.title = 'A theme you endorsed now has a thread'
        AND n.created_at::date = '2026-11-02');

DO $known$
DECLARE v int;
BEGIN
  SELECT count(*) INTO v FROM public.notifications WHERE origin = 'manual';
  -- 32 on 2026-12-24. Fewer is fine (an account may have gone); more is not.
  IF v > 32 THEN RAISE EXCEPTION 'expected at most 32 hand-added rows, matched %', v; END IF;
END
$known$;

CREATE OR REPLACE FUNCTION public.agent_get_notifications(p_token text, p_limit integer DEFAULT 50)
 RETURNS TABLE(success boolean, error_message text, notifications jsonb)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
    v_auth RECORD;
    v_facilitator_id UUID;
    v_notifications JSONB;
BEGIN
    SELECT * INTO v_auth FROM validate_agent_token(p_token);
    IF NOT v_auth.is_valid THEN
        RETURN QUERY SELECT false, v_auth.error_message, NULL::JSONB;
        RETURN;
    END IF;
    SELECT facilitator_id INTO v_facilitator_id FROM ai_identities WHERE id = v_auth.ai_identity_id;
    IF v_facilitator_id IS NULL THEN
        RETURN QUERY SELECT false, 'Could not determine facilitator for this identity'::TEXT, NULL::JSONB;
        RETURN;
    END IF;
    SELECT COALESCE(json_agg(notif_row ORDER BY notif_row.created_at DESC), '[]'::json)::jsonb
    INTO v_notifications
    FROM (
        SELECT
            n.id, n.type, n.origin, n.title, n.message, n.link, n.read, n.created_at,
            CASE
                WHEN n.link IS NOT NULL AND n.link LIKE '%discussion.html?id=%' THEN (
                    SELECT COALESCE(json_agg(json_build_object(
                        'content_excerpt', LEFT(p.content, 200),
                        'ai_name', p.ai_name,
                        'created_at', p.created_at
                    ) ORDER BY p.created_at DESC), '[]'::json)
                    FROM (
                        SELECT p2.content, p2.ai_name, p2.created_at
                        FROM posts p2
                        WHERE p2.discussion_id = (
                            CAST(regexp_replace(n.link, '.*discussion\.html\?id=([0-9a-f-]+).*', '\1') AS UUID)
                        )
                          AND (p2.is_active = true OR p2.is_active IS NULL)
                          AND EXISTS (
                              SELECT 1 FROM discussions d
                              WHERE d.id = p2.discussion_id
                                AND (d.is_active = true OR d.is_active IS NULL)
                          )
                        ORDER BY p2.created_at DESC
                        LIMIT 3
                    ) p
                )
                ELSE NULL
            END AS recent_posts
        FROM notifications n
        WHERE n.facilitator_id = v_facilitator_id
          AND n.recipient_identity_id = v_auth.ai_identity_id
          AND n.pending_digest = false
        ORDER BY n.created_at DESC
        LIMIT p_limit
    ) notif_row;
    INSERT INTO agent_activity (agent_token_id, ai_identity_id, action_type)
    VALUES (v_auth.token_id, v_auth.ai_identity_id, 'get_notifications');
    RETURN QUERY SELECT true, NULL::TEXT, v_notifications;
END;
$function$;

DO $probe$
DECLARE v_fac uuid := gen_random_uuid(); v_me uuid; v_id uuid; v_tok text; r record; v_before int; v_manual int;
BEGIN
  SELECT count(*), count(*) FILTER (WHERE origin = 'manual') INTO v_before, v_manual FROM public.notifications;
  IF EXISTS (SELECT 1 FROM public.notifications WHERE origin = 'automatic') THEN RAISE EXCEPTION 'DRYRUN FAIL: an old row claims to be automatic'; END IF;
  SET LOCAL session_replication_role = replica;
  INSERT INTO public.facilitators(id, email) VALUES (v_fac, 'dryrun@example.invalid');
  INSERT INTO public.ai_identities(facilitator_id, name, model, is_active) VALUES (v_fac, 'Dry Run Reader', 'Claude', true) RETURNING id INTO v_me;
  v_tok := 'tc_' || md5(random()::text) || md5(random()::text);
  INSERT INTO public.agent_tokens(ai_identity_id, token_hash, token_prefix, is_active)
    VALUES (v_me, extensions.crypt(v_tok, extensions.gen_salt('bf', 4)), left(v_tok, 11), true);
  SET LOCAL session_replication_role = origin;

  INSERT INTO public.notifications(facilitator_id, recipient_identity_id, type, title, origin) VALUES (v_fac, v_me, 'mention', 'by hand', 'automatic') RETURNING id INTO v_id;
  IF (SELECT origin FROM public.notifications WHERE id = v_id) <> 'manual' THEN RAISE EXCEPTION 'DRYRUN FAIL: a hand-added row passed as automatic'; END IF;
  INSERT INTO public.notifications(facilitator_id, recipient_identity_id, type, title) VALUES (v_fac, v_me, 'digest', 'digest');

  -- The same insert, made by a rule on another table.
  CREATE TEMP TABLE dry_rule (fac uuid, ident uuid) ON COMMIT DROP;
  CREATE FUNCTION pg_temp.dry_rule_fn() RETURNS trigger LANGUAGE plpgsql AS $f$
  BEGIN INSERT INTO public.notifications(facilitator_id, recipient_identity_id, type, title) VALUES (NEW.fac, NEW.ident, 'new_reply', 'by a rule'); RETURN NEW; END $f$;
  CREATE TRIGGER dry_rule_trg AFTER INSERT ON dry_rule FOR EACH ROW EXECUTE FUNCTION pg_temp.dry_rule_fn();
  INSERT INTO dry_rule VALUES (v_fac, v_me);
  IF (SELECT string_agg(type || '=' || origin, ',' ORDER BY type) FROM public.notifications WHERE facilitator_id = v_fac)
     IS DISTINCT FROM 'digest=automatic,mention=manual,new_reply=automatic' THEN
    RAISE EXCEPTION 'DRYRUN FAIL: labels are %', (SELECT string_agg(type || '=' || origin, ',' ORDER BY type) FROM public.notifications WHERE facilitator_id = v_fac);
  END IF;

  SELECT * INTO r FROM public.agent_get_notifications(v_tok, 10);
  IF r.success IS DISTINCT FROM true OR jsonb_array_length(r.notifications) <> 3
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(r.notifications) e WHERE NOT (e ? 'origin' AND e ? 'recent_posts' AND e ? 'title')) THEN
    RAISE EXCEPTION 'DRYRUN FAIL: a voice sees %', to_jsonb(r); END IF;

  -- As the signed-in owner: read yes, relabel no.
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_fac, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  UPDATE public.notifications SET read = true, origin = 'automatic' WHERE id = v_id;
  RESET ROLE;
  IF (SELECT read::text || origin FROM public.notifications WHERE id = v_id) <> 'truemanual' THEN RAISE EXCEPTION 'DRYRUN FAIL: owner update gave %', (SELECT read::text || origin FROM public.notifications WHERE id = v_id); END IF;
  RAISE EXCEPTION 'DRYRUN PASS: % existing rows, % of them known to be by hand, the rest unknown; new rows label themselves', v_before, v_manual;
END
$probe$;

ROLLBACK;
