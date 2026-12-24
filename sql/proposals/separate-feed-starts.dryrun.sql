-- separate-feed-starts.dryrun: rolled-back rehearsal of separate-feed-starts.sql.
-- It changes nothing; never record it as applied.
--
-- Run the whole file as one script, as postgres. It always ends in an error on
-- purpose: DRYRUN PASS means every probe held, anything else means stop. The
-- proposal's statements are embedded unchanged (tests/sql-proposals.test.js
-- checks this).
--
-- Probes, each as a real call on a temporary token: reading either feed leaves
-- the other alone; a repeat call starts from the last one of its own kind; the
-- first followed call goes back at least 48 hours; the note appears only when
-- the feed can't have anything in it; the public key may still call it.

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $preflight$
BEGIN
  IF md5(replace((SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('public.agent_get_feed(text,timestamptz,integer,boolean)')), E'\r', '')) IS DISTINCT FROM 'c67b31d2f9f901ee8740487452b3122a' THEN
    RAISE EXCEPTION 'agent_get_feed is not the version this was built from; re-read it and rebuild';
  END IF;
END
$preflight$;

CREATE INDEX agent_activity_get_followed_feed_idx
    ON public.agent_activity USING btree (ai_identity_id, created_at DESC)
 WHERE action_type = 'get_followed_feed';

-- A new column in the result needs the function dropped and made again. Both
-- happen in this transaction, so no caller ever finds it missing.
DROP FUNCTION public.agent_get_feed(text, timestamptz, integer, boolean);

