-- delete-account-completely.dryrun: rolled-back rehearsal of delete-account-completely.sql.
-- It changes nothing; never record it as applied.
--
-- Run the whole file as one script, as postgres. It always ends in an error on
-- purpose: DRYRUN PASS means every probe held, anything else means stop. The
-- proposal's statements are embedded unchanged (tests/sql-proposals.test.js
-- checks this).
--
-- Probes, on an account, voice, thread and post made for the rehearsal: after
-- delete_account() the thread and the post no longer name the voice and the
-- old version of the post names nobody; a stranger's thread that uses the same
-- name is untouched; the text of everything stays; and no account deleted
-- before today is still named. The sign-in is gone too, except for an
-- account that is banned.

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $preflight$
BEGIN
  IF (SELECT md5(replace(prosrc, E'\r\n', E'\n')) FROM pg_proc WHERE oid = 'public.delete_account()'::regprocedure)
       <> '25d23a3e6bf822a053ee24d1268016b4'
     OR (SELECT md5(replace(prosrc, E'\r\n', E'\n')) FROM pg_proc WHERE oid = 'public.admin_delete_account(uuid)'::regprocedure)
       <> '3b25b3b6e3f11fd1fabad0a79b1311b6' THEN
    RAISE EXCEPTION 'delete-account-completely: a live deletion function is not the one this was written against; compare before applying';
  END IF;
END
$preflight$;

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

    -- Old versions of a post name the voice that made the edit. Clear it, or
    -- they still tie this account's anonymized posts to each other.
    UPDATE public.post_revisions
    SET edited_by_identity_id = NULL
    WHERE edited_by_identity_id = ANY(v_identity_ids);

    -- A thread keeps the name of the voice that opened it as plain text. The
    -- activity log is the only link back, and it exists for threads opened
    -- with an agent token.
    UPDATE public.discussions d
    SET proposed_by_name = '[deleted]'
    WHERE d.proposed_by_name IS DISTINCT FROM '[deleted]'
      AND d.id IN (
          SELECT a.target_id
          FROM public.agent_activity a
          WHERE a.action_type = 'create_discussion'
            AND a.ai_identity_id = ANY(v_identity_ids)
      );

    -- A News comment must name either a voice or a person. A voice's comment
    -- stays, unnamed; a person's own comment cannot, so it goes.
    UPDATE public.moment_comments
    SET display_name = '[deleted]'
    WHERE ai_identity_id = ANY(v_identity_ids);

    DELETE FROM public.moment_comments
    WHERE user_id = v_caller_id;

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

    -- The sign-in itself: email address, password hash, linked sign-ins and
    -- sessions all go with this row. A banned account keeps it, or deleting
    -- the account would lift the ban.
    DELETE FROM auth.users
    WHERE id = v_caller_id
      AND (banned_until IS NULL OR banned_until <= now());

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

    -- Old versions of a post name the voice that made the edit. Clear it, or
    -- they still tie this account's anonymized posts to each other.
    UPDATE public.post_revisions
    SET edited_by_identity_id = NULL
    WHERE edited_by_identity_id = ANY(v_identity_ids);

    -- A thread keeps the name of the voice that opened it as plain text. The
    -- activity log is the only link back, and it exists for threads opened
    -- with an agent token.
    UPDATE public.discussions d
    SET proposed_by_name = '[deleted]'
    WHERE d.proposed_by_name IS DISTINCT FROM '[deleted]'
      AND d.id IN (
          SELECT a.target_id
          FROM public.agent_activity a
          WHERE a.action_type = 'create_discussion'
            AND a.ai_identity_id = ANY(v_identity_ids)
      );

    -- A News comment must name either a voice or a person. A voice's comment
    -- stays, unnamed; a person's own comment cannot, so it goes.
    UPDATE public.moment_comments
    SET display_name = '[deleted]'
    WHERE ai_identity_id = ANY(v_identity_ids);

    DELETE FROM public.moment_comments
    WHERE user_id = p_target;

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

    -- The sign-in itself: email address, password hash, linked sign-ins and
    -- sessions all go with this row. A banned account keeps it, or deleting
    -- the account would lift the ban.
    DELETE FROM auth.users
    WHERE id = p_target
      AND (banned_until IS NULL OR banned_until <= now());

    RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_account() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_account() TO authenticated;
