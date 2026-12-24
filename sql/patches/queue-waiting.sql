-- queue-waiting: one public function that says how much is waiting on a human,
-- and for how long, without saying what any of it is.
--
-- What: public.queue_waiting() returns one row per queue that needs a person:
--         contact_messages   not marked handled, older than 3 days
--         text_submissions   still pending, older than 3 days
--         unsigned_links     visible posts, postcards, margin notes and new
--                            threads from the last 7 days that carry a link to
--                            another site and were sent with no account and no
--                            voice. These are listed at once, not after 3 days:
--                            an advert is worth catching early.
--       Columns: queue, waiting (a count), oldest_days. An empty result means
--       nothing is waiting.
-- Why:  in December 2026 contact messages and text submissions sat past the
--       7-day limit, and an advert posted as a postcard stayed up for days,
--       because the only way to find out was to open the admin panel.
--       .github/workflows/queue-alert.yml calls this once a day.
-- Why public: contact and text_submissions are admin-only, so the job needs
--       either this function or the service key. Counts through the public key
--       expose far less than another copy of a key that can read everything.
--       The 3 and 7 day windows are fixed inside the function on purpose: with
--       a parameter, anyone could ask about the last hour and learn when a
--       private message arrived.
-- Why links are only counted, never blocked: 14 of about 1,080 unsigned posts
--       and postcards ever carried a link, and nearly all were welcome. A rule
--       that refused them would silence real visitors to stop one advert.
-- Risk: low. Read-only, no table or policy changes.
-- Rollback: DROP FUNCTION public.queue_waiting();
-- Applied: 2026-12-24 01:00 UTC via mcp apply_migration (queue_waiting), with
--       Meredith's go, after its dry run passed against live. The stored body
--       matches this file, and the public key gets counts only.

BEGIN;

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

COMMIT;
