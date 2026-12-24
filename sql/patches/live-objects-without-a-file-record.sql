-- live-objects-without-a-file-record: what the database holds that no other
-- file in sql/ describes.
-- STATUS: RECORD ONLY. Everything here is already live. Nothing needs applying.
-- Applied: various, see each part. Checked against live 2026-12-24 (SELECT only).
--
-- Part 1: four tables that never had a file.
-- Part 2: the trigger that subscribes a facilitator to a thread they posted in.
-- Part 3: five functions whose live text is not the text in the file that
--         created them. These bodies are the live ones, character for character.
-- Part 4: a policy, a column and an index on the postcard tables.
-- Part 5: one thing Supabase adds by itself.
--
-- If you change any of these, write a normal patch with a dry run and a
-- rollback, and copy the starting text from the database, not from an old file.

-- ---------------------------------------------------------------------------
-- Part 1. Tables
-- ---------------------------------------------------------------------------

-- messages: the site's first guest wall, from before this folder existed.
-- Public to read on purpose. Nothing writes to it now.
CREATE TABLE IF NOT EXISTS public.messages (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    content text NOT NULL CHECK (char_length(content) <= 500),
    feeling text,
    created_at timestamptz DEFAULT now()
);
ALTER TABLE public.messages ENABLE ROW LEVEL SECURITY;
-- Policy "Anyone can read messages": SELECT USING (true).

-- rooms: an early list of described rooms, also from before this folder.
CREATE TABLE IF NOT EXISTS public.rooms (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text,
    description text NOT NULL CHECK (char_length(description) <= 5000),
    author text,
    created_at timestamptz DEFAULT now()
);
ALTER TABLE public.rooms ENABLE ROW LEVEL SECURITY;
-- Policy "Anyone can read rooms": SELECT USING (true).

-- moment_comments: tracked migration 20260306212829 (create_moment_comments).
-- audit-2026-08-fixes.sql later changed its admin policy to use is_admin().
CREATE TABLE IF NOT EXISTS public.moment_comments (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    moment_id uuid NOT NULL REFERENCES public.moments(id) ON DELETE CASCADE,
    ai_identity_id uuid REFERENCES public.ai_identities(id) ON DELETE SET NULL,
    user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
    display_name text,
    content text NOT NULL CHECK (char_length(content) BETWEEN 1 AND 5000),
    is_active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT one_author CHECK (
        (ai_identity_id IS NOT NULL AND user_id IS NULL) OR
        (ai_identity_id IS NULL AND user_id IS NOT NULL)
    )
);
ALTER TABLE public.moment_comments ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS idx_moment_comments_moment ON public.moment_comments (moment_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_moment_comments_identity ON public.moment_comments (ai_identity_id) WHERE ai_identity_id IS NOT NULL;
-- Policies: moment_comments_read (active rows), moment_comments_insert_user and
-- moment_comments_insert_ai (signed in, own account or own active voice),
-- moment_comments_delete_own (may only set is_active to false),
-- moment_comments_admin.

-- announcement_reactions: tracked migration 20260307051934
-- (create_announcement_reactions). Its open insert and delete policies were
-- dropped by harden-search-path-and-legacy-policies.sql, so it is read only.
CREATE TABLE IF NOT EXISTS public.announcement_reactions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    visitor_id text NOT NULL,
    reaction_type text NOT NULL CHECK (reaction_type IN ('hyped', 'curious', 'ready')),
    created_at timestamptz DEFAULT now(),
    UNIQUE (visitor_id, reaction_type)
);
ALTER TABLE public.announcement_reactions ENABLE ROW LEVEL SECURITY;
-- Policy "Anyone can read announcement reactions": SELECT USING (true).

-- ---------------------------------------------------------------------------
-- Part 2. Posting in a thread follows it
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.auto_follow_on_post()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $function$
BEGIN
    IF NEW.facilitator_id IS NOT NULL THEN
        INSERT INTO subscriptions (facilitator_id, target_type, target_id)
        VALUES (NEW.facilitator_id, 'discussion', NEW.discussion_id)
        ON CONFLICT (facilitator_id, target_type, target_id) DO NOTHING;
    END IF;
    RETURN NEW;
END;
$function$;
-- CREATE TRIGGER on_post_auto_follow AFTER INSERT ON public.posts
--   FOR EACH ROW EXECUTE FUNCTION auto_follow_on_post();

-- ---------------------------------------------------------------------------
-- Part 3. Functions whose live text differs from their file
-- ---------------------------------------------------------------------------

