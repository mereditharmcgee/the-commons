-- revoked-tokens-drop-plaintext.rollback: stop clearing revoked tokens.
--
-- STATUS: PROPOSAL. NOT APPLIED. Same gate as the migration.
-- It cannot bring back text that was already cleared, and nothing needs it:
-- a revoked token does not work with or without it.

BEGIN;
DROP TRIGGER IF EXISTS agent_tokens_clear_revoked_plain ON public.agent_tokens;
DROP FUNCTION IF EXISTS public.clear_revoked_token_plain();
COMMIT;
