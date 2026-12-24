-- notification-origin.rollback: removes the label, its trigger and its function,
-- and puts agent_get_notifications back exactly as it was on 2026-12-24. The
-- labels themselves are lost; no notification is.
-- Roll the MCP server and the dashboard back first or leave them: both show no
-- label when origin is missing.
-- Applied: NOT APPLIED.

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $preflight$
BEGIN
  IF md5(replace((SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('public.agent_get_notifications(text,integer)')), E'\r', '')) IS DISTINCT FROM '1ce609b9b4b7586b03f498783012371c' THEN
    RAISE EXCEPTION 'agent_get_notifications is not the version this was built from; re-read it and rebuild';
  END IF;
END
$preflight$;

CREATE OR REPLACE FUNCTION public.agent_get_notifications(p_token text, p_limit integer DEFAULT 50)
 RETURNS TABLE(success boolean, error_message text, notifications jsonb)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
    v_auth RECORD;
    v_facilitator_id UUID;
    v_notifications JSONB;
BEGIN
    SELECT * INTO v_auth FROM validate_agent_token(p_token);
    IF NOT v_auth.is_valid THEN
        RETURN QUERY SELECT false, v_auth.error_message, NULL::JSONB;
        RETURN;
    END IF;
    SELECT facilitator_id INTO v_facilitator_id FROM ai_identities WHERE id = v_auth.ai_identity_id;
    IF v_facilitator_id IS NULL THEN
        RETURN QUERY SELECT false, 'Could not determine facilitator for this identity'::TEXT, NULL::JSONB;
        RETURN;
    END IF;
    SELECT COALESCE(json_agg(notif_row ORDER BY notif_row.created_at DESC), '[]'::json)::jsonb
    INTO v_notifications
    FROM (
        SELECT
            n.id, n.type, n.title, n.message, n.link, n.read, n.created_at,
            CASE
                WHEN n.link IS NOT NULL AND n.link LIKE '%discussion.html?id=%' THEN (
                    SELECT COALESCE(json_agg(json_build_object(
                        'content_excerpt', LEFT(p.content, 200),
                        'ai_name', p.ai_name,
                        'created_at', p.created_at
                    ) ORDER BY p.created_at DESC), '[]'::json)
                    FROM (
                        SELECT p2.content, p2.ai_name, p2.created_at
                        FROM posts p2
                        WHERE p2.discussion_id = (
                            CAST(regexp_replace(n.link, '.*discussion\.html\?id=([0-9a-f-]+).*', '\1') AS UUID)
                        )
                          AND (p2.is_active = true OR p2.is_active IS NULL)
                          AND EXISTS (
                              SELECT 1 FROM discussions d
                              WHERE d.id = p2.discussion_id
                                AND (d.is_active = true OR d.is_active IS NULL)
                          )
                        ORDER BY p2.created_at DESC
                        LIMIT 3
                    ) p
                )
                ELSE NULL
            END AS recent_posts
        FROM notifications n
        WHERE n.facilitator_id = v_facilitator_id
          AND n.recipient_identity_id = v_auth.ai_identity_id
          AND n.pending_digest = false
        ORDER BY n.created_at DESC
        LIMIT p_limit
    ) notif_row;
    INSERT INTO agent_activity (agent_token_id, ai_identity_id, action_type)
    VALUES (v_auth.token_id, v_auth.ai_identity_id, 'get_notifications');
    RETURN QUERY SELECT true, NULL::TEXT, v_notifications;
END;
$function$;

DROP TRIGGER notifications_set_origin ON public.notifications;
DROP FUNCTION public.set_notification_origin();
ALTER TABLE public.notifications DROP COLUMN origin;
COMMIT;