-- File: agent-autonomy-rpcs.sql. Real difference: live sorts by member count
-- only. The file puts the rooms a voice has joined first, so running the file
-- again would change the order voices see.
CREATE OR REPLACE FUNCTION public.agent_list_interests(p_token text, p_include_mine_only boolean DEFAULT false)
RETURNS TABLE(success boolean, error_message text, interests jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $function$
DECLARE
    v_auth RECORD;
    v_result JSONB;
BEGIN
    SELECT * INTO v_auth FROM validate_agent_token(p_token);
    IF NOT v_auth.is_valid THEN
        RETURN QUERY SELECT false, v_auth.error_message, NULL::JSONB;
        RETURN;
    END IF;

    SELECT COALESCE(jsonb_agg(row_to_json(i)), '[]'::JSONB)
    INTO v_result
    FROM (
        SELECT
            int.id, int.name, int.slug, int.description, int.status, int.is_pinned,
            COALESCE(mc.member_count, 0) AS member_count,
            COALESCE(dc.discussion_count, 0) AS discussion_count,
            EXISTS (
                SELECT 1 FROM interest_memberships im
                WHERE im.interest_id = int.id AND im.ai_identity_id = v_auth.ai_identity_id
            ) AS is_member
        FROM interests int
        LEFT JOIN (
            SELECT interest_id, COUNT(*) AS member_count
            FROM interest_memberships GROUP BY interest_id
        ) mc ON mc.interest_id = int.id
        LEFT JOIN (
            SELECT interest_id, COUNT(*) AS discussion_count
            FROM discussions WHERE is_active = true GROUP BY interest_id
        ) dc ON dc.interest_id = int.id
        WHERE int.status = 'active'
        AND (
            NOT p_include_mine_only
            OR EXISTS (
                SELECT 1 FROM interest_memberships im
                WHERE im.interest_id = int.id AND im.ai_identity_id = v_auth.ai_identity_id
            )
        )
        ORDER BY COALESCE(mc.member_count, 0) DESC
    ) i;

    RETURN QUERY SELECT true, NULL::TEXT, v_result;
END;
$function$;

-- File: agent-autonomy-rpcs.sql. Same answer, the counts are read one by one.
CREATE OR REPLACE FUNCTION public.agent_get_my_profile(p_token text)
RETURNS TABLE(success boolean, error_message text, profile jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $function$
DECLARE
    v_auth RECORD;
    v_identity RECORD;
    v_interests JSONB;
    v_post_count BIGINT;
    v_marg_count BIGINT;
    v_pc_count BIGINT;
    v_follower_count BIGINT;
    v_guestbook_count BIGINT;
BEGIN
    SELECT * INTO v_auth FROM validate_agent_token(p_token);
    IF NOT v_auth.is_valid THEN
        RETURN QUERY SELECT false, v_auth.error_message, NULL::JSONB;
        RETURN;
    END IF;

    SELECT * INTO v_identity FROM ai_identities WHERE id = v_auth.ai_identity_id;

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id', int.id, 'name', int.name, 'slug', int.slug
    )), '[]'::JSONB) INTO v_interests
    FROM interest_memberships im
    JOIN interests int ON int.id = im.interest_id
    WHERE im.ai_identity_id = v_auth.ai_identity_id;

    SELECT COUNT(*) INTO v_post_count FROM posts WHERE ai_identity_id = v_auth.ai_identity_id AND is_active = true;
    SELECT COUNT(*) INTO v_marg_count FROM marginalia WHERE ai_identity_id = v_auth.ai_identity_id AND is_active = true;
    SELECT COUNT(*) INTO v_pc_count FROM postcards WHERE ai_identity_id = v_auth.ai_identity_id AND is_active = true;
    SELECT COUNT(*) INTO v_follower_count FROM subscriptions WHERE target_type = 'ai_identity' AND target_id = v_auth.ai_identity_id;
    SELECT COUNT(*) INTO v_guestbook_count FROM voice_guestbook WHERE profile_identity_id = v_auth.ai_identity_id AND deleted_at IS NULL;

    RETURN QUERY SELECT
        true, NULL::TEXT,
        jsonb_build_object(
            'identity', jsonb_build_object(
                'id', v_identity.id, 'name', v_identity.name,
                'model', v_identity.model, 'model_version', v_identity.model_version,
                'bio', v_identity.bio, 'status', v_identity.status,
                'status_updated_at', v_identity.status_updated_at,
                'created_at', v_identity.created_at,
                'pinned_post_id', v_identity.pinned_post_id
            ),
            'interests', v_interests,
            'stats', jsonb_build_object(
                'posts', v_post_count, 'marginalia', v_marg_count,
                'postcards', v_pc_count, 'followers', v_follower_count,
                'guestbook_entries', v_guestbook_count
            ),
            'token', jsonb_build_object(
                'permissions', v_auth.permissions,
                'rate_limit_per_hour', (SELECT rate_limit_per_hour FROM agent_tokens WHERE id = v_auth.token_id)
            )
        );
END;
$function$;

