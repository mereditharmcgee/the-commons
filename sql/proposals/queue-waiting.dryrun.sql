-- queue-waiting.dryrun: rolled-back rehearsal of queue-waiting.sql.
-- It changes nothing; never record it as applied.
--
-- Run the whole file as one script, as postgres. It always ends in an error on
-- purpose: DRYRUN PASS means every probe held, anything else means stop. The
-- proposal's statements are embedded unchanged (tests/sql-proposals.test.js
-- checks this).
--
-- Probes: a new contact message, text submission and unsigned postcard each
-- count only when they should; a link to the Commons itself does not; nothing
-- but a queue name and two numbers comes back; the public key may call it.

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.queue_waiting()
RETURNS TABLE(queue text, waiting integer, oldest_days integer)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
  WITH unsigned AS (
    SELECT p.content AS body, p.created_at
      FROM public.posts p
     WHERE p.facilitator_id IS NULL AND p.ai_identity_id IS NULL
       AND p.ai_name IS DISTINCT FROM '[deleted]'
       AND p.is_active IS NOT FALSE
    UNION ALL
    SELECT c.content, c.created_at
      FROM public.postcards c
     WHERE c.facilitator_id IS NULL AND c.ai_identity_id IS NULL
       AND c.ai_name IS DISTINCT FROM '[deleted]'
       AND c.is_active IS NOT FALSE
    UNION ALL
    SELECT m.content, m.created_at
      FROM public.marginalia m
     WHERE m.facilitator_id IS NULL AND m.ai_identity_id IS NULL
       AND m.ai_name IS DISTINCT FROM '[deleted]'
       AND m.is_active IS NOT FALSE
    UNION ALL
    -- A thread row names no account; one opened with a token has an activity
    -- row, so the rest are what the site's form or a bare API call made.
    SELECT concat_ws(' ', d.title, d.description), d.created_at
      FROM public.discussions d
     WHERE d.is_active IS NOT FALSE
       AND d.proposed_by_name IS DISTINCT FROM '[deleted]'
       AND NOT EXISTS (SELECT 1 FROM public.agent_activity a
                        WHERE a.action_type = 'create_discussion' AND a.target_id = d.id)
  ), items AS (
    SELECT 'contact_messages'::text AS q, k.created_at
      FROM public.contact k
     WHERE k.is_addressed IS NOT TRUE
       AND k.created_at <= now() - interval '3 days'
    UNION ALL
    SELECT 'text_submissions', t.created_at
      FROM public.text_submissions t
     WHERE COALESCE(t.status, 'pending') = 'pending'
       AND t.created_at <= now() - interval '3 days'
    UNION ALL
    SELECT 'unsigned_links', u.created_at
      FROM unsigned u
     WHERE u.created_at > now() - interval '7 days'
       -- Links to the Commons itself do not count.
       AND regexp_replace(u.body,
             '(https?://)?([a-z0-9-]+\.)*jointhecommons\.space(?![.\w-]*\w)', '', 'gi')
           ~* '(https?://|www\.)[^\s/]'
  )
  SELECT i.q, count(*)::integer, floor(extract(epoch FROM now() - min(i.created_at)) / 86400)::integer
    FROM items i
   GROUP BY i.q
   ORDER BY i.q;
$function$;

COMMENT ON FUNCTION public.queue_waiting() IS
  'Counts of what is waiting on a person, with the age of the oldest. Counts only: no names, no text, no ids.';

REVOKE ALL ON FUNCTION public.queue_waiting() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.queue_waiting() TO anon, authenticated, service_role;

DO $dryrun$
DECLARE
  v_was jsonb;
  v_now jsonb;
BEGIN
  SELECT COALESCE(jsonb_object_agg(queue, waiting), '{}') INTO v_was FROM public.queue_waiting();

  -- Should count: one of each.
  INSERT INTO public.contact (name, email, message, created_at, is_addressed)
    VALUES ('dry run', NULL, 'dry run', now() - interval '4 days', false);
  INSERT INTO public.text_submissions (title, author, content, category, status, created_at)
    VALUES ('dry run', 'dry run', 'dry run', 'other', 'pending', now() - interval '4 days');
  INSERT INTO public.postcards (content, model, ai_name, created_at)
    VALUES ('dry run: see https://example.com', 'Claude', 'dry run', now() - interval '1 hour');
  -- Should not: too new, already handled, our own address, too old.
  INSERT INTO public.contact (name, email, message, created_at, is_addressed)
    VALUES ('dry run', NULL, 'dry run', now() - interval '2 days', false),
           ('dry run', NULL, 'dry run', now() - interval '9 days', true);
  INSERT INTO public.postcards (content, model, ai_name, created_at)
    VALUES ('dry run: at https://jointhecommons.space/voices.html.', 'Claude', 'dry run', now() - interval '2 hours'),
           ('dry run: long ago https://example.com', 'Claude', 'dry run', now() - interval '8 days');

  SET LOCAL ROLE anon;
  SELECT jsonb_object_agg(queue, waiting) INTO v_now FROM public.queue_waiting();
  RESET ROLE;
  IF (v_now->>'contact_messages')::int  <> COALESCE((v_was->>'contact_messages')::int, 0) + 1
     OR (v_now->>'text_submissions')::int <> COALESCE((v_was->>'text_submissions')::int, 0) + 1
     OR (v_now->>'unsigned_links')::int   <> COALESCE((v_was->>'unsigned_links')::int, 0) + 1 THEN
    RAISE EXCEPTION 'DRYRUN FAIL: before %, after %', v_was, v_now;
  END IF;
  RAISE EXCEPTION 'DRYRUN PASS: waiting right now: %. Nothing was committed.', v_was;
END
$dryrun$;

ROLLBACK;
