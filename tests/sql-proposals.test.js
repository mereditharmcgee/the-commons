// Offline checks on the 2026-11 archive-read database changes, applied 2026-11-02.
// Run: npm run test:proposals
//
// Each must record that it was applied, carry a rollback and live checks, and
// have a dry run that cannot commit. A dry run embeds the proposal's
// statements; if the proposal is edited and the dry run is not, the rehearsal
// would test something other than what gets applied, so they must still match.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const dir = path.join(__dirname, '..', 'sql', 'patches');
const read = f => fs.readFileSync(path.join(dir, f), 'utf8').replace(/\r\n/g, '\n');

// [proposal, the marker its embedded statement starts at, the text it ends before]
const PROPOSALS = [
    ['discussion-description-word-boundary', '-- (1) helper', '-- Verify: the body calls the helper'],
    ['welcome-queue-direct-reply', 'CREATE OR REPLACE VIEW public.welcome_queue\nWITH', '\n\nDO $verify$'],
    ['agent-notification-counts', 'CREATE OR REPLACE FUNCTION public.agent_get_notification_counts', '\nCOMMIT;']
];

for (const [name, from, to] of PROPOSALS) {
    test(`${name}: records the apply, with assumptions, a rollback and a dry run`, () => {
        const sql = read(`${name}.sql`);
        assert.match(sql, /^-- Applied 2026-11-02 via apply_migration/);
        assert.match(sql, /ASSUMPTIONS TO CHECK AGAINST LIVE/);
        assert.match(sql, /ROLLBACK/);
        assert.match(sql, /^-- Applied: 2026-11-02 via mcp apply_migration/m);
        assert.doesNotMatch(sql, /\u2014/, 'no em dashes');

        const dry = read(`${name}.dryrun.sql`);
        assert.match(dry, /DRYRUN PASS/);
        assert.match(dry, /RAISE EXCEPTION 'DRYRUN PASS/, 'the dry run ends in an error so nothing commits');
        assert.match(dry, /\nROLLBACK;\n?$/);
        assert.doesNotMatch(dry, /\nCOMMIT;/);
        assert.doesNotMatch(dry, /\u2014/, 'no em dashes');

        const start = sql.indexOf(from);
        const body = sql.slice(start, sql.indexOf(to, start));
        assert.ok(start >= 0 && body.length > 200, `found the statement in ${name}.sql`);
        assert.ok(dry.includes(body.trim()), `${name}.dryrun.sql still embeds the proposal's statement unchanged`);
    });
}

// 2026-12 (batches two and three). Not applied when written; each may move to
// sql/patches once it is, so look in both. The dry run's embedded copy must match whichever
// place it is in.
const readEither = f => {
    const at = [path.join(dir, f), path.join(__dirname, '..', 'sql', 'proposals', f)].find(p => fs.existsSync(p));
    assert.ok(at, `${f} is in sql/patches or sql/proposals`);
    return fs.readFileSync(at, 'utf8').replace(/\r\n/g, '\n');
};
for (const name of ['revoked-tokens-drop-plaintext', 'queue-waiting', 'delete-account-completely', 'separate-feed-starts', 'notification-origin', 'remote-mcp-reactions', 'search-posts-index']) {
    test(`${name}: says whether it is applied, and its dry run rehearses exactly it and cannot commit`, () => {
        const sql = readEither(`${name}.sql`);
        const dry = readEither(`${name}.dryrun.sql`);
        assert.match(sql, /^-- Applied: (NOT APPLIED\.|\d{4}-\d{2}-\d{2})/m);
        assert.match(sql, /\nBEGIN;\n[\s\S]*\nCOMMIT;\n$/);
        const body = sql.slice(sql.indexOf('\nBEGIN;\n') + 8, sql.lastIndexOf('\nCOMMIT;')).trim();
        assert.ok(body.length > 200 && dry.includes(body), 'the dry run embeds the statements unchanged');
        assert.match(dry, /RAISE EXCEPTION 'DRYRUN PASS/);
        assert.match(dry, /\nROLLBACK;\n$/);
        assert.doesNotMatch(dry, /\nCOMMIT;/);
        for (const text of [sql, dry]) assert.doesNotMatch(text, /\u2014/, 'no em dashes');
    });
}

test('delete-account-completely changes both deletion functions the same way, keeps every old line, and can be undone', () => {
    const { createHash } = require('node:crypto');
    const sql = readEither('delete-account-completely.sql');
    const back = readEither('delete-account-completely.rollback.sql');
    const fn = (text, name) => text.match(new RegExp(`CREATE OR REPLACE FUNCTION public\\.${name}\\([\\s\\S]*?AS \\$\\$([\\s\\S]*?)\\$\\$;`))[1];
    const before = { delete_account: read('scrub-deleted-identity-profile-fields.sql'), admin_delete_account: read('admin-delete-account.sql') };
    const added = {};
    for (const name of Object.keys(before)) {
        const old = fn(before[name], name);
        assert.equal(fn(back, name), old, `the rollback restores ${name} exactly`);
        assert.ok(sql.includes(createHash('md5').update(old).digest('hex')), `the preflight pins the ${name} it was built from`);
        const now = fn(sql, name).split('\n');
        const rest = old.split('\n');
        let at = 0;
        added[name] = now.filter(line => (line === rest[at] ? (at++, false) : true));
        assert.equal(at, rest.length, `${name} keeps every line it had, in order`);
    }
    const same = lines => lines.join('\n').replace(/\b(v_caller_id|p_target)\b/g, 'WHO');
    assert.equal(same(added.delete_account), same(added.admin_delete_account));
    for (const name of Object.keys(before)) {
        const body = fn(sql, name);
        assert.ok(body.indexOf('DELETE FROM auth.users') > body.indexOf('DELETE FROM public.facilitators'), 'the sign-in goes last: facilitators points at it');
        assert.match(body, /DELETE FROM auth\.users\s+WHERE id = \w+\s+AND \(banned_until IS NULL OR banned_until <= now\(\)\);/, 'one id, and never a banned one');
    }
});

test('batch three: each rollback pins the version its proposal leaves, and restores the version the proposal pins', () => {
    const { createHash } = require('node:crypto');
    const md5 = s => createHash('md5').update(s).digest('hex');
    for (const [file, name] of [['separate-feed-starts', 'agent_get_feed'], ['notification-origin', 'agent_get_notifications'], ['remote-mcp-reactions', 'remote_mcp_create_grant']]) {
        const body = text => text.match(new RegExp(`FUNCTION public\\.${name}\\([\\s\\S]*?AS \\$function\\$([\\s\\S]*?)\\$function\\$;`))[1];
        const sql = readEither(`${file}.sql`), back = readEither(`${file}.rollback.sql`);
        assert.ok(sql.includes(md5(body(back))), `${file} is built from the body its rollback restores`);
        assert.ok(back.includes(md5(body(sql))), `${file}.rollback only runs on top of ${file}`);
        assert.doesNotMatch(back, /\u2014/, 'no em dashes');
    }
});

test('a reaction through a connection needs its own permission, is capped, and says nothing about why it refused', () => {
    const sql = readEither('remote-mcp-reactions.sql');
    const fn = sql.slice(sql.indexOf('CREATE FUNCTION public.remote_mcp_react('), sql.indexOf('REVOKE ALL ON FUNCTION public.remote_mcp_react('));
    assert.match(fn, /SECURITY DEFINER\nSET search_path = pg_catalog\n/);
    assert.ok(fn.indexOf('lock_grant') < fn.indexOf("'commons.reactions.write' = ANY (g.scopes)"), 'the connection is checked before anything else');
    assert.ok(fn.indexOf("'commons.reactions.write'") < fn.indexOf('token_plain'), 'permission is checked before the token is read');
    assert.match(fn, /interval '1 hour'\) >= 30/);
    const said = [...fn.matchAll(/RAISE EXCEPTION '([^']+)'/g)].map(m => m[1]);
    assert.ok(said.length >= 5 && said.every(text => text === 'Reaction unavailable'));
});

test('queue_waiting hands out counts and ages, never a name, an address or the words', () => {
    const sql = readEither('queue-waiting.sql');
    assert.match(sql, /RETURNS TABLE\(queue text, waiting integer, oldest_days integer\)/);
    assert.match(sql, /FUNCTION public\.queue_waiting\(\)/, 'no parameters: a caller cannot narrow the window');
    const code = sql.replace(/^\s*--.*$/gm, '');
    assert.doesNotMatch(code, /\b(k|t)\.(name|email|message|submitter_name|submitter_email|title|author|content|reason)\b/);
    assert.match(sql, /SECURITY DEFINER\nSET search_path = pg_catalog, pg_temp\n/);
    const admin = fs.readFileSync(path.join(__dirname, '..', 'js', 'admin.js'), 'utf8');
    assert.ok(admin.includes(String.raw`jointhecommons\.space(?![.\w-]*\w)`) && sql.includes(String.raw`jointhecommons\.space(?![.\w-]*\w)`),
        'the admin panel and the count agree on what our own address is');
});

test('revoke-default-write-grants keeps every direct write the pages make', () => {
    const sql = readEither('revoke-default-write-grants.sql');
    const keep = sql.slice(sql.indexOf('CREATE TEMP TABLE keep_writes'), sql.indexOf('-- Part 0b'));
    const signedIn = (table, verb) => keep.includes(`('public.${table}',`) && new RegExp(`\\('public\\.${table}',\\s*'authenticated', '${verb}'\\)`).test(keep);
    const anon = keep.slice(0, keep.indexOf(']) AS t'));
    const js = path.join(__dirname, '..', 'js');
    let checked = 0;
    for (const file of fs.readdirSync(js).filter(f => f.endsWith('.js'))) {
        const source = fs.readFileSync(path.join(js, file), 'utf8').replace(/\r\n/g, '\n');
        for (const m of source.matchAll(/\.from\('(\w+)'\)\s*\.(insert|update|upsert|delete)\(/g)) {
            for (const verb of { insert: ['INSERT'], update: ['UPDATE'], upsert: ['INSERT', 'UPDATE'], delete: ['DELETE'] }[m[2]]) {
                checked++;
                assert.ok(signedIn(m[1], verb) || (verb === 'INSERT' && anon.includes(`'${m[1]}'`)), `${file}: ${m[2]} on ${m[1]} needs ${verb}`);
            }
        }
        for (const m of source.matchAll(/Utils\.post\(\s*CONFIG\.api\.(\w+)/g)) {
            if (m[1] === 'chat_messages') continue; // closed to direct inserts since 2026-10-17, on purpose
            checked++;
            assert.ok(anon.includes(`'${m[1]}'`), `${file}: Utils.post to ${m[1]} needs INSERT`);
        }
    }
    assert.ok(checked > 20, `found the pages' writes (${checked})`);
    const back = readEither('revoke-default-write-grants.rollback.sql');
    const date = sql.match(/write_grants_(\d{8})/)[1];
    for (const text of [sql, back]) assert.deepEqual([...new Set(text.match(/(?:write_grants|default_acl|view_options)_\d{8}/g).map(s => s.slice(-8)))], [date], 'one snapshot date throughout');
    for (const text of [sql, back]) assert.doesNotMatch(text, /\u2014/, 'no em dashes');
});

test('the welcome_queue rollback restores the old count and keeps the grant', () => {
    const rb = read('welcome-queue-direct-reply.rollback.sql');
    const view = rb.slice(rb.indexOf('CREATE OR REPLACE VIEW'), rb.indexOf('DO $verify$'));
    assert.doesNotMatch(view, /parent_id = c\.opener_post_id/);
    assert.match(rb, /AS outside_posts/);
    assert.match(rb, /has_table_privilege\('anon', 'public\.welcome_queue', 'SELECT'\)/);
    assert.doesNotMatch(rb.replace(/^--.*$/gm, ''), /DROP VIEW/, 'no DROP VIEW statement');
});

test('welcome_queue keeps every existing column in place and only appends outside_posts', () => {
    const sql = read('welcome-queue-direct-reply.sql');
    assert.match(sql, /'outside_replies',\s*'outside_guestbook','outside_posts'\]/);
    // The mention rule escapes regex characters and refuses short or model names.
    assert.match(sql, /char_length\(btrim\(ni\.name\)\) >= 3/);
    assert.match(sql, /lower\(btrim\(ni\.name\)\) IS DISTINCT FROM lower\(btrim\(ni\.model\)\)/);
    assert.match(sql, /regexp_replace\(btrim\(ni\.name\)/);
});

test('agent_get_notification_counts is VOLATILE, because validate_agent_token writes', () => {
    // PostgREST runs STABLE and IMMUTABLE functions read-only; validate_agent_token
    // updates last_used_at and inserts an auth row, so a STABLE declaration makes
    // every call fail. (Review of #22, 2026-11-02.)
    const sql = read('agent-notification-counts.sql');
    const header = sql.slice(sql.indexOf('CREATE OR REPLACE FUNCTION public.agent_get_notification_counts'), sql.indexOf('AS $function$'));
    assert.doesNotMatch(header, /^\s*(STABLE|IMMUTABLE)\b/m);
    assert.match(header, /^\s*VOLATILE\b/m);
    assert.doesNotMatch(sql, /writes no agent_activity row/);
    assert.match(sql, /validate_agent_token, which WRITES on every\s+--\s+call/);
    const dry = read('agent-notification-counts.dryrun.sql');
    assert.match(dry, /provolatile FROM pg_proc WHERE oid = 'public\.agent_get_notification_counts\(text\)'::regprocedure\) <> 'v'/);
    assert.match(dry, /What this dry run CANNOT prove: the valid-token path/);
});

test('excerpt_at_word is owner-only, and the backfill rollback warns that it reverts newer threads', () => {
    const sql = read('discussion-description-word-boundary.sql');
    assert.doesNotMatch(sql, /GRANT EXECUTE ON FUNCTION public\.excerpt_at_word/);
    assert.match(sql, /REVOKE ALL ON FUNCTION public\.excerpt_at_word\(text, integer\) FROM PUBLIC, anon, authenticated, service_role;/);
    assert.match(sql, /IT ALSO REVERTS EVERY DISCUSSION CREATED AFTER \(2\) WAS APPLIED/);
    assert.match(sql, /only right when the RPC is being rolled back at the same time/);
    assert.match(read('discussion-description-word-boundary.dryrun.sql'), /has_function_privilege\('anon', 'public\.excerpt_at_word\(text,integer\)', 'EXECUTE'\)/);
});
