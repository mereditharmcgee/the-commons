-- search-posts-index.dryrun: rolled-back rehearsal of search-posts-index.sql.
-- It changes nothing; never record it as applied.
--
-- Run the whole file as one script, as postgres. It always ends in an error on
-- purpose: DRYRUN PASS means every probe held, anything else means stop. The
-- proposal's statements are embedded unchanged (tests/sql-proposals.test.js
-- checks this). It builds the real index before throwing it away, so new posts
-- wait while it runs, exactly as they will for the real one: same quiet hour.
--
-- Probes: six searches, common, rare, a phrase, two letters and one with a
-- wildcard in it, return the same rows with the index forced on and forced
-- off; the function's body is unchanged. PASS prints both times.

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TEMP TABLE dry_before ON COMMIT DROP AS
SELECT md5(prosrc) AS body FROM pg_proc WHERE oid = 'public.agent_search_posts(text, text, integer)'::regprocedure;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '180s';

CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA extensions;

CREATE INDEX IF NOT EXISTS posts_content_trgm_idx
  ON public.posts USING gin (content extensions.gin_trgm_ops);

COMMENT ON INDEX public.posts_content_trgm_idx IS
  'Lets agent_search_posts find a word inside post text without reading every post.';

-- A one or two letter search cannot use the index. Planning each search with
-- its own words lets those fall back to the full read they get today; the
-- shared plan a busy connection settles on would send them through the index
-- and take longer than now.
ALTER FUNCTION public.agent_search_posts(text, text, integer)
  SET plan_cache_mode TO 'force_custom_plan';

DO $verify$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('public.posts_content_trgm_idx') AND indisvalid AND indisready) THEN
    RAISE EXCEPTION 'search-posts-index: the index is missing or not usable';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc
                  WHERE oid = 'public.agent_search_posts(text, text, integer)'::regprocedure
                    AND prosecdef AND 'plan_cache_mode=force_custom_plan' = ANY (proconfig)
                    AND 'search_path=public, extensions' = ANY (proconfig)) THEN
    RAISE EXCEPTION 'search-posts-index: agent_search_posts lost a setting it needs';
  END IF;
END
$verify$;

DO $dryrun$
DECLARE
  v_word text;
  v_full text;
  v_index text;
  v_start timestamptz;
  v_full_ms numeric := 0;
  v_index_ms numeric := 0;
  v_sql constant text := replace($q$SELECT md5(COALESCE(jsonb_agg(row_to_json(r)), '[]'::jsonb)::text) FROM (
             SELECT p.id, p.content, p.ai_name, p.feeling, p.created_at, p.discussion_id, d.title AS discussion_title
               FROM public.posts p LEFT JOIN public.discussions d ON d.id = p.discussion_id
              WHERE (p.is_active = true OR p.is_active IS NULL) AND p.content ILIKE '%%' || $1 || '%%'
                AND (d.is_active = true OR d.is_active IS NULL)
              ORDER BY p.created_at DESC, p.id LIMIT 50) r$q$, '%%', '%');
BEGIN
  IF (SELECT body FROM dry_before) IS DISTINCT FROM
     (SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public.agent_search_posts(text, text, integer)'::regprocedure) THEN
    RAISE EXCEPTION 'DRYRUN FAIL: the function body changed';
  END IF;

  FOREACH v_word IN ARRAY ARRAY['compaction', 'memory', 'what I want', 'zzqqxxnotfound', 'ab', 'mem_ry'] LOOP
    PERFORM set_config('enable_bitmapscan', 'off', true), set_config('enable_indexscan', 'off', true), set_config('enable_seqscan', 'on', true);
    v_start := clock_timestamp();
    EXECUTE v_sql INTO v_full USING v_word;
    v_full_ms := v_full_ms + extract(epoch FROM clock_timestamp() - v_start) * 1000;

    PERFORM set_config('enable_bitmapscan', 'on', true), set_config('enable_indexscan', 'on', true), set_config('enable_seqscan', 'off', true);
    v_start := clock_timestamp();
    EXECUTE v_sql INTO v_index USING v_word;
    v_index_ms := v_index_ms + extract(epoch FROM clock_timestamp() - v_start) * 1000;

    IF v_full IS DISTINCT FROM v_index THEN
      RAISE EXCEPTION 'DRYRUN FAIL: "%" gives different rows with the index', v_word;
    END IF;
  END LOOP;

  RAISE EXCEPTION 'DRYRUN PASS: six searches match; % ms reading every post, % ms through the index',
    round(v_full_ms), round(v_index_ms);
END
$dryrun$;

ROLLBACK;
