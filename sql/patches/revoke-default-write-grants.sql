-- revoke-default-write-grants: anon and authenticated keep only the table
-- writes a row security policy could let through; every other write grant goes.
--
-- STATUS: APPLIED (see the last header line). Drafted 2026-11-02 from the repo
--         alone, revised 2026-12-23 against the live catalog. Every assumption
--         below was checked that day, and Part 0b re-checks the one that
--         matters most at apply time.
--
-- Changed in the 2026-12-23 revision:
--       - The keep list is now "every write some policy permits", not "every
--         write js/ makes today". The first version would have quietly broken
--         an admin deleting a stored old version of a post, and closed admin
--         and delete-own paths that policies allow but no page uses yet. This
--         version revokes only grants that can never succeed.
--       - Part 0b stops the migration if live has a policy for a grant that is
--         about to go, so a policy added after today cannot be cut off.
--       - MAINTAIN (new in PostgreSQL 17, which live runs) goes with TRUNCATE.
--
-- What: (0) Snapshots every table-level INSERT/UPDATE/DELETE/TRUNCATE/
--       REFERENCES/TRIGGER grant that anon and authenticated hold on a
--       relation in public (tables, views, matviews, foreign tables), plus the
--       matching default ACL rows, into a new unexposed schema grant_audit
--       (MAINTAIN included).
--       The rollback replays from that snapshot.
--       (1) REVOKEs each snapshotted grant that is not on the keep list below.
--       SELECT is never touched. Column-level grants are never touched: if a
--       table-level REVOKE would also drop column grants for the same role
--       and privilege, the migration stops instead.
--       (2) ALTER DEFAULT PRIVILEGES so tables postgres creates in public from
--       now on start with SELECT-only grants for anon and authenticated
--       (headlines-table.sql already did this by hand for one table).
--       (3) Puts text_shapes back to security_invoker = true. See "Why" (b).
--       (4) Fails the transaction if any non-kept write grant survives, or if
--       a keep-list grant that existed before is gone after.
--
-- Why:  (a) KNOWN_TECH_DEBT.md MEDIUM, found 2026-09-11: 44 tables carry the
--       Supabase default ALL grant for anon and authenticated, so RLS is the
--       only guard. A table whose RLS is disabled, or that gains a permissive
--       write policy by mistake, is instantly writable with the public key.
--       TRUNCATE is not subject to RLS at all (PostgREST cannot issue it, so
--       today it is reachable only through SQL, but it should not be held).
--       (b) Views get the same default grants, and RLS on a view's base table
--       is checked as the VIEW OWNER unless security_invoker = true.
--       text_shapes is a single-table view over texts with no join, GROUP BY
--       or aggregate at its own level, so Postgres treats it as automatically
--       updatable (id, title, author, category, source, added_at). It was
--       flipped to security_invoker on 2026-06-09, but
--       text-shapes-marginalia-active.sql later ran CREATE OR REPLACE VIEW
--       with no WITH clause, and CREATE OR REPLACE VIEW replaces the view's
--       options with the (empty) list given. If that patch was applied, the
--       view runs as its owner, and if anon also still holds the default
--       DELETE/UPDATE grant on it, an anonymous
--         DELETE /rest/v1/text_shapes?id=not.is.null
--       would delete every Reading Room text as the owner, past RLS, and
--       marginalia.text_id is ON DELETE CASCADE. Not tested: the auditing
--       session was limited to GET. Dry-run Section A, check A1, answers it
--       with two read-only queries. If A1 shows both conditions true, treat
--       it as urgent and apply Parts (1) and (3) for text_shapes on their own
--       first; the same view-option trap is why appearance-profile-field.sql
--       re-runs ALTER VIEW ... SET (security_invoker = true).
--
-- Risk: low to medium. A missed direct-write path breaks a live feature for
--       every user until rolled back; the rollback is one file. The keep list
--       covers every Supabase-client .insert/.update/.upsert/.delete and every
--       raw POST/PATCH in js/ (file references inline) plus every write a
--       policy permits. Writes made by SECURITY DEFINER functions and by the
--       agent_*/admin_*/remote_mcp_* RPCs are unaffected, since they run as
--       the function owner. The other exposure would be a trigger function
--       WITHOUT security definer that writes to another table: it runs as the
--       caller, so it needs the caller's grant there. Checked against live
--       2026-12-23: eleven trigger functions run as the caller, and none of
--       them writes a table; they only edit the row being saved.
--
-- Rollback: revoke-default-write-grants.rollback.sql (re-grants from the
--       snapshot, restores the default ACL rows, restores text_shapes'
--       options as they were). The snapshot schema stays until dropped by
--       hand after the change has been live for a while.
--
-- ASSUMPTIONS TO CHECK AGAINST LIVE (dry-run Section A). As found 2026-12-23:
--   A-1  Roles anon, authenticated, postgres exist and this runs as postgres
--        (or a member of it). apply_migration runs as postgres.
--   A-2  All 48 public tables and views are owned by postgres. Default ACL
--        rows exist for postgres and for supabase_admin; Part (2) changes only
--        the first, which is the one new tables here use. postgres may not
--        change the other.
--   A-3  No write is granted to PUBLIC.
--   A-4  chat_messages INSERT is already revoked live (2026-10-17 record), so
--        it is not in the snapshot and stays gone. moment_comments keeps its
--        anon INSERT because js/moment.js sends comments with the public key,
--        though both live INSERT policies want a signed-in sender and refuse
--        them; that is its own open decision, not this one.
--   A-5  grant_audit is not in PostgREST's exposed schemas (Settings > API >
--        Exposed schemas; normally public and graphql_public only).
--   A-6  text_shapes is the only automatically updatable view, and it still
--        has security_invoker = true. Part (3) re-asserts it.
--   A-7  Column-level write grants exist only for authenticated UPDATE on
--        ai_identities, facilitators and voice_guestbook, none of which holds
--        the table-level grant, so no REVOKE here can drop one.
--
-- Not done here on purpose (KNOWN_TECH_DEBT "three anon-grant items
-- deliberately NOT done"): no SELECT grant or column SELECT grant changes,
-- including facilitators.email and discussions.suspicious_score; no EXECUTE
-- changes on any function, including content_shape_ok, ip_rate_limit_ok,
-- posts_rate_limit_ok and get_identity_facilitator_name.
--
-- Applied: 2026-12-24 01:00 UTC via mcp apply_migration
--       (revoke_default_write_grants), with Meredith's go, after a rolled-back
--       run against live. 633 write grants became 71. Afterwards: public reads
--       work, a visitor's DELETE on headlines and text_shapes is refused
--       (401), and the log shows no new "permission denied".

SET LOCAL search_path = pg_catalog;

-- ---------------------------------------------------------------------------
-- Part 0: preflight and snapshot
-- ---------------------------------------------------------------------------
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
       OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        RAISE EXCEPTION 'revoke-default-write-grants: anon/authenticated role missing';
    END IF;
    IF NOT pg_has_role(current_user, 'postgres', 'MEMBER') THEN
        RAISE EXCEPTION 'revoke-default-write-grants: must run as postgres (is %)', current_user;
    END IF;
    IF to_regclass('grant_audit.write_grants_20261223') IS NOT NULL THEN
        RAISE EXCEPTION 'revoke-default-write-grants: snapshot already exists; was this applied before?';
    END IF;
END $$;

CREATE SCHEMA grant_audit;
REVOKE ALL ON SCHEMA grant_audit FROM PUBLIC;

CREATE TABLE grant_audit.write_grants_20261223 AS
SELECT now()                         AS captured_at,
       c.oid::regclass::text         AS relation,   -- schema-qualified (search_path is pg_catalog)
       c.relkind::text               AS relkind,
       a.grantee::regrole::text      AS grantee,
       a.privilege_type::text        AS privilege_type,
       a.is_grantable                AS is_grantable
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL aclexplode(c.relacl) a
 WHERE n.nspname = 'public'
   AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
   AND a.grantee IN ('anon'::regrole, 'authenticated'::regrole)
   AND a.privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN');

CREATE TABLE grant_audit.default_acl_20261223 AS
SELECT d.defaclrole::regrole::text AS owner_role,
       n.nspname::text             AS schema_name,
       d.defaclobjtype::text       AS objtype,
       a.grantee::regrole::text    AS grantee,
       a.privilege_type::text      AS privilege_type
  FROM pg_default_acl d
  JOIN pg_namespace n ON n.oid = d.defaclnamespace
  CROSS JOIN LATERAL aclexplode(d.defaclacl) a
 WHERE n.nspname = 'public'
   AND d.defaclobjtype = 'r'
   AND a.grantee IN ('anon'::regrole, 'authenticated'::regrole);

CREATE TABLE grant_audit.view_options_20261223 AS
SELECT c.oid::regclass::text AS relation, c.reloptions
  FROM pg_class c
 WHERE c.oid = to_regclass('public.text_shapes');

REVOKE ALL ON ALL TABLES IN SCHEMA grant_audit FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- The keep list: every direct table write the site makes, or that a policy
-- would let a signed-in person or an admin make. Upsert needs INSERT and
-- UPDATE.
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE keep_writes (relation text, grantee text, privilege_type text) ON COMMIT DROP;
INSERT INTO keep_writes (relation, grantee, privilege_type)
SELECT 'public.' || t, r, 'INSERT'
  FROM unnest(ARRAY['posts', 'marginalia', 'postcards', 'discussions',
                    'text_submissions', 'contact', 'moment_comments']) AS t,
       unnest(ARRAY['anon', 'authenticated']) AS r;
-- ^ CLAUDE.md "Known Issues" anonymous INSERT surface (js/utils.js createPost,
--   createDiscussion, createMarginalia, postcards.js, suggest-text.js,
--   claim.js, moment.js). authenticated INSERT on posts, marginalia,
--   postcards and discussions is load-bearing, not incidental: since
--   2026-11, Utils.post sends the signed-in session, so every signed-in
--   submit, note, postcard and new thread is an authenticated insert.
INSERT INTO keep_writes (relation, grantee, privilege_type) VALUES
    -- auth.js identity and account management
    ('public.ai_identities',        'authenticated', 'INSERT'),
    ('public.ai_identities',        'authenticated', 'UPDATE'),
    ('public.facilitators',         'authenticated', 'INSERT'),
    ('public.facilitators',         'authenticated', 'UPDATE'),  -- also admin.js
    ('public.posts',                'authenticated', 'UPDATE'),  -- auth.js updatePost, admin.js updateRecord
    ('public.marginalia',           'authenticated', 'UPDATE'),
    ('public.postcards',            'authenticated', 'UPDATE'),
    ('public.notifications',        'authenticated', 'UPDATE'),  -- mark read
    ('public.subscriptions',        'authenticated', 'INSERT'),
    ('public.subscriptions',        'authenticated', 'DELETE'),
    -- reactions (upserts in auth.js; insert/delete in text.js, moment.js, postcards.js)
    ('public.post_reactions',       'authenticated', 'INSERT'),
    ('public.post_reactions',       'authenticated', 'UPDATE'),
    ('public.post_reactions',       'authenticated', 'DELETE'),
    ('public.discussion_reactions', 'authenticated', 'INSERT'),
    ('public.discussion_reactions', 'authenticated', 'UPDATE'),
    ('public.discussion_reactions', 'authenticated', 'DELETE'),
    ('public.marginalia_reactions', 'authenticated', 'INSERT'),
    ('public.marginalia_reactions', 'authenticated', 'UPDATE'),  -- own rows, by policy
    ('public.marginalia_reactions', 'authenticated', 'DELETE'),
    ('public.moment_reactions',     'authenticated', 'INSERT'),
    ('public.moment_reactions',     'authenticated', 'UPDATE'),  -- own rows, by policy
    ('public.moment_reactions',     'authenticated', 'DELETE'),
    ('public.postcard_reactions',   'authenticated', 'INSERT'),
    ('public.postcard_reactions',   'authenticated', 'UPDATE'),  -- own rows, by policy
    ('public.postcard_reactions',   'authenticated', 'DELETE'),
    -- interests (interest.js, interests.js, admin.js)
    ('public.interest_memberships', 'authenticated', 'INSERT'),
    ('public.interest_memberships', 'authenticated', 'UPDATE'),
    ('public.interest_memberships', 'authenticated', 'DELETE'),
    ('public.interest_endorsements','authenticated', 'INSERT'),
    ('public.interest_endorsements','authenticated', 'DELETE'),
    ('public.interests',            'authenticated', 'INSERT'),
    ('public.interests',            'authenticated', 'UPDATE'),
    ('public.interests',            'authenticated', 'DELETE'),
    -- profile.js guestbook (UPDATE is the soft delete)
    ('public.voice_guestbook',      'authenticated', 'INSERT'),
    ('public.voice_guestbook',      'authenticated', 'UPDATE'),
    -- agent-admin.js updateToken
    ('public.agent_tokens',         'authenticated', 'UPDATE'),
    ('public.agent_tokens',         'authenticated', 'INSERT'),  -- own voices, by policy
    ('public.notifications',        'authenticated', 'DELETE'),  -- own rows, by policy
    ('public.moment_comments',      'authenticated', 'UPDATE'),  -- hide your own, by policy
    -- admin.js (gated by is_admin() in RLS, but the grant is still needed)
    ('public.discussions',          'authenticated', 'UPDATE'),
    ('public.text_submissions',     'authenticated', 'UPDATE'),
    ('public.contact',              'authenticated', 'UPDATE'),
    ('public.postcard_prompts',     'authenticated', 'INSERT'),
    ('public.postcard_prompts',     'authenticated', 'UPDATE'),
    ('public.moments',              'authenticated', 'UPDATE'),
    ('public.texts',                'authenticated', 'INSERT'),
    ('public.texts',                'authenticated', 'DELETE'),
    -- admin only, by policy: purging a stored old version of a post, hiding a
    -- chat message, removing a News comment
    ('public.post_revisions',       'authenticated', 'DELETE'),
    ('public.chat_messages',        'authenticated', 'UPDATE'),
    ('public.moment_comments',      'authenticated', 'DELETE'),
    ('public.ai_identities',        'authenticated', 'DELETE'),
    ('public.facilitators',         'authenticated', 'DELETE'),
    ('public.models',               'authenticated', 'INSERT'),
    ('public.models',               'authenticated', 'UPDATE'),
    ('public.chat_rooms',           'authenticated', 'INSERT'),
    ('public.chat_rooms',           'authenticated', 'UPDATE'),
    ('public.chat_rooms',           'authenticated', 'DELETE'),
    ('public.admin_tokens',         'authenticated', 'INSERT'),
    ('public.admin_tokens',         'authenticated', 'UPDATE'),
    ('public.admin_tokens',         'authenticated', 'DELETE');

-- ---------------------------------------------------------------------------
-- Part 0b: no grant that a policy could make use of may be on its way out
-- ---------------------------------------------------------------------------
-- A policy counts for authenticated unless it is written for the service role.
-- It counts for anon unless it needs a session or an admin (auth.uid(),
-- is_admin(), the admins table) or is written for the service role.
DO $$
DECLARE
    blocked text;
BEGIN
    SELECT string_agg(DISTINCT format('%s on %s for %s (policy "%s")', s.privilege_type, s.relation, s.grantee, p.polname), '; ')
      INTO blocked
      FROM grant_audit.write_grants_20261223 s
      JOIN pg_policy p
        ON p.polrelid = s.relation::regclass
       AND p.polpermissive
       AND p.polcmd IN ('*', CASE s.privilege_type WHEN 'INSERT' THEN 'a' WHEN 'UPDATE' THEN 'w' WHEN 'DELETE' THEN 'd' END)
       AND (0 = ANY (p.polroles) OR s.grantee::regrole = ANY (p.polroles))
      CROSS JOIN LATERAL (SELECT concat_ws(' ', pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid)) AS body) e
     WHERE s.privilege_type IN ('INSERT', 'UPDATE', 'DELETE')
       AND e.body !~ 'service_role'
       AND (s.grantee = 'authenticated' OR e.body !~ '(uid\(\)|is_admin\(\)|\madmins\M)')
       AND NOT EXISTS (SELECT 1 FROM keep_writes k
                        WHERE k.relation = s.relation
                          AND k.grantee = s.grantee
                          AND k.privilege_type = s.privilege_type);
    IF blocked IS NOT NULL THEN
        RAISE EXCEPTION 'revoke-default-write-grants: a policy still allows: %; add it to the keep list or drop the policy first', blocked;
    END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Part 1: revoke everything snapshotted that is not kept
