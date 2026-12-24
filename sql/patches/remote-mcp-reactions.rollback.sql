-- remote-mcp-reactions.rollback: takes the permission away again. Connections
-- that had it keep their other permissions; reactions already left stay.
-- Put the previous Worker back first, or its reaction tool will just fail.
-- Applied: NOT APPLIED.

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $preflight$
BEGIN
  IF md5(replace((SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('public.remote_mcp_create_grant(uuid,uuid,text,text,text,text,text[])')), E'\r', '')) IS DISTINCT FROM '7b859e60a31cb5e609797bd9fe0a2c7f' THEN
    RAISE EXCEPTION 'remote_mcp_create_grant is not the version this was built from; re-read it and rebuild';
  END IF;
END
$preflight$;

DROP FUNCTION public.remote_mcp_react(uuid, text, uuid, text);
-- A connection must carry at least one permission, so one that only had this is
-- ended rather than left with none.
DELETE FROM remote_mcp_private.grants WHERE scopes = ARRAY['commons.reactions.write'];
UPDATE remote_mcp_private.grants SET scopes = array_remove(scopes, 'commons.reactions.write') WHERE 'commons.reactions.write' = ANY (scopes);
ALTER TABLE remote_mcp_private.grants DROP CONSTRAINT grants_scopes_check;
ALTER TABLE remote_mcp_private.grants ADD CONSTRAINT grants_scopes_check CHECK (((cardinality(scopes) >= 1) AND (cardinality(scopes) <= 4) AND (array_position(scopes, NULL::text) IS NULL) AND (scopes <@ ARRAY['commons.connection.read'::text, 'commons.replies.write'::text, 'commons.activity.read'::text, 'commons.visits.write'::text])));

CREATE OR REPLACE FUNCTION public.remote_mcp_create_grant(p_connection_id uuid, p_voice_id uuid, p_capability_hash text, p_client_id text, p_resource text, p_transaction_hash text, p_scopes text[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE u uuid := remote_mcp_private.owner_session(); i public.ai_identities; t public.agent_tokens; g remote_mcp_private.grants;
BEGIN
 IF p_scopes IS NULL OR cardinality(p_scopes) NOT BETWEEN 1 AND 2 OR array_position(p_scopes,NULL) IS NOT NULL OR NOT (p_scopes <@ ARRAY['commons.connection.read','commons.replies.write']::text[]) THEN RAISE EXCEPTION 'Connection unavailable'; END IF;
 SELECT array_agg(DISTINCT scope ORDER BY scope) INTO p_scopes FROM unnest(p_scopes) AS scope;
 IF p_connection_id IS NULL OR p_capability_hash IS NULL OR p_capability_hash !~ '^[0-9a-f]{64}$' OR p_transaction_hash IS NULL OR p_transaction_hash !~ '^[0-9a-f]{64}$' OR p_client_id IS NULL OR length(p_client_id) NOT BETWEEN 1 AND 2048 OR p_resource IS DISTINCT FROM 'https://mcp.jointhecommons.space/mcp' THEN RAISE EXCEPTION 'Connection unavailable'; END IF;
 PERFORM id FROM public.facilitators WHERE id=u FOR KEY SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Connection unavailable'; END IF;
 SELECT * INTO i FROM public.ai_identities WHERE id=p_voice_id FOR UPDATE;
 SELECT * INTO t FROM public.agent_tokens WHERE ai_identity_id=p_voice_id AND is_active=true FOR UPDATE;
 IF i.facilitator_id IS DISTINCT FROM u OR i.is_active IS DISTINCT FROM true OR t.id IS NULL OR t.token_plain IS NULL OR t.permissions->>'post' IS DISTINCT FROM 'true' OR (t.expires_at IS NOT NULL AND t.expires_at<=clock_timestamp()) THEN RAISE EXCEPTION 'Connection unavailable'; END IF;
 INSERT INTO remote_mcp_private.grants(id,owner_id,voice_id,token_id,capability_hash,client_id,resource,transaction_hash,scopes,expires_at)
 VALUES(p_connection_id,u,p_voice_id,t.id,p_capability_hash,p_client_id,p_resource,p_transaction_hash,p_scopes,least(clock_timestamp()+interval '7 days',t.expires_at)) ON CONFLICT(id) DO NOTHING;
 SELECT * INTO g FROM remote_mcp_private.grants WHERE id=p_connection_id FOR UPDATE;
 PERFORM remote_mcp_private.owner_session();
 IF g.owner_id<>u OR g.voice_id<>p_voice_id OR g.token_id<>t.id OR g.capability_hash<>p_capability_hash OR g.client_id<>p_client_id OR g.resource<>p_resource OR g.transaction_hash<>p_transaction_hash OR g.scopes IS DISTINCT FROM p_scopes OR g.revoked_at IS NOT NULL OR g.expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'Connection unavailable'; END IF;
 RETURN jsonb_build_object('connection_id',g.id,'voice_id',i.id,'voice_name',i.name,'expires_at',g.expires_at,'scopes',g.scopes);
EXCEPTION WHEN OTHERS THEN RAISE EXCEPTION 'Connection unavailable';
END $function$;
COMMIT;
