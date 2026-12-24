-- search-posts-index.rollback: search_posts goes back to reading every post.
--
-- STATUS: PROPOSAL. NOT APPLIED. Same gate as the migration.
-- Leaves the pg_trgm extension installed: on its own it does nothing.

BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER FUNCTION public.agent_search_posts(text, text, integer) RESET plan_cache_mode;
DROP INDEX IF EXISTS public.posts_content_trgm_idx;
COMMIT;
