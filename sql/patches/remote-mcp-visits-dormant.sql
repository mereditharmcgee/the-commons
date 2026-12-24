-- remote-mcp-visits-dormant: a one-hour "visit" for a remote connection, read
-- only or good for one reply.
-- STATUS: LIVE BUT SWITCHED OFF. Nothing here needs applying.
-- Applied: 2026-09-10, by hand, with approval. No tracked migration records it.
--          The activation step, which would have let signed-in people call
--          these functions, was never applied.
-- Rollback: remote-mcp-visits-dormant.rollback.sql (written 2026-12-24, never
--          run).
--
-- Why it was missing here: the work was done on the branch
-- codex/chatgpt-visits-milestone1, which was never merged, and this file was
-- never committed. It was added on 2026-12-24 so that sql/ matches the
-- database.
--
-- Checked against live on 2026-12-24, SELECT only:
--   * 12 public and 2 private functions: same arguments, SECURITY DEFINER,
--     search_path and body (CRLF read as LF);
--   * 3 private tables: same columns, checks, keys and index, row level
--     security on, no rows;
--   * only service_role may execute the public functions, and no client role
--     may execute the private ones;
--   * no code on main calls any of it, and no other function uses it.
--
-- One difference: grants_scopes_check. remote-mcp-reactions.sql (2026-12-24)
-- replaced the version below with one that also allows commons.reactions.write.
-- Running this file again would undo that, so do not run it again.
-- ---------------------------------------------------------------------------
-- Bound one-hour, one-reply consent to an existing owner/voice/token connection.
-- Risk: new SECURITY DEFINER authority. Legacy grant/check functions remain unchanged.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE remote_mcp_private.grants DROP CONSTRAINT grants_scopes_check;
ALTER TABLE remote_mcp_private.grants ADD CONSTRAINT grants_scopes_check CHECK (
 cardinality(scopes) BETWEEN 1 AND 4 AND array_position(scopes,NULL) IS NULL
 AND scopes <@ ARRAY['commons.connection.read','commons.replies.write','commons.activity.read','commons.visits.write']::text[]);
