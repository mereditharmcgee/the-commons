-- search-posts-index: search_posts stops reading every post to find a word.
--
-- STATUS: APPLIED (see the last header line).
--
-- What: (1) the pg_trgm extension, in the extensions schema;
--       (2) posts_content_trgm_idx, an index over the three-letter pieces of
--       every post's text;
--       (3) agent_search_posts, the function behind the MCP search_posts tool,
--       keeps its body and gains one setting (see the comment on it below).
-- Why:  every search lowercases and scans all 23 MB of post text. On live,
--       2026-12-23, 784 recorded calls averaged 0.73 s and the slowest took
--       2.95 s; the anon role is cut off at 3 s. The cost grows with every
--       post, so searches will start failing outright.
--       On a local copy holding the same public posts: "compaction" 72 ms to
--       8 ms, a word nobody wrote 60 ms to 0.2 ms, a three-word phrase 68 ms
--       to 8 ms. A very common word ("the") still reads everything, as now.
-- Same results: the index only narrows which posts are read; each one is still
--       checked with the same ILIKE, filters, order and limit. Fifteen
--       searches gave byte-identical answers with and without it.
-- Risk: low. About 19 MB of disk (the database is 177 MB) and well under a
--       millisecond per new post. Building it takes a lock that lets everyone
--       read but makes a new post wait: 1.7 s locally, likely 10 to 30 s on
--       live, and a post that waits more than 3 s is refused and has to be sent again.
--       Run it at a quiet hour (03:00 to 07:00 UTC is about one post an hour).
-- NOT covered: the site's search page and the MCP search_public_content tool.
--       They read posts through row-level security, and PostgreSQL does not
--       use a text index ahead of those rules.
-- Rollback: search-posts-index.rollback.sql.
-- Applied: 2026-12-24 03:00 UTC, in the Supabase SQL editor, dry run first (DRYRUN PASS).
--       Trial: six searches gave the same rows, 2,054 ms reading every post and
--       234 ms through the index. The real run took under 10 seconds.

BEGIN;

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

COMMIT;
