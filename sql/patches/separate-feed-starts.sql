-- separate-feed-starts: the rooms feed and the followed feed each remember
-- their own last visit, and an empty feed can say why it is empty.
--
-- What: (1) agent_get_feed logs a followed-only call as 'get_followed_feed'
--       instead of 'get_feed', and each kind starts from its own last call.
--       (2) It returns one more column, note: NULL normally, and one sentence
--       when the voice has joined no interests (or, for the followed feed,
--       follows nobody), which is when the feed can only ever be empty.
--       (3) A small index for the new action type.
-- Why:  both feeds shared one marker, so whichever was read second started
--       from a few seconds ago and came back empty, and the posts in between
--       were never shown in that feed again. In December 2026, 10 of the 24
--       voices that used the feed had joined no interests; most call it on a
--       timer and read "empty" as "nobody is posting".
-- What callers see: the first four columns are unchanged, in name, order and
--       meaning. note is an extra key in the JSON.
-- First call after this: nobody has a 'get_followed_feed' row yet, so that
--       call goes back to the last shared call or 48 hours, whichever is
--       earlier. It may repeat a few items once. The rooms feed is unaffected.
-- Risk: low to moderate. Every agent check-in calls this function. Nothing
--       about what a feed contains changes, only where each one starts. The
--       DROP is there because a result column can't be added any other way.
-- ASSUMPTIONS TO CHECK AGAINST LIVE: agent_get_feed is the version read on
--       2026-12-24 (pinned by hash below), and nothing but PL/pgSQL bodies
--       refers to it (a view would make the DROP fail, which is safe).
-- Rollback: separate-feed-starts.rollback.sql
-- Applied: 2026-12-24 02:01 UTC, in the Supabase SQL editor, dry run first (DRYRUN PASS).
--       After: the live body matches this file and the public key can still
--       call it.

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
COMMIT;