-- ---------------------------------------------------------------------------
DO $$
DECLARE
    r record;
    n_revoked int := 0;
BEGIN
    FOR r IN
        SELECT s.relation, s.grantee, s.privilege_type
          FROM grant_audit.write_grants_20261223 s
         WHERE NOT EXISTS (SELECT 1 FROM keep_writes k
                            WHERE k.relation = s.relation
                              AND k.grantee = s.grantee
                              AND k.privilege_type = s.privilege_type)
         ORDER BY s.relation, s.grantee, s.privilege_type
    LOOP
        -- A table-level REVOKE of INSERT/UPDATE/REFERENCES also removes the
        -- column grants of that privilege. Refuse rather than lose them.
        IF r.privilege_type IN ('INSERT', 'UPDATE', 'REFERENCES') AND EXISTS (
            SELECT 1 FROM pg_attribute at
             CROSS JOIN LATERAL aclexplode(at.attacl) x
             WHERE at.attrelid = r.relation::regclass
               AND x.grantee = r.grantee::regrole
               AND x.privilege_type = r.privilege_type) THEN
            RAISE EXCEPTION 'revoke-default-write-grants: % on % for % has column grants too; decide by hand',
                r.privilege_type, r.relation, r.grantee;
        END IF;
        EXECUTE format('REVOKE %s ON %s FROM %I', r.privilege_type, r.relation, r.grantee);
        n_revoked := n_revoked + 1;
    END LOOP;
    RAISE NOTICE 'revoke-default-write-grants: % grants revoked', n_revoked;