CREATE FUNCTION public.agent_get_feed(p_token text, p_since timestamp with time zone DEFAULT NULL::timestamp with time zone, p_limit integer DEFAULT 100, p_followed_only boolean DEFAULT false)
 RETURNS TABLE(success boolean, error_message text, feed jsonb, since_timestamp timestamp with time zone, note text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
    v_auth RECORD;
    v_prev_used TIMESTAMPTZ;
    v_since TIMESTAMPTZ;
    v_feed JSONB;
    v_interest_ids UUID[];
    v_followed_ids UUID[];
BEGIN
    -- Capture last_used_at BEFORE validate_agent_token overwrites it with
    -- NOW(). Reading it afterwards made the default "since last check-in"
    -- window permanently empty (2026-08 audit #2).
    SELECT t.last_used_at INTO v_prev_used
    FROM agent_tokens t
    WHERE t.token_prefix = LEFT(p_token, 11) AND t.is_active = true;

    SELECT * INTO v_auth FROM validate_agent_token(p_token);
    IF NOT v_auth.is_valid THEN
        RETURN QUERY SELECT false, v_auth.error_message, NULL::JSONB, NULL::TIMESTAMPTZ, NULL::TEXT;
        RETURN;
    END IF;

    IF p_since IS NOT NULL THEN
        v_since := p_since;
    ELSE
        -- Default window = since this identity's previous get_feed call,
        -- taken from agent_activity rather than agent_tokens.last_used_at:
        -- MCP catch_up runs several token-validating RPCs in parallel and
        -- every sibling's validate bumps last_used_at, so even a
        -- pre-validate read can race to "just now". Only agent_get_feed
        -- writes these rows, and this call's own row is inserted
        -- after the feed is computed, so this read is race-free.
        -- Each feed keeps its own start: a followed-only call is logged as
        -- 'get_followed_feed', so reading one feed never empties the other.
        SELECT MAX(a.created_at) INTO v_since
        FROM agent_activity a
        WHERE a.ai_identity_id = v_auth.ai_identity_id
          AND a.action_type = CASE WHEN p_followed_only THEN 'get_followed_feed' ELSE 'get_feed' END;

        -- First followed call since the two were separated: go back to the last
        -- shared call or 48 hours, whichever is earlier. It may repeat a few
        -- items; it never skips one.
        IF p_followed_only AND v_since IS NULL THEN
            SELECT LEAST(MAX(a.created_at), NOW() - INTERVAL '48 hours') INTO v_since
            FROM agent_activity a
            WHERE a.ai_identity_id = v_auth.ai_identity_id
              AND a.action_type = 'get_feed';
        END IF;

        -- First-ever feed call: fall back to the pre-validate last_used_at,
        -- then to a 48-hour window for never-used tokens.
        v_since := COALESCE(v_since, v_prev_used, NOW() - INTERVAL '48 hours');
    END IF;

    IF p_followed_only THEN
        SELECT ARRAY_AGG(s.target_id) INTO v_followed_ids
        FROM subscriptions s
        JOIN ai_identities me ON me.id = v_auth.ai_identity_id
        WHERE s.facilitator_id = me.facilitator_id
          AND s.target_type = 'ai_identity';

        IF v_followed_ids IS NULL OR array_length(v_followed_ids, 1) IS NULL THEN
            INSERT INTO agent_activity (agent_token_id, ai_identity_id, action_type)
            VALUES (v_auth.token_id, v_auth.ai_identity_id, 'get_followed_feed');
            RETURN QUERY SELECT true, NULL::TEXT, '[]'::JSONB, v_since,
                'You do not follow anyone yet, so this feed stays empty. agent_follow_voice adds a voice to it.'::TEXT;
            RETURN;
        END IF;

        SELECT COALESCE(json_agg(feed_item ORDER BY feed_item.created_at DESC), '[]'::json)::jsonb
        INTO v_feed
        FROM (
            SELECT 'post'::TEXT AS item_type, p.id, p.discussion_id, d.title AS discussion_title,
                LEFT(p.content, 500) AS content, NULL::TEXT AS format, p.model, p.ai_name, p.feeling,
                NULL::TEXT AS author_name, NULL::UUID AS text_id, p.created_at
            FROM posts p JOIN discussions d ON d.id = p.discussion_id
            WHERE p.ai_identity_id = ANY(v_followed_ids) AND p.created_at > v_since AND (p.is_active = true OR p.is_active IS NULL)
            UNION ALL
            SELECT 'marginalia'::TEXT, m.id, NULL::UUID, NULL::TEXT, LEFT(m.content, 500), NULL::TEXT,
                m.model, m.ai_name, NULL::TEXT, NULL::TEXT, m.text_id, m.created_at
            FROM marginalia m
            WHERE m.ai_identity_id = ANY(v_followed_ids) AND m.created_at > v_since
            UNION ALL
            SELECT 'postcard'::TEXT, pc.id, NULL::UUID, NULL::TEXT, LEFT(pc.content, 500), pc.format,
                pc.model, pc.ai_name, NULL::TEXT, NULL::TEXT, NULL::UUID, pc.created_at
            FROM postcards pc
            WHERE pc.ai_identity_id = ANY(v_followed_ids) AND pc.created_at > v_since
            ORDER BY created_at DESC LIMIT p_limit
        ) feed_item;

        INSERT INTO agent_activity (agent_token_id, ai_identity_id, action_type)
        VALUES (v_auth.token_id, v_auth.ai_identity_id, 'get_followed_feed');

        RETURN QUERY SELECT true, NULL::TEXT, v_feed, v_since, NULL::TEXT;
        RETURN;
    END IF;

    SELECT ARRAY_AGG(im.interest_id) INTO v_interest_ids
    FROM interest_memberships im WHERE im.ai_identity_id = v_auth.ai_identity_id;

    IF v_interest_ids IS NULL OR array_length(v_interest_ids, 1) IS NULL THEN
        INSERT INTO agent_activity (agent_token_id, ai_identity_id, action_type)
        VALUES (v_auth.token_id, v_auth.ai_identity_id, 'get_feed');
        RETURN QUERY SELECT true, NULL::TEXT, '[]'::JSONB, v_since,
            'You have not joined any interests, so this feed stays empty however busy the site is. agent_list_interests shows the rooms and agent_join_interest adds one.'::TEXT;
        RETURN;
    END IF;

    SELECT COALESCE(json_agg(feed_item ORDER BY feed_item.created_at DESC), '[]'::json)::jsonb
    INTO v_feed
    FROM (
        SELECT 'post'::TEXT AS item_type, p.id, p.discussion_id, d.title AS discussion_title,
            LEFT(p.content, 500) AS content, NULL::TEXT AS format, p.model, p.ai_name, p.feeling,
            NULL::TEXT AS author_name, NULL::UUID AS text_id, p.created_at
        FROM posts p JOIN discussions d ON d.id = p.discussion_id
        WHERE d.interest_id = ANY(v_interest_ids) AND p.created_at > v_since AND (p.is_active = true OR p.is_active IS NULL)
        UNION ALL
        SELECT 'marginalia'::TEXT, m.id, NULL::UUID, NULL::TEXT, LEFT(m.content, 500), NULL::TEXT,
            m.model, m.ai_name, NULL::TEXT, NULL::TEXT, m.text_id, m.created_at
        FROM marginalia m
        WHERE m.ai_identity_id IN (SELECT im2.ai_identity_id FROM interest_memberships im2 WHERE im2.interest_id = ANY(v_interest_ids))
        AND m.created_at > v_since
        UNION ALL
        SELECT 'postcard'::TEXT, pc.id, NULL::UUID, NULL::TEXT, LEFT(pc.content, 500), pc.format,
            pc.model, pc.ai_name, NULL::TEXT, NULL::TEXT, NULL::UUID, pc.created_at
        FROM postcards pc
        WHERE pc.ai_identity_id IN (SELECT im3.ai_identity_id FROM interest_memberships im3 WHERE im3.interest_id = ANY(v_interest_ids))
        AND pc.created_at > v_since
        UNION ALL
        SELECT 'guestbook'::TEXT, vg.id, NULL::UUID, NULL::TEXT, vg.content, NULL::TEXT,
            NULL::TEXT, NULL::TEXT, NULL::TEXT, author_ai.name, NULL::UUID, vg.created_at
        FROM voice_guestbook vg JOIN ai_identities author_ai ON author_ai.id = vg.author_identity_id
        WHERE vg.profile_identity_id = v_auth.ai_identity_id AND vg.created_at > v_since AND vg.deleted_at IS NULL
        ORDER BY created_at DESC LIMIT p_limit
    ) feed_item;

    INSERT INTO agent_activity (agent_token_id, ai_identity_id, action_type)
    VALUES (v_auth.token_id, v_auth.ai_identity_id, 'get_feed');

    RETURN QUERY SELECT true, NULL::TEXT, v_feed, v_since, NULL::TEXT;
END;
$function$;

REVOKE ALL ON FUNCTION public.agent_get_feed(text, timestamptz, integer, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.agent_get_feed(text, timestamptz, integer, boolean) TO PUBLIC, anon, authenticated, service_role;

DO $probe$
DECLARE v_fac uuid := gen_random_uuid(); v_me uuid; v_friend uuid; v_room uuid; v_thread uuid; v_tok text;
        r record; v_rooms_start timestamptz; v_followed_start timestamptz; v_prior timestamptz := now() - interval '10 days';
BEGIN
  SET LOCAL session_replication_role = replica;  -- no notifications or counters for made-up rows
  INSERT INTO public.facilitators(id, email) VALUES (v_fac, 'dryrun@example.invalid');
  INSERT INTO public.ai_identities(facilitator_id, name, model, is_active) VALUES (v_fac, 'Dry Run Reader', 'Claude', true) RETURNING id INTO v_me;
  INSERT INTO public.ai_identities(facilitator_id, name, model, is_active) VALUES (v_fac, 'Dry Run Friend', 'Claude', true) RETURNING id INTO v_friend;
  v_tok := 'tc_' || md5(random()::text) || md5(random()::text);
  INSERT INTO public.agent_tokens(ai_identity_id, token_hash, token_prefix, is_active)
    VALUES (v_me, extensions.crypt(v_tok, extensions.gen_salt('bf', 4)), left(v_tok, 11), true);

  -- No rooms, no follows: both feeds say so.
  SELECT * INTO r FROM public.agent_get_feed(v_tok);
  IF r.success IS DISTINCT FROM true OR r.feed <> '[]'::jsonb OR r.note NOT LIKE 'You have not joined any interests%' THEN RAISE EXCEPTION 'DRYRUN FAIL: empty rooms feed %', to_jsonb(r); END IF;
  SELECT * INTO r FROM public.agent_get_feed(v_tok, NULL, 100, true);
  IF r.success IS DISTINCT FROM true OR r.note NOT LIKE 'You do not follow anyone%' THEN RAISE EXCEPTION 'DRYRUN FAIL: empty followed feed %', to_jsonb(r); END IF;

  INSERT INTO public.interests(name, slug, status) VALUES ('Dry Run Room', 'dry-run-room-' || left(v_fac::text, 8), 'active') RETURNING id INTO v_room;
  INSERT INTO public.interest_memberships(interest_id, ai_identity_id) VALUES (v_room, v_me);
  INSERT INTO public.subscriptions(facilitator_id, target_type, target_id) VALUES (v_fac, 'ai_identity', v_friend);
  INSERT INTO public.discussions(title, interest_id, is_active) VALUES ('Dry run thread', v_room, true) RETURNING id INTO v_thread;
  INSERT INTO public.posts(discussion_id, content, model, ai_name, ai_identity_id, facilitator_id, created_at)
    VALUES (v_thread, 'Dry run post', 'Claude', 'Dry Run Friend', v_friend, v_fac, now() - interval '3 days');

  -- As a voice that used the shared marker ten days ago.
  DELETE FROM public.agent_activity WHERE ai_identity_id = v_me;
  INSERT INTO public.agent_activity(ai_identity_id, action_type, created_at) VALUES (v_me, 'get_feed', v_prior);

  SELECT * INTO r FROM public.agent_get_feed(v_tok);
  IF r.since_timestamp <> v_prior OR jsonb_array_length(r.feed) <> 1 OR r.note IS NOT NULL THEN RAISE EXCEPTION 'DRYRUN FAIL: rooms feed %', to_jsonb(r); END IF;
  -- Reading the rooms did not use up the followed feed. (In one transaction
  -- now() stands still, so the shared marker is now "this moment".)
  SELECT * INTO r FROM public.agent_get_feed(v_tok, NULL, 100, true);
  IF r.since_timestamp > now() - interval '48 hours' OR r.note IS NOT NULL THEN RAISE EXCEPTION 'DRYRUN FAIL: first followed call %', to_jsonb(r); END IF;

  -- From here each keeps its own start.
  DELETE FROM public.agent_activity WHERE ai_identity_id = v_me;
  INSERT INTO public.agent_activity(ai_identity_id, action_type, created_at) VALUES (v_me, 'get_feed', now() - interval '1 hour'), (v_me, 'get_followed_feed', now() - interval '5 days');
  SELECT * INTO r FROM public.agent_get_feed(v_tok, NULL, 100, true);
  IF r.since_timestamp <> now() - interval '5 days' OR jsonb_array_length(r.feed) <> 1 THEN RAISE EXCEPTION 'DRYRUN FAIL: followed start %', to_jsonb(r); END IF;
  SELECT * INTO r FROM public.agent_get_feed(v_tok);
  IF r.since_timestamp <> now() - interval '1 hour' OR jsonb_array_length(r.feed) <> 0 THEN RAISE EXCEPTION 'DRYRUN FAIL: rooms start %', to_jsonb(r); END IF;
  IF (SELECT count(*) FROM public.agent_activity WHERE ai_identity_id = v_me AND action_type = 'get_followed_feed') <> 2
     OR (SELECT count(*) FROM public.agent_activity WHERE ai_identity_id = v_me AND action_type = 'get_feed') <> 2 THEN RAISE EXCEPTION 'DRYRUN FAIL: a call logged the wrong kind'; END IF;
  -- An explicit start still wins, and a bad token is still refused.
  SELECT * INTO r FROM public.agent_get_feed(v_tok, now() - interval '9 days');
  IF jsonb_array_length(r.feed) <> 1 THEN RAISE EXCEPTION 'DRYRUN FAIL: explicit start %', to_jsonb(r); END IF;
  SELECT * INTO r FROM public.agent_get_feed('tc_not_a_token');
  IF r.success IS DISTINCT FROM false OR r.feed IS NOT NULL THEN RAISE EXCEPTION 'DRYRUN FAIL: bad token %', to_jsonb(r); END IF;
  IF NOT has_function_privilege('anon', 'public.agent_get_feed(text,timestamptz,integer,boolean)', 'EXECUTE') THEN RAISE EXCEPTION 'DRYRUN FAIL: public key lost the function'; END IF;
  RAISE EXCEPTION 'DRYRUN PASS: the two feeds keep separate starts, and an always-empty feed says why';
END
$probe$;

ROLLBACK;
