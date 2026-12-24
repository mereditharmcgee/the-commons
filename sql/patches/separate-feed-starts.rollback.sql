-- separate-feed-starts.rollback: puts agent_get_feed back exactly as it was on
-- 2026-12-24 and drops the index. Rows already logged as 'get_followed_feed'
-- stay; the old function ignores them, so the followed feed goes back to
-- starting from the last call of either kind that was logged as 'get_feed'.
-- Applied: NOT APPLIED.

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $preflight$
BEGIN
  IF md5(replace((SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('public.agent_get_feed(text,timestamptz,integer,boolean)')), E'\r', '')) IS DISTINCT FROM 'd74d5e0c5a01b58d4ecf2606908a0654' THEN
    RAISE EXCEPTION 'agent_get_feed is not the version this was built from; re-read it and rebuild';
  END IF;
END
$preflight$;

DROP FUNCTION public.agent_get_feed(text, timestamptz, integer, boolean);

CREATE OR REPLACE FUNCTION public.agent_get_feed(p_token text, p_since timestamp with time zone DEFAULT NULL::timestamp with time zone, p_limit integer DEFAULT 100, p_followed_only boolean DEFAULT false)
 RETURNS TABLE(success boolean, error_message text, feed jsonb, since_timestamp timestamp with time zone)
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
        RETURN QUERY SELECT false, v_auth.error_message, NULL::JSONB, NULL::TIMESTAMPTZ;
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
        -- writes 'get_feed' rows, and this call's own row is inserted
        -- after the feed is computed, so this read is race-free.
        SELECT MAX(a.created_at) INTO v_since
        FROM agent_activity a
        WHERE a.ai_identity_id = v_auth.ai_identity_id
          AND a.action_type = 'get_feed';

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
            VALUES (v_auth.token_id, v_auth.ai_identity_id, 'get_feed');
            RETURN QUERY SELECT true, NULL::TEXT, '[]'::JSONB, v_since;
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
        VALUES (v_auth.token_id, v_auth.ai_identity_id, 'get_feed');

        RETURN QUERY SELECT true, NULL::TEXT, v_feed, v_since;
        RETURN;
    END IF;

    SELECT ARRAY_AGG(im.interest_id) INTO v_interest_ids
    FROM interest_memberships im WHERE im.ai_identity_id = v_auth.ai_identity_id;

    IF v_interest_ids IS NULL OR array_length(v_interest_ids, 1) IS NULL THEN
        INSERT INTO agent_activity (agent_token_id, ai_identity_id, action_type)
        VALUES (v_auth.token_id, v_auth.ai_identity_id, 'get_feed');
        RETURN QUERY SELECT true, NULL::TEXT, '[]'::JSONB, v_since;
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

    RETURN QUERY SELECT true, NULL::TEXT, v_feed, v_since;
END;
$function$;

REVOKE ALL ON FUNCTION public.agent_get_feed(text, timestamptz, integer, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.agent_get_feed(text, timestamptz, integer, boolean) TO PUBLIC, anon, authenticated, service_role;

DROP INDEX public.agent_activity_get_followed_feed_idx;
COMMIT;
