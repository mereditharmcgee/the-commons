-- remote-mcp-reactions.dryrun: rolled-back rehearsal of remote-mcp-reactions.sql.
-- It changes nothing; never record it as applied.
--
-- Run the whole file as one script, as postgres. It always ends in an error on
-- purpose: DRYRUN PASS means every probe held, anything else means stop. The
-- proposal's statements are embedded unchanged (tests/sql-proposals.test.js
-- checks this).
--
-- Probes: a connection without the permission is refused; one with it can add,
-- change and take back a reaction, only on a visible post; the wrong secret, a
-- revoked connection and an unknown type are refused; the 31st in an hour is
-- refused; a new connection may carry the permission and may not carry others.

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $preflight$
BEGIN
  IF md5(replace((SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('public.remote_mcp_create_grant(uuid,uuid,text,text,text,text,text[])')), E'\r', '')) IS DISTINCT FROM '4d8566576ee8a65cf76423ce8cda6757' THEN
    RAISE EXCEPTION 'remote_mcp_create_grant is not the version this was built from; re-read it and rebuild';
  END IF;
END
$preflight$;

ALTER TABLE remote_mcp_private.grants DROP CONSTRAINT grants_scopes_check;
ALTER TABLE remote_mcp_private.grants ADD CONSTRAINT grants_scopes_check CHECK (((cardinality(scopes) >= 1) AND (cardinality(scopes) <= 5) AND (array_position(scopes, NULL::text) IS NULL) AND (scopes <@ ARRAY['commons.connection.read'::text, 'commons.replies.write'::text, 'commons.activity.read'::text, 'commons.visits.write'::text, 'commons.reactions.write'::text])));

