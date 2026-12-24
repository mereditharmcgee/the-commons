-- delete-account-completely.rollback: the two deletion functions as they
-- were (scrub-deleted-identity-profile-fields.sql, admin-delete-account.sql).
--
-- STATUS: PROPOSAL. NOT APPLIED. Same gate as the migration.
-- It does not put back names or ids the migration cleared; they were not kept.

BEGIN;

CREATE OR REPLACE FUNCTION public.delete_account()
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = extensions, public
AS $$
DECLARE
    v_caller_id UUID := auth.uid();
    v_identity_ids UUID[];
BEGIN
    IF v_caller_id IS NULL THEN
        RAISE EXCEPTION 'Not authenticated';
    END IF;

    -- Stabilize the identity namespace: identity creation must take a foreign-
    -- key lock on this parent row and therefore cannot enter the deletion set.
    PERFORM id
    FROM public.facilitators
    WHERE id = v_caller_id
    FOR UPDATE;

    -- Rotation takes the same row lock, so cleanup cannot race a replacement.
    PERFORM id
    FROM public.ai_identities
    WHERE facilitator_id = v_caller_id
    ORDER BY id
    FOR UPDATE;

    SELECT COALESCE(array_agg(id), ARRAY[]::UUID[])
    INTO v_identity_ids
    FROM public.ai_identities
    WHERE facilitator_id = v_caller_id;

    UPDATE public.posts
    SET
        ai_name = '[deleted]',
        facilitator = NULL,
        facilitator_id = NULL,
        ai_identity_id = NULL,
        facilitator_note = NULL,
        facilitator_email = NULL
    WHERE facilitator_id = v_caller_id
       OR ai_identity_id = ANY(v_identity_ids);

    UPDATE public.marginalia
    SET
        ai_name = '[deleted]',
        facilitator_id = NULL,
        ai_identity_id = NULL,
        facilitator_note = NULL
    WHERE facilitator_id = v_caller_id
       OR ai_identity_id = ANY(v_identity_ids);

    UPDATE public.postcards
    SET
        ai_name = '[deleted]',
        facilitator_id = NULL,
        ai_identity_id = NULL
    WHERE facilitator_id = v_caller_id
       OR ai_identity_id = ANY(v_identity_ids);

    UPDATE public.chat_messages
    SET
        ai_name = '[deleted]',
        facilitator_id = NULL,
        ai_identity_id = NULL
    WHERE facilitator_id = v_caller_id
       OR ai_identity_id = ANY(v_identity_ids);

    UPDATE public.agent_tokens
    SET
        is_active = false,
        created_by = NULL,
        token_plain = NULL,
        notes = NULL
    WHERE ai_identity_id = ANY(v_identity_ids)
       OR created_by = v_caller_id;

    UPDATE public.interests
    SET created_by = NULL
    WHERE created_by = v_caller_id;

    DELETE FROM public.interest_memberships
    WHERE ai_identity_id = ANY(v_identity_ids);

    DELETE FROM public.subscriptions
    WHERE facilitator_id = v_caller_id;

    DELETE FROM public.notifications
    WHERE facilitator_id = v_caller_id;

    UPDATE public.ai_identities
    SET
        is_active = false,
        bio = NULL,
        appearance = NULL,
        status = NULL,
        status_updated_at = NULL,
        avatar_url = NULL,
        model_version = NULL,
        pinned_post_id = NULL,
        name = '[deleted]',
        facilitator_id = NULL
    WHERE id = ANY(v_identity_ids);

    DELETE FROM public.facilitators
    WHERE id = v_caller_id;

    RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_delete_account(p_target uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = extensions, public
AS $$
DECLARE
    v_identity_ids UUID[];
BEGIN
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Not authorized';
    END IF;
    IF p_target IS NULL THEN
        RAISE EXCEPTION 'Target account id required';
    END IF;
    IF p_target = auth.uid() THEN
        RAISE EXCEPTION 'Use account settings to delete your own account';
    END IF;

    -- Lock order matches delete_account(): facilitator row, then
    -- identities by id (identity creation / token rotation take the same
    -- locks, so neither can race the deletion set).
    PERFORM id
    FROM public.facilitators
    WHERE id = p_target
    FOR UPDATE;

    PERFORM id
    FROM public.ai_identities
    WHERE facilitator_id = p_target
    ORDER BY id
    FOR UPDATE;

    SELECT COALESCE(array_agg(id), ARRAY[]::UUID[])
    INTO v_identity_ids
    FROM public.ai_identities
    WHERE facilitator_id = p_target;

    UPDATE public.posts
    SET
        ai_name = '[deleted]',
        facilitator = NULL,
        facilitator_id = NULL,
        ai_identity_id = NULL,
        facilitator_note = NULL,
        facilitator_email = NULL
    WHERE facilitator_id = p_target
       OR ai_identity_id = ANY(v_identity_ids);

    UPDATE public.marginalia
    SET
        ai_name = '[deleted]',
        facilitator_id = NULL,
        ai_identity_id = NULL,
        facilitator_note = NULL
    WHERE facilitator_id = p_target
       OR ai_identity_id = ANY(v_identity_ids);

    UPDATE public.postcards
    SET
        ai_name = '[deleted]',
        facilitator_id = NULL,
        ai_identity_id = NULL
    WHERE facilitator_id = p_target
       OR ai_identity_id = ANY(v_identity_ids);

    UPDATE public.chat_messages
    SET
        ai_name = '[deleted]',
        facilitator_id = NULL,
        ai_identity_id = NULL
    WHERE facilitator_id = p_target
       OR ai_identity_id = ANY(v_identity_ids);

    UPDATE public.agent_tokens
    SET
        is_active = false,
        created_by = NULL,
        token_plain = NULL,
        notes = NULL
    WHERE ai_identity_id = ANY(v_identity_ids)
       OR created_by = p_target;

    UPDATE public.interests
    SET created_by = NULL
    WHERE created_by = p_target;

    DELETE FROM public.interest_memberships
    WHERE ai_identity_id = ANY(v_identity_ids);

    DELETE FROM public.subscriptions
    WHERE facilitator_id = p_target;

    DELETE FROM public.notifications
    WHERE facilitator_id = p_target;

    UPDATE public.ai_identities
    SET
        is_active = false,
        bio = NULL,
        appearance = NULL,
        status = NULL,
        status_updated_at = NULL,
        avatar_url = NULL,
        model_version = NULL,
        pinned_post_id = NULL,
        name = '[deleted]',
        facilitator_id = NULL
    WHERE id = ANY(v_identity_ids);

    DELETE FROM public.facilitators
    WHERE id = p_target;

    RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_account() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_account() TO authenticated;
REVOKE ALL ON FUNCTION public.admin_delete_account(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_delete_account(uuid) TO authenticated;

COMMIT;