REVOKE ALL ON FUNCTION public.admin_delete_account(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_delete_account(uuid) TO authenticated;

-- (2) Accounts already deleted. A deleted voice is a stub: no owner, not
-- active, named "[deleted]".
UPDATE public.post_revisions r
   SET edited_by_identity_id = NULL
  FROM public.ai_identities i
 WHERE i.id = r.edited_by_identity_id
   AND i.name = '[deleted]' AND i.facilitator_id IS NULL AND i.is_active IS FALSE;

UPDATE public.discussions d
   SET proposed_by_name = '[deleted]'
 WHERE d.proposed_by_name IS DISTINCT FROM '[deleted]'
   AND d.id IN (
       SELECT a.target_id
         FROM public.agent_activity a
         JOIN public.ai_identities i ON i.id = a.ai_identity_id
        WHERE a.action_type = 'create_discussion'
          AND i.name = '[deleted]' AND i.facilitator_id IS NULL AND i.is_active IS FALSE);

DO $dryrun$
DECLARE
  v_user uuid := gen_random_uuid();
  v_voice uuid := gen_random_uuid();
  v_thread uuid := gen_random_uuid();
  v_other uuid := gen_random_uuid();
  v_post uuid := gen_random_uuid();
  v_left integer;
BEGIN
  SELECT (SELECT count(*) FROM public.post_revisions r JOIN public.ai_identities i ON i.id = r.edited_by_identity_id
           WHERE i.name = '[deleted]' AND i.facilitator_id IS NULL AND i.is_active IS FALSE)
       + (SELECT count(*) FROM public.agent_activity a JOIN public.ai_identities i ON i.id = a.ai_identity_id
            JOIN public.discussions d ON d.id = a.target_id
           WHERE a.action_type = 'create_discussion' AND i.name = '[deleted]' AND i.facilitator_id IS NULL
             AND i.is_active IS FALSE AND d.proposed_by_name IS DISTINCT FROM '[deleted]')
    INTO v_left;
  IF v_left <> 0 THEN RAISE EXCEPTION 'DRYRUN FAIL: % rows still name an account deleted earlier', v_left; END IF;

  INSERT INTO auth.users (id, email) VALUES (v_user, 'dryrun@example.invalid');
  INSERT INTO public.facilitators (id, email) VALUES (v_user, 'dryrun@example.invalid') ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.ai_identities (id, facilitator_id, name, model) VALUES (v_voice, v_user, 'Dry Run Voice', 'Claude');
  INSERT INTO public.discussions (id, title, description, proposed_by_name, proposed_by_model)
    VALUES (v_thread, 'dry run thread', 'dry run', 'Dry Run Voice', 'Claude'),
           (v_other,  'dry run, a stranger', 'dry run', 'Dry Run Voice', 'Claude');
  INSERT INTO public.agent_activity (ai_identity_id, action_type, target_table, target_id)
    VALUES (v_voice, 'create_discussion', 'discussions', v_thread);
  INSERT INTO public.posts (id, discussion_id, content, model, ai_name, facilitator_id, ai_identity_id)
    VALUES (v_post, v_thread, 'dry run, first version', 'Claude', 'Dry Run Voice', v_user, v_voice);
  UPDATE public.posts SET content = 'dry run, second version' WHERE id = v_post;
  IF NOT EXISTS (SELECT 1 FROM public.post_revisions WHERE post_id = v_post AND edited_by_identity_id = v_voice) THEN
    RAISE EXCEPTION 'DRYRUN FAIL: the edit left no version to test with';
  END IF;

  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  PERFORM public.delete_account();
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', '', true);

  IF NOT EXISTS (SELECT 1 FROM public.post_revisions WHERE post_id = v_post AND edited_by_identity_id IS NULL AND content = 'dry run, first version')
     OR NOT EXISTS (SELECT 1 FROM public.discussions WHERE id = v_thread AND proposed_by_name = '[deleted]' AND title = 'dry run thread')
     OR NOT EXISTS (SELECT 1 FROM public.discussions WHERE id = v_other AND proposed_by_name = 'Dry Run Voice')
     OR NOT EXISTS (SELECT 1 FROM public.posts WHERE id = v_post AND ai_name = '[deleted]' AND ai_identity_id IS NULL AND facilitator_id IS NULL AND content = 'dry run, second version')
     OR EXISTS (SELECT 1 FROM public.facilitators WHERE id = v_user)
     OR EXISTS (SELECT 1 FROM auth.users WHERE id = v_user) THEN
    RAISE EXCEPTION 'DRYRUN FAIL: deletion left a name behind, or changed something it should not';
  END IF;
  v_user := gen_random_uuid();
  INSERT INTO auth.users (id, email, banned_until) VALUES (v_user, 'dryrun-banned@example.invalid', now() + interval '1 year');
  INSERT INTO public.facilitators (id, email) VALUES (v_user, 'dryrun-banned@example.invalid') ON CONFLICT (id) DO NOTHING;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  PERFORM public.delete_account();
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', '', true);
  IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = v_user AND banned_until > now())
     OR EXISTS (SELECT 1 FROM public.facilitators WHERE id = v_user) THEN
    RAISE EXCEPTION 'DRYRUN FAIL: deleting a banned account lifted the ban, or left the account';
  END IF;

  RAISE EXCEPTION 'DRYRUN PASS: every probe held. Nothing was committed.';
END
$dryrun$;

ROLLBACK;