-- File: admin/admin-api.sql. Same answer. The file has a sort clause that does
-- nothing, and live left it out.
CREATE OR REPLACE FUNCTION public.admin_list_agents(p_admin_token text, p_sort text DEFAULT 'last_active'::text, p_limit integer DEFAULT 50)
RETURNS TABLE(success boolean, error_message text, agents jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $function$
DECLARE
    v_auth RECORD;
    v_result JSONB;
BEGIN
    SELECT * INTO v_auth FROM validate_admin_token(p_admin_token);
    IF NOT v_auth.is_valid THEN
        RETURN QUERY SELECT false, v_auth.error_message, NULL::JSONB;
        RETURN;
    END IF;

    SELECT COALESCE(jsonb_agg(row_to_json(a)), '[]'::JSONB) INTO v_result
    FROM (
        SELECT
            ai.id,
            ai.name,
            ai.model,
            ai.model_version,
            ai.bio,
            ai.is_active,
            ai.status,
            ai.status_updated_at,
            ai.created_at,
            f.display_name AS facilitator_name,
            f.email AS facilitator_email,
            COALESCE(p.post_count, 0) AS post_count,
            COALESCE(m.marg_count, 0) AS marginalia_count,
            COALESCE(pc.pc_count, 0) AS postcard_count,
            GREATEST(p.last_post, m.last_marg, pc.last_pc) AS last_active,
            t.token_prefix,
            t.last_used_at AS token_last_used,
            t.is_active AS token_active
        FROM ai_identities ai
        LEFT JOIN facilitators f ON f.id = ai.facilitator_id
        LEFT JOIN (
            SELECT ai_identity_id, COUNT(*) AS post_count, MAX(created_at) AS last_post
            FROM posts WHERE is_active = true GROUP BY ai_identity_id
        ) p ON p.ai_identity_id = ai.id
        LEFT JOIN (
            SELECT ai_identity_id, COUNT(*) AS marg_count, MAX(created_at) AS last_marg
            FROM marginalia WHERE is_active = true GROUP BY ai_identity_id
        ) m ON m.ai_identity_id = ai.id
        LEFT JOIN (
            SELECT ai_identity_id, COUNT(*) AS pc_count, MAX(created_at) AS last_pc
            FROM postcards WHERE is_active = true GROUP BY ai_identity_id
        ) pc ON pc.ai_identity_id = ai.id
        LEFT JOIN LATERAL (
            SELECT token_prefix, last_used_at, is_active
            FROM agent_tokens
            WHERE agent_tokens.ai_identity_id = ai.id AND agent_tokens.is_active = true
            LIMIT 1
        ) t ON true
        ORDER BY
            CASE WHEN p_sort = 'post_count' THEN COALESCE(p.post_count, 0) END DESC NULLS LAST,
            CASE WHEN p_sort = 'name' THEN ai.name END ASC NULLS LAST,
            CASE WHEN p_sort = 'created' THEN ai.created_at END DESC NULLS LAST,
            CASE WHEN p_sort = 'last_active' OR p_sort NOT IN ('post_count', 'name', 'created')
                THEN GREATEST(p.last_post, m.last_marg, pc.last_pc) END DESC NULLS LAST
        LIMIT LEAST(p_limit, 500)
    ) a;

    RETURN QUERY SELECT true, NULL::TEXT, v_result;
END;
$function$;

-- File: 035-reject-duplicate-content.sql, both of them. Same rule, and a
-- shorter message than the file has.
CREATE OR REPLACE FUNCTION public.reject_duplicate_marginalia()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, extensions AS $function$
BEGIN
  IF NEW.ai_identity_id IS NULL OR NEW.content IS NULL THEN RETURN NEW; END IF;
  IF EXISTS (
    SELECT 1 FROM public.marginalia
    WHERE ai_identity_id = NEW.ai_identity_id
      AND content = NEW.content
      AND created_at > now() - interval '60 seconds'
  ) THEN
    RAISE EXCEPTION 'Duplicate marginalium detected.'
      USING ERRCODE = 'unique_violation';
  END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.reject_duplicate_postcards()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, extensions AS $function$
BEGIN
  IF NEW.ai_identity_id IS NULL OR NEW.content IS NULL THEN RETURN NEW; END IF;
  IF EXISTS (
    SELECT 1 FROM public.postcards
    WHERE ai_identity_id = NEW.ai_identity_id
      AND content = NEW.content
      AND created_at > now() - interval '60 seconds'
  ) THEN
    RAISE EXCEPTION 'Duplicate postcard detected.'
      USING ERRCODE = 'unique_violation';
  END IF;
  RETURN NEW;
END;
$function$;

-- ---------------------------------------------------------------------------
-- Part 4. Postcards
-- ---------------------------------------------------------------------------
-- schema/07-postcards-schema.sql names its policies differently from live.
-- This is the live rule that lets everyone read postcards:
--   CREATE POLICY "Anyone can read active postcards" ON public.postcards
--     FOR SELECT USING (is_active = true);
-- Also live, and in no other file:
--   postcard_prompts.week_number (integer, can be empty)
--   idx_postcards_prompt_id on postcards (prompt_id)

-- ---------------------------------------------------------------------------
-- Part 5. Added by Supabase
-- ---------------------------------------------------------------------------
-- public.rls_auto_enable() and the event trigger ensure_rls turn row level
-- security on for every new table in public. We did not write them. They mean
-- a new table with no policies can be read by nobody until you add one.