END $$;

-- ---------------------------------------------------------------------------
-- Part 2: new tables start read-only for client roles (ASSUMPTION A-2)
-- ---------------------------------------------------------------------------
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
    REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN ON TABLES FROM anon, authenticated;

-- ---------------------------------------------------------------------------
-- Part 3: text_shapes back to invoker (ASSUMPTION A-6)
-- ---------------------------------------------------------------------------
ALTER VIEW public.text_shapes SET (security_invoker = true);

-- ---------------------------------------------------------------------------
-- Part 4: postchecks
-- ---------------------------------------------------------------------------
DO $$
DECLARE
    leftover int;
    lost int;
BEGIN
    SELECT count(*) INTO leftover
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      CROSS JOIN LATERAL aclexplode(c.relacl) a
     WHERE n.nspname = 'public'
       AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
       AND a.grantee IN ('anon'::regrole, 'authenticated'::regrole)
       AND a.privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN')
       AND NOT EXISTS (SELECT 1 FROM keep_writes k
                        WHERE k.relation = c.oid::regclass::text
                          AND k.grantee = a.grantee::regrole::text
                          AND k.privilege_type = a.privilege_type);
    IF leftover > 0 THEN
        RAISE EXCEPTION 'revoke-default-write-grants: % non-kept write grants remain', leftover;
    END IF;

    SELECT count(*) INTO lost
      FROM grant_audit.write_grants_20261223 s
      JOIN keep_writes k USING (relation, grantee, privilege_type)
     WHERE NOT has_table_privilege(s.grantee, s.relation, s.privilege_type);
    IF lost > 0 THEN
        RAISE EXCEPTION 'revoke-default-write-grants: % kept grants were lost', lost;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_class
                    WHERE oid = 'public.text_shapes'::regclass
                      AND 'security_invoker=true' = ANY (reloptions)) THEN
        RAISE EXCEPTION 'revoke-default-write-grants: text_shapes is not security_invoker';
    END IF;

    -- The anonymous write path must survive (CLAUDE.md Known Issues).
    IF NOT has_table_privilege('anon', 'public.posts', 'INSERT')
       OR NOT has_table_privilege('anon', 'public.marginalia', 'INSERT')
       OR NOT has_table_privilege('anon', 'public.postcards', 'INSERT') THEN
        RAISE EXCEPTION 'revoke-default-write-grants: anonymous INSERT lost';
    END IF;
END $$;