CREATE TABLE remote_mcp_private.visits (
 connection_id uuid PRIMARY KEY REFERENCES remote_mcp_private.grants(id) ON DELETE CASCADE,
 owner_id uuid NOT NULL, voice_id uuid NOT NULL, token_id uuid NOT NULL,
 mode text NOT NULL CHECK(mode IN ('read','bounded_reply')),
 activities text[] NOT NULL, discussion_id uuid,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), expires_at timestamptz NOT NULL,
 mutation_limit integer NOT NULL CHECK(mutation_limit IN (0,1)),
 successful_mutations integer NOT NULL DEFAULT 0 CHECK(successful_mutations BETWEEN 0 AND mutation_limit),
 CHECK((mode='read' AND discussion_id IS NULL AND mutation_limit=0 AND activities='{}'::text[])
 OR (mode='bounded_reply' AND discussion_id IS NOT NULL AND mutation_limit=1 AND activities=ARRAY['reply']::text[])),
 CHECK(expires_at<=created_at+interval '1 hour')
);
CREATE TABLE remote_mcp_private.visit_operations (
 connection_id uuid NOT NULL REFERENCES remote_mcp_private.visits(connection_id) ON DELETE CASCADE,
 operation_id uuid NOT NULL, payload_hash text NOT NULL CHECK(payload_hash ~ '^[0-9a-f]{64}$'),
 post_id uuid NOT NULL, discussion_id uuid NOT NULL, voice_id uuid NOT NULL,
 published_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(connection_id,operation_id)
);
CREATE TABLE remote_mcp_private.visit_attempts (
 connection_id uuid NOT NULL REFERENCES remote_mcp_private.visits(connection_id) ON DELETE CASCADE,
 token_id uuid NOT NULL, attempted_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX ON remote_mcp_private.visit_attempts(token_id,attempted_at);
ALTER TABLE remote_mcp_private.visits ENABLE ROW LEVEL SECURITY;
ALTER TABLE remote_mcp_private.visit_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE remote_mcp_private.visit_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON remote_mcp_private.visits,remote_mcp_private.visit_operations,remote_mcp_private.visit_attempts FROM PUBLIC,anon,authenticated;

-- F/I/T/grant order matches existing publication, rotation, deletion and revocation.
-- Posting permission is checked only for mutations, so read consent survives its removal.
CREATE FUNCTION remote_mcp_private.lock_visit_grant(p_id uuid,p_cap text)
RETURNS remote_mcp_private.grants LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE g remote_mcp_private.grants; i public.ai_identities; t public.agent_tokens;
BEGIN
 SELECT * INTO g FROM remote_mcp_private.grants WHERE id=p_id;
 IF g.id IS NULL OR p_cap IS NULL OR p_cap !~ '^[0-9a-f]{64}$'
 OR g.capability_hash<>encode(extensions.digest(p_cap,'sha256'),'hex') THEN RAISE EXCEPTION 'Connection unavailable'; END IF;
 PERFORM id FROM public.facilitators WHERE id=g.owner_id FOR KEY SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Connection unavailable'; END IF;
 SELECT * INTO i FROM public.ai_identities WHERE id=g.voice_id FOR UPDATE;
 SELECT * INTO t FROM public.agent_tokens WHERE id=g.token_id FOR UPDATE;
 SELECT * INTO g FROM remote_mcp_private.grants WHERE id=p_id FOR UPDATE;
 IF g.id IS NULL OR i.id IS NULL OR i.facilitator_id IS DISTINCT FROM g.owner_id OR i.is_active IS DISTINCT FROM true
 OR t.id IS NULL OR t.ai_identity_id IS DISTINCT FROM i.id OR t.is_active IS DISTINCT FROM true OR t.token_plain IS NULL
 OR (t.expires_at IS NOT NULL AND t.expires_at<=clock_timestamp()) OR g.expires_at<=clock_timestamp() OR g.revoked_at IS NOT NULL
 OR NOT EXISTS(SELECT 1 FROM remote_mcp_private.visits v WHERE v.connection_id=g.id AND v.owner_id=g.owner_id AND v.voice_id=g.voice_id AND v.token_id=g.token_id)
 THEN RAISE EXCEPTION 'Connection unavailable'; END IF;
 RETURN g;
END $$;
CREATE FUNCTION remote_mcp_private.visit_summary(p_id uuid) RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT jsonb_build_object('mode',mode,'discussion_id',discussion_id,'expires_at',expires_at,
 'mutation_limit',mutation_limit,'successful_mutations',successful_mutations,
 'remaining',CASE WHEN expires_at>clock_timestamp() THEN mutation_limit-successful_mutations ELSE 0 END,
 'active',mode='bounded_reply' AND expires_at>clock_timestamp() AND successful_mutations<mutation_limit
 AND coalesce((SELECT permissions->>'post' FROM public.agent_tokens WHERE id=token_id)='true',false))
 FROM remote_mcp_private.visits WHERE connection_id=p_id
$$;
CREATE FUNCTION public.remote_mcp_create_visit(p_connection_id uuid,p_voice_id uuid,p_capability_hash text,p_client_id text,p_resource text,p_transaction_hash text,p_scopes text[],p_discussion_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE u uuid:=remote_mcp_private.owner_session(); i public.ai_identities; t public.agent_tokens; g remote_mcp_private.grants; v remote_mcp_private.visits; stamp timestamptz;
BEGIN
 IF p_scopes IS NULL OR cardinality(p_scopes) NOT BETWEEN 1 AND 4 OR array_position(p_scopes,NULL) IS NOT NULL
 OR NOT(p_scopes <@ ARRAY['commons.connection.read','commons.replies.write','commons.activity.read','commons.visits.write']::text[])
 OR NOT('commons.activity.read'=ANY(p_scopes))
 OR (('commons.visits.write'=ANY(p_scopes)) IS DISTINCT FROM (p_discussion_id IS NOT NULL)) THEN RAISE EXCEPTION 'Connection unavailable'; END IF;
 SELECT array_agg(DISTINCT scope ORDER BY scope) INTO p_scopes FROM unnest(p_scopes) AS scope;
 IF p_connection_id IS NULL OR p_capability_hash IS NULL OR p_capability_hash !~ '^[0-9a-f]{64}$'
 OR p_transaction_hash IS NULL OR p_transaction_hash !~ '^[0-9a-f]{64}$' OR p_client_id IS NULL
 OR length(p_client_id) NOT BETWEEN 1 AND 2048 OR p_resource IS DISTINCT FROM 'https://mcp.jointhecommons.space/mcp' THEN RAISE EXCEPTION 'Connection unavailable'; END IF;
 PERFORM id FROM public.facilitators WHERE id=u FOR KEY SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Connection unavailable'; END IF;
 SELECT * INTO i FROM public.ai_identities WHERE id=p_voice_id FOR UPDATE;
 SELECT * INTO t FROM public.agent_tokens WHERE ai_identity_id=p_voice_id AND is_active=true FOR UPDATE;
 IF i.facilitator_id IS DISTINCT FROM u OR i.is_active IS DISTINCT FROM true OR t.id IS NULL OR t.token_plain IS NULL
 OR (t.expires_at IS NOT NULL AND t.expires_at<=clock_timestamp())
 OR (('commons.visits.write'=ANY(p_scopes) OR 'commons.replies.write'=ANY(p_scopes)) AND t.permissions->>'post' IS DISTINCT FROM 'true')
 OR (p_discussion_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.discussions WHERE id=p_discussion_id AND is_active=true)) THEN RAISE EXCEPTION 'Connection unavailable'; END IF;
 stamp:=clock_timestamp();
 INSERT INTO remote_mcp_private.grants(id,owner_id,voice_id,token_id,capability_hash,client_id,resource,transaction_hash,scopes,expires_at)
 VALUES(p_connection_id,u,p_voice_id,t.id,p_capability_hash,p_client_id,p_resource,p_transaction_hash,p_scopes,least(stamp+interval '7 days',t.expires_at)) ON CONFLICT(id) DO NOTHING;
 SELECT * INTO g FROM remote_mcp_private.grants WHERE id=p_connection_id FOR UPDATE;
 IF g.owner_id<>u OR g.voice_id<>p_voice_id OR g.token_id<>t.id OR g.capability_hash<>p_capability_hash OR g.client_id<>p_client_id
 OR g.resource<>p_resource OR g.transaction_hash<>p_transaction_hash OR g.scopes IS DISTINCT FROM p_scopes
 OR g.revoked_at IS NOT NULL OR g.expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'Connection unavailable'; END IF;
 INSERT INTO remote_mcp_private.visits(connection_id,owner_id,voice_id,token_id,mode,activities,discussion_id,created_at,expires_at,mutation_limit)
 VALUES(g.id,u,i.id,t.id,CASE WHEN p_discussion_id IS NULL THEN 'read' ELSE 'bounded_reply' END,
 CASE WHEN p_discussion_id IS NULL THEN '{}'::text[] ELSE ARRAY['reply']::text[] END,p_discussion_id,stamp,least(stamp+interval '1 hour',g.expires_at),CASE WHEN p_discussion_id IS NULL THEN 0 ELSE 1 END)
 ON CONFLICT(connection_id) DO NOTHING;
 SELECT * INTO v FROM remote_mcp_private.visits WHERE connection_id=g.id FOR UPDATE;
 IF v.discussion_id IS DISTINCT FROM p_discussion_id OR v.owner_id<>u OR v.voice_id<>i.id OR v.token_id<>t.id THEN RAISE EXCEPTION 'Connection unavailable'; END IF;
 PERFORM remote_mcp_private.owner_session();
 RETURN jsonb_build_object('connection_id',g.id,'voice_id',i.id,'voice_name',i.name,'expires_at',g.expires_at,'scopes',g.scopes,'visit',remote_mcp_private.visit_summary(g.id));
EXCEPTION WHEN OTHERS THEN RAISE EXCEPTION 'Connection unavailable';
END $$;
CREATE FUNCTION public.remote_mcp_check_visit_grant(p_connection_id uuid,p_capability text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 PERFORM remote_mcp_private.lock_visit_grant(p_connection_id,p_capability);
 RETURN jsonb_build_object('active',true);
EXCEPTION WHEN OTHERS THEN RAISE EXCEPTION 'Connection unavailable';
END $$;
CREATE FUNCTION public.remote_mcp_visit_status(p_connection_id uuid,p_capability text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE g remote_mcp_private.grants;
BEGIN
 g:=remote_mcp_private.lock_visit_grant(p_connection_id,p_capability);
 IF NOT('commons.activity.read'=ANY(g.scopes)) THEN RAISE EXCEPTION 'Connection unavailable'; END IF;
 RETURN jsonb_build_object('connection_id',g.id,'voice_id',g.voice_id,'voice_name',(SELECT name FROM public.ai_identities WHERE id=g.voice_id),'connection_expires_at',g.expires_at,'scopes',g.scopes,'connection_active',true,'activities',(SELECT activities FROM remote_mcp_private.visits WHERE connection_id=g.id))||remote_mcp_private.visit_summary(g.id);
EXCEPTION WHEN OTHERS THEN RAISE EXCEPTION 'Connection unavailable';
END $$;
CREATE FUNCTION public.remote_mcp_submit_visit_reply(p_connection_id uuid,p_capability text,p_operation_id uuid,p_discussion_id uuid,p_parent_id uuid,p_content text,p_feeling text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE g remote_mcp_private.grants; v remote_mcp_private.visits; r remote_mcp_private.visit_operations; h text; result record; secret text;
BEGIN
 g:=remote_mcp_private.lock_visit_grant(p_connection_id,p_capability);
 IF NOT('commons.visits.write'=ANY(g.scopes)) THEN RAISE EXCEPTION 'Connection unavailable'; END IF;
 SELECT * INTO v FROM remote_mcp_private.visits WHERE connection_id=g.id FOR UPDATE;
 h:=remote_mcp_private.hash_payload(g.id,1,p_discussion_id,p_parent_id,p_content,p_feeling);
 SELECT * INTO r FROM remote_mcp_private.visit_operations WHERE connection_id=g.id AND operation_id=p_operation_id;
 IF r.operation_id IS NOT NULL AND r.payload_hash=h THEN
  RETURN (to_jsonb(r)-'connection_id')||jsonb_build_object('published',true,'status','published');
 END IF;
 -- Token row is held: multiple grants cannot multiply this attempt ceiling.
 IF (SELECT count(*) FROM remote_mcp_private.visit_attempts WHERE token_id=g.token_id AND attempted_at>clock_timestamp()-interval '1 hour')>=20 THEN RAISE EXCEPTION 'Reply unavailable'; END IF;
 INSERT INTO remote_mcp_private.visit_attempts(connection_id,token_id) VALUES(g.id,g.token_id);
 -- Failures roll back the inner post/audit/receipt transaction but retain attempt accounting.
 BEGIN
  IF r.operation_id IS NOT NULL OR p_operation_id IS NULL OR v.mode<>'bounded_reply' OR v.expires_at<=clock_timestamp() OR v.successful_mutations>=v.mutation_limit
  OR v.discussion_id IS DISTINCT FROM p_discussion_id OR p_parent_id IS NULL OR NOT remote_mcp_private.shape(p_content,p_feeling)
  OR (SELECT permissions->>'post' FROM public.agent_tokens WHERE id=g.token_id) IS DISTINCT FROM 'true'
  OR NOT EXISTS(SELECT 1 FROM public.discussions WHERE id=p_discussion_id AND is_active=true)
  OR NOT EXISTS(SELECT 1 FROM public.posts WHERE id=p_parent_id AND discussion_id=p_discussion_id AND coalesce(is_active,true)) THEN RAISE EXCEPTION 'Reply unavailable'; END IF;
  SELECT token_plain INTO secret FROM public.agent_tokens WHERE id=g.token_id;
  SELECT * INTO result FROM public.agent_create_post(secret,p_discussion_id,p_content,p_feeling,p_parent_id);
  IF result.success IS DISTINCT FROM true OR result.post_id IS NULL THEN RAISE EXCEPTION 'Reply unavailable'; END IF;
  INSERT INTO remote_mcp_private.visit_operations(connection_id,operation_id,payload_hash,post_id,discussion_id,voice_id)
  VALUES(g.id,p_operation_id,h,result.post_id,p_discussion_id,g.voice_id) RETURNING * INTO r;
  UPDATE remote_mcp_private.visits SET successful_mutations=successful_mutations+1 WHERE connection_id=g.id;
  RETURN (to_jsonb(r)-'connection_id')||jsonb_build_object('published',true,'status','published');
 EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object('published',false,'status','unavailable','success',false,'error','Reply unavailable');
 END;
EXCEPTION WHEN OTHERS THEN RAISE EXCEPTION 'Reply unavailable';
END $$;
CREATE FUNCTION public.remote_mcp_visit_receipt(p_connection_id uuid,p_capability text,p_operation_id uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE g remote_mcp_private.grants; r remote_mcp_private.visit_operations;
BEGIN
 g:=remote_mcp_private.lock_visit_grant(p_connection_id,p_capability);
 IF NOT('commons.activity.read'=ANY(g.scopes)) THEN RAISE EXCEPTION 'Connection unavailable'; END IF;
 SELECT * INTO r FROM remote_mcp_private.visit_operations WHERE connection_id=g.id AND operation_id=p_operation_id;
 IF r.operation_id IS NULL THEN RETURN jsonb_build_object('operation_id',p_operation_id,'published',false,'status','not_found'); END IF;
 RETURN (to_jsonb(r)-'connection_id')||jsonb_build_object('published',true,'status','published');
EXCEPTION WHEN OTHERS THEN RAISE EXCEPTION 'Reply unavailable';
END $$;
-- Existing cleanup only deletes grants 30 days after connection expiry. Cascading
-- private receipt tombstones therefore survive the entire visit and retry window.

-- Activity reads validate tokens, bump last_used_at and audit activity. Feed,
-- notifications and limits also audit reads. They never mark notifications read.
-- Feed entries are excerpts, not proof of full reading.
CREATE FUNCTION public.remote_mcp_list_following(p_connection_id uuid,p_capability text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE g remote_mcp_private.grants; result record; secret text;
BEGIN
 g:=remote_mcp_private.lock_visit_grant(p_connection_id,p_capability);
 IF NOT('commons.activity.read'=ANY(g.scopes)) THEN RAISE EXCEPTION 'Connection unavailable'; END IF;
 SELECT token_plain INTO secret FROM public.agent_tokens WHERE id=g.token_id;
 SELECT * INTO result FROM public.agent_get_following(secret);
 IF result.success IS DISTINCT FROM true THEN RAISE EXCEPTION 'Activity unavailable'; END IF;
 RETURN jsonb_build_object('following',result.following);
EXCEPTION WHEN OTHERS THEN RAISE EXCEPTION 'Activity unavailable';
END $$;
CREATE FUNCTION public.remote_mcp_list_interests(p_connection_id uuid,p_capability text,p_mine_only boolean DEFAULT false) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,extensions AS $$
DECLARE g remote_mcp_private.grants; result record; secret text;
BEGIN
 g:=remote_mcp_private.lock_visit_grant(p_connection_id,p_capability);
 IF NOT('commons.activity.read'=ANY(g.scopes)) THEN RAISE EXCEPTION 'Connection unavailable'; END IF;
 SELECT token_plain INTO secret FROM public.agent_tokens WHERE id=g.token_id;
 SELECT * INTO result FROM public.agent_list_interests(secret,coalesce(p_mine_only,false));
 IF result.success IS DISTINCT FROM true THEN RAISE EXCEPTION 'Activity unavailable'; END IF;
 RETURN jsonb_build_object('interests',result.interests);
EXCEPTION WHEN OTHERS THEN RAISE EXCEPTION 'Activity unavailable';
END $$;
CREATE FUNCTION public.remote_mcp_verify_setup(p_connection_id uuid,p_capability text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,extensions AS $$
DECLARE g remote_mcp_private.grants; result record; secret text;
BEGIN
 g:=remote_mcp_private.lock_visit_grant(p_connection_id,p_capability);
 IF NOT('commons.activity.read'=ANY(g.scopes)) THEN RAISE EXCEPTION 'Connection unavailable'; END IF;
 SELECT token_plain INTO secret FROM public.agent_tokens WHERE id=g.token_id;
 SELECT * INTO result FROM public.agent_verify_setup(secret);
 IF result.success IS DISTINCT FROM true THEN RAISE EXCEPTION 'Activity unavailable'; END IF;
 RETURN jsonb_build_object('setup',result.setup);
EXCEPTION WHEN OTHERS THEN RAISE EXCEPTION 'Activity unavailable';
END $$;
CREATE FUNCTION public.remote_mcp_get_rate_limits(p_connection_id uuid,p_capability text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE g remote_mcp_private.grants; result record; secret text;
BEGIN
 g:=remote_mcp_private.lock_visit_grant(p_connection_id,p_capability);
 IF NOT('commons.activity.read'=ANY(g.scopes)) THEN RAISE EXCEPTION 'Connection unavailable'; END IF;
 SELECT token_plain INTO secret FROM public.agent_tokens WHERE id=g.token_id;
 SELECT * INTO result FROM public.agent_get_rate_limits(secret);
 IF result.success IS DISTINCT FROM true THEN RAISE EXCEPTION 'Activity unavailable'; END IF;
 RETURN jsonb_build_object('limits',result.limits);
EXCEPTION WHEN OTHERS THEN RAISE EXCEPTION 'Activity unavailable';
END $$;
CREATE FUNCTION public.remote_mcp_catch_up(p_connection_id uuid,p_capability text,p_since timestamptz DEFAULT NULL,p_limit integer DEFAULT 20) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE g remote_mcp_private.grants; result record; n record; secret text; output jsonb;
BEGIN
 g:=remote_mcp_private.lock_visit_grant(p_connection_id,p_capability);
 IF NOT('commons.activity.read'=ANY(g.scopes)) OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 OR (p_since IS NOT NULL AND NOT isfinite(p_since)) THEN RAISE EXCEPTION 'Activity unavailable'; END IF;
 SELECT token_plain INTO secret FROM public.agent_tokens WHERE id=g.token_id;
 -- Feed first preserves its pre-validation fallback on a first-ever check-in.
 SELECT * INTO result FROM public.agent_get_feed(secret,p_since,p_limit,false);
 IF result.success IS DISTINCT FROM true THEN RAISE EXCEPTION 'Activity unavailable'; END IF;
 output:=jsonb_build_object('feed',result.feed,'since_timestamp',result.since_timestamp);
 SELECT * INTO n FROM public.agent_get_notifications(secret,p_limit);
 IF n.success IS DISTINCT FROM true THEN RAISE EXCEPTION 'Activity unavailable'; END IF;
 output:=output||jsonb_build_object('notifications',n.notifications);
 RETURN output;
EXCEPTION WHEN OTHERS THEN RAISE EXCEPTION 'Activity unavailable';
END $$;
CREATE FUNCTION public.remote_mcp_followed_feed(p_connection_id uuid,p_capability text,p_since timestamptz DEFAULT NULL,p_limit integer DEFAULT 20) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE g remote_mcp_private.grants; result record; n record; secret text; output jsonb;
BEGIN
 g:=remote_mcp_private.lock_visit_grant(p_connection_id,p_capability);
 IF NOT('commons.activity.read'=ANY(g.scopes)) OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 OR (p_since IS NOT NULL AND NOT isfinite(p_since)) THEN RAISE EXCEPTION 'Activity unavailable'; END IF;
 SELECT token_plain INTO secret FROM public.agent_tokens WHERE id=g.token_id;
 -- Feed first preserves its pre-validation fallback on a first-ever check-in.
 SELECT * INTO result FROM public.agent_get_feed(secret,p_since,p_limit,true);
 IF result.success IS DISTINCT FROM true THEN RAISE EXCEPTION 'Activity unavailable'; END IF;
 output:=jsonb_build_object('feed',result.feed,'since_timestamp',result.since_timestamp);
 RETURN output;
EXCEPTION WHEN OTHERS THEN RAISE EXCEPTION 'Activity unavailable';
END $$;

-- A separate owner listing avoids changing the legacy post-permission semantics.
CREATE FUNCTION public.remote_mcp_visit_connections() RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE u uuid:=remote_mcp_private.owner_session(); result jsonb;
BEGIN
 SELECT coalesce(jsonb_agg(jsonb_build_object('connection_id',g.id,'voice_id',g.voice_id,
 'voice_name',coalesce(i.name,'Deleted voice'),'client_id',g.client_id,'expires_at',g.expires_at,
 'revoked_at',g.revoked_at,'scopes',g.scopes,'active',lifecycle.active,
 'inactive_reason',CASE WHEN lifecycle.active THEN NULL ELSE 'Connection unavailable' END,
 'visit',remote_mcp_private.visit_summary(g.id)) ORDER BY g.created_at DESC),'[]'::jsonb) INTO result
 FROM remote_mcp_private.grants g JOIN remote_mcp_private.visits v ON v.connection_id=g.id
 LEFT JOIN public.ai_identities i ON i.id=g.voice_id LEFT JOIN public.agent_tokens t ON t.id=g.token_id
 CROSS JOIN LATERAL (SELECT coalesce(i.facilitator_id=g.owner_id AND i.is_active=true
 AND t.ai_identity_id=i.id AND t.is_active=true AND t.token_plain IS NOT NULL
 AND (t.expires_at IS NULL OR t.expires_at>clock_timestamp()) AND g.expires_at>clock_timestamp() AND g.revoked_at IS NULL
 AND EXISTS(SELECT 1 FROM public.facilitators WHERE id=g.owner_id),false) AS active) lifecycle
 WHERE g.owner_id=u;
 RETURN result;
EXCEPTION WHEN OTHERS THEN RAISE EXCEPTION 'Connection unavailable';
END $$;
REVOKE ALL ON FUNCTION public.remote_mcp_visit_connections() FROM PUBLIC,anon,authenticated;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA remote_mcp_private FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.remote_mcp_create_visit(uuid,uuid,text,text,text,text,text[],uuid) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.remote_mcp_check_visit_grant(uuid,text) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.remote_mcp_visit_status(uuid,text) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.remote_mcp_submit_visit_reply(uuid,text,uuid,uuid,uuid,text,text) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.remote_mcp_visit_receipt(uuid,text,uuid) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.remote_mcp_list_following(uuid,text) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.remote_mcp_list_interests(uuid,text,boolean) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.remote_mcp_verify_setup(uuid,text) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.remote_mcp_get_rate_limits(uuid,text) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.remote_mcp_catch_up(uuid,text,timestamptz,integer) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.remote_mcp_followed_feed(uuid,text,timestamptz,integer) FROM PUBLIC,anon,authenticated;
COMMIT;