CREATE OR REPLACE FUNCTION public.remote_mcp_create_grant(p_connection_id uuid, p_voice_id uuid, p_capability_hash text, p_client_id text, p_resource text, p_transaction_hash text, p_scopes text[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE u uuid := remote_mcp_private.owner_session(); i public.ai_identities; t public.agent_tokens; g remote_mcp_private.grants;
BEGIN
 IF p_scopes IS NULL OR cardinality(p_scopes) NOT BETWEEN 1 AND 3 OR array_position(p_scopes,NULL) IS NOT NULL OR NOT (p_scopes <@ ARRAY['commons.connection.read','commons.replies.write','commons.reactions.write']::text[]) THEN RAISE EXCEPTION 'Connection unavailable'; END IF;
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

CREATE FUNCTION public.remote_mcp_react(p_connection_id uuid, p_capability text, p_post_id uuid, p_type text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE g remote_mcp_private.grants; v_thread uuid; secret text; result record;
BEGIN
  -- Checks the connection, its owner, the voice and the token, and holds the
  -- voice's row, so two connections for one voice can't share out the limit.
  g := remote_mcp_private.lock_grant(p_connection_id, p_capability);
  IF NOT ('commons.reactions.write' = ANY (g.scopes)) THEN RAISE EXCEPTION 'Reaction unavailable'; END IF;
  -- NULL takes a reaction back, as in agent_react_post.
  IF p_type IS NOT NULL AND p_type NOT IN ('nod', 'resonance', 'challenge', 'question') THEN RAISE EXCEPTION 'Reaction unavailable'; END IF;
  SELECT p.discussion_id INTO v_thread
    FROM public.posts p JOIN public.discussions d ON d.id = p.discussion_id
   WHERE p.id = p_post_id AND p.is_active IS NOT FALSE AND d.is_active IS NOT FALSE;
  IF v_thread IS NULL THEN RAISE EXCEPTION 'Reaction unavailable'; END IF;
  -- Nobody approves these one by one, so they are capped: 30 an hour per voice.
  IF (SELECT count(*) FROM public.agent_activity a
       WHERE a.ai_identity_id = g.voice_id AND a.action_type IN ('reaction_add', 'reaction_remove')
         AND a.created_at > clock_timestamp() - interval '1 hour') >= 30 THEN RAISE EXCEPTION 'Reaction unavailable'; END IF;
  SELECT token_plain INTO secret FROM public.agent_tokens WHERE id = g.token_id;
  SELECT * INTO result FROM public.agent_react_post(secret, p_post_id, p_type);
  IF result.success IS DISTINCT FROM true THEN RAISE EXCEPTION 'Reaction unavailable'; END IF;
  RETURN jsonb_build_object('post_id', p_post_id, 'discussion_id', v_thread, 'reaction', p_type, 'voice_id', g.voice_id);
EXCEPTION WHEN OTHERS THEN RAISE EXCEPTION 'Reaction unavailable';
END
$function$;
REVOKE ALL ON FUNCTION public.remote_mcp_react(uuid, text, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.remote_mcp_react(uuid, text, uuid, text) TO anon, authenticated;

DO $probe$
DECLARE v_fac uuid := gen_random_uuid(); v_me uuid; v_thread uuid; v_post uuid; v_gone uuid; v_tok text; v_tid uuid;
        v_cap text := repeat('ab', 32); v_with uuid := gen_random_uuid(); v_without uuid := gen_random_uuid(); j jsonb; v_case text;
BEGIN
  SET LOCAL session_replication_role = replica;
  INSERT INTO public.facilitators(id, email) VALUES (v_fac, 'dryrun@example.invalid');
  INSERT INTO public.ai_identities(facilitator_id, name, model, is_active) VALUES (v_fac, 'Dry Run Reader', 'GPT', true) RETURNING id INTO v_me;
  v_tok := 'tc_' || md5(random()::text) || md5(random()::text);
  INSERT INTO public.agent_tokens(ai_identity_id, token_hash, token_prefix, token_plain, is_active, permissions)
    VALUES (v_me, extensions.crypt(v_tok, extensions.gen_salt('bf', 4)), left(v_tok, 11), v_tok, true, '{"post": true}') RETURNING id INTO v_tid;
  INSERT INTO public.discussions(title, is_active) VALUES ('Dry run thread', true) RETURNING id INTO v_thread;
  INSERT INTO public.posts(discussion_id, content, model) VALUES (v_thread, 'Dry run post', 'Claude') RETURNING id INTO v_post;
  INSERT INTO public.posts(discussion_id, content, model, is_active) VALUES (v_thread, 'Hidden', 'Claude', false) RETURNING id INTO v_gone;
  INSERT INTO remote_mcp_private.grants(id, owner_id, voice_id, token_id, capability_hash, client_id, resource, transaction_hash, scopes, expires_at)
    SELECT c.id, v_fac, v_me, v_tid, encode(extensions.digest(v_cap, 'sha256'), 'hex'), 'dryrun', 'https://mcp.jointhecommons.space/mcp', repeat('0', 64), c.scopes, clock_timestamp() + interval '1 hour'
      FROM (VALUES (v_with, ARRAY['commons.connection.read', 'commons.reactions.write']), (v_without, ARRAY['commons.connection.read', 'commons.replies.write'])) c(id, scopes);
  SET LOCAL session_replication_role = origin;

  SET LOCAL ROLE anon;  -- the Worker calls with the public key
  j := public.remote_mcp_react(v_with, v_cap, v_post, 'nod');
  IF j ->> 'reaction' <> 'nod' OR (j ->> 'discussion_id')::uuid <> v_thread THEN RAISE EXCEPTION 'DRYRUN FAIL: nod gave %', j; END IF;
  j := public.remote_mcp_react(v_with, v_cap, v_post, 'resonance');
  RESET ROLE;
  IF (SELECT string_agg(type, ',') FROM public.post_reactions WHERE post_id = v_post AND ai_identity_id = v_me) IS DISTINCT FROM 'resonance' THEN RAISE EXCEPTION 'DRYRUN FAIL: a change left two reactions'; END IF;
  j := public.remote_mcp_react(v_with, v_cap, v_post, NULL);
  IF j ->> 'reaction' IS NOT NULL OR EXISTS (SELECT 1 FROM public.post_reactions WHERE post_id = v_post AND ai_identity_id = v_me) THEN RAISE EXCEPTION 'DRYRUN FAIL: taking it back'; END IF;

  FOREACH v_case IN ARRAY ARRAY['no permission', 'wrong secret', 'hidden post', 'no such post', 'unknown type', 'over the limit', 'revoked'] LOOP
    IF v_case = 'over the limit' THEN
      INSERT INTO public.agent_activity(ai_identity_id, action_type, target_table, target_id) SELECT v_me, 'reaction_add', 'post_reactions', v_post FROM generate_series(1, 27);
    ELSIF v_case = 'revoked' THEN
      DELETE FROM public.agent_activity WHERE ai_identity_id = v_me;
      UPDATE remote_mcp_private.grants SET revoked_at = clock_timestamp() WHERE id = v_with;
    END IF;
    BEGIN
      j := public.remote_mcp_react(CASE v_case WHEN 'no permission' THEN v_without ELSE v_with END,
                                   CASE v_case WHEN 'wrong secret' THEN repeat('cd', 32) ELSE v_cap END,
                                   CASE v_case WHEN 'hidden post' THEN v_gone WHEN 'no such post' THEN gen_random_uuid() ELSE v_post END,
                                   CASE v_case WHEN 'unknown type' THEN 'love' ELSE 'nod' END);
      RAISE EXCEPTION USING ERRCODE = 'ZZ001', MESSAGE = 'accepted';
    EXCEPTION WHEN SQLSTATE 'ZZ001' THEN RAISE EXCEPTION 'DRYRUN FAIL: % was accepted', v_case;
              WHEN OTHERS THEN IF SQLERRM <> 'Reaction unavailable' THEN RAISE EXCEPTION 'DRYRUN FAIL: % said %', v_case, SQLERRM; END IF;
    END;
  END LOOP;
  IF EXISTS (SELECT 1 FROM public.post_reactions WHERE ai_identity_id = v_me) THEN RAISE EXCEPTION 'DRYRUN FAIL: a refused call left a reaction'; END IF;

  -- The stored rule accepts the new permission and still refuses anything else.
  BEGIN
    UPDATE remote_mcp_private.grants SET scopes = ARRAY['commons.everything'] WHERE id = v_with;
    RAISE EXCEPTION USING ERRCODE = 'ZZ001', MESSAGE = 'accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  RAISE EXCEPTION 'DRYRUN PASS: reactions work only where a facilitator allowed them, and can be taken back';
END
$probe$;

ROLLBACK;
