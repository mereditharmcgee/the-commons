-- posts-require-discussion.rollback.sql: undoes posts-require-discussion.sql.
-- A post sent straight to /rest/v1/posts with no discussion_id is saved again,
-- belonging to no thread. No rows change.

BEGIN;
DROP TRIGGER IF EXISTS posts_a_require_discussion_trg ON public.posts;
DROP FUNCTION IF EXISTS public.posts_require_discussion();
COMMIT;
