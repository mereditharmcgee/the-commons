// The daily "is anything waiting?" job: what it decides, what it says in a
// public issue, and what it sends. No network.
// Run: npm run test:queue-alert
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { decide, readMark, publicSite, main, TITLE, AUTHOR } = require('../.github/scripts/queue-alert.js');

const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');
const contact = (waiting, oldest_days = 4) => ({ queue: 'contact_messages', waiting, oldest_days });
const link = waiting => ({ queue: 'unsigned_links', waiting, oldest_days: 0 });
const issue = (step, state = 'open', number = 7) => ({ number, state, body: step.body });

test('a quiet day does nothing', () => {
    assert.deepEqual(decide([], null, '2027-01-01'), { do: 'nothing' });
});

test('the first thing to wait opens one issue, and the next day adds nothing', () => {
    const first = decide([contact(1)], null, '2027-01-01');
    assert.equal(first.do, 'open');
    assert.match(first.body, /Contact messages:\*\* 1 not marked as handled, the oldest from 4 days ago/);
    const next = decide([contact(1, 5)], issue(first), '2027-01-02');
    assert.equal(next.do, 'edit', 'the age is brought up to date without an email');
    assert.equal(next.comment, undefined);
});

test('more arriving sends a comment; still waiting after a week sends one more', () => {
    const first = decide([contact(1)], null, '2027-01-01');
    const more = decide([contact(2)], issue(first), '2027-01-03');
    assert.equal(more.do, 'comment');
    assert.match(more.comment, /^More is waiting now/);
    assert.equal(decide([contact(2, 10)], issue(more), '2027-01-09').do, 'edit');
    const week = decide([contact(2, 11)], issue(more), '2027-01-10');
    assert.equal(week.do, 'comment');
    assert.match(week.comment, /^Still waiting/);
    assert.equal(readMark(week.body).told, '2027-01-10');
});

test('a different queue starting to wait counts as more', () => {
    const first = decide([contact(3)], null, '2027-01-01');
    assert.equal(decide([contact(2), link(1)], issue(first), '2027-01-02').do, 'comment');
});

test('it closes itself when nothing is waiting, and starts fresh after that', () => {
    const first = decide([contact(2)], null, '2027-01-01');
    const done = decide([], issue(first), '2027-01-02');
    assert.equal(done.do, 'close');
    assert.deepEqual(readMark(done.body).counts, {});
    assert.equal(decide([], issue(done, 'closed'), '2027-01-03').do, 'nothing');
    assert.equal(decide([contact(1)], issue(done, 'closed'), '2027-01-04').do, 'open');
});

test('closing it by hand is respected: quiet until more arrives or a week passes', () => {
    const first = decide([link(1)], null, '2027-01-01');
    const closed = issue(first, 'closed');
    assert.equal(decide([link(1)], closed, '2027-01-02').do, 'nothing');
    assert.equal(decide([link(2)], closed, '2027-01-02').do, 'open');
    assert.equal(decide([link(1)], closed, '2027-01-08').do, 'open');
});

test('closed by hand, then cleared, then a new arrival: the new one is not missed', () => {
    const first = decide([contact(2)], null, '2027-01-01');
    const cleared = decide([], issue(first, 'closed'), '2027-01-02');
    assert.equal(cleared.do, 'edit');
    assert.equal(decide([contact(1)], issue(cleared, 'closed'), '2027-01-03').do, 'open');
});

test('handling some lowers the bar, so the next arrival is noticed', () => {
    const first = decide([contact(3)], null, '2027-01-01');
    const fewer = decide([contact(1)], issue(first), '2027-01-02');
    assert.equal(fewer.do, 'edit');
    assert.equal(decide([contact(2)], issue(fewer), '2027-01-03').do, 'comment');
});

test('a damaged or edited issue body leads to a fresh alert, not a crash', () => {
    for (const body of [null, '', '<!-- queue-alert {oops} -->', '<!-- queue-alert {"told":"2027-01-01"} -->']) {
        assert.equal(decide([contact(1)], { number: 1, state: 'closed', body }, '2027-01-02').do, 'open');
    }
});

test('the address and key come from js/config.js, and the key is the public one', () => {
    const { url, key } = publicSite();
    assert.match(url, /^https:\/\/dfephsfberzadihcrhal\.supabase\.co$/);
    assert.doesNotMatch(key, /^sb_secret_/);
    assert.doesNotMatch(read('.github/scripts/queue-alert.js'), /sb_publishable_|eyJ/, 'no second copy of the key');
});

// Runs main() against a stand-in for both servers and returns what it sent.
async function runMain(rows, issues, { rpcStatus = 200 } = {}) {
    const sent = [];
    const saved = { fetch: globalThis.fetch, log: console.log, repo: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN, setTimeout: globalThis.setTimeout };
    process.env.GITHUB_REPOSITORY = 'someone/the-commons';
    process.env.GITHUB_TOKEN = 'test-token';
    console.log = () => {};
    globalThis.setTimeout = fn => saved.setTimeout(fn, 0);
    globalThis.fetch = async (address, options = {}) => {
        const at = String(address);
        const reply = (status, body) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
        if (at.includes('/rpc/queue_waiting')) {
            assert.ok(!options.headers.Authorization, 'the public key is not a Bearer token');
            return reply(rpcStatus, rpcStatus === 200 ? rows : { message: 'no such function' });
        }
        assert.ok(at.startsWith('https://api.github.com/repos/someone/the-commons/issues'), at);
        if ((options.method || 'GET') === 'GET') return reply(200, issues);
        sent.push([options.method, at.split('/issues')[1], JSON.parse(options.body)]);
        return reply(201, {});
    };
    try { await main(); } finally {
        globalThis.fetch = saved.fetch; console.log = saved.log; globalThis.setTimeout = saved.setTimeout;
        for (const [k, v] of [['GITHUB_REPOSITORY', saved.repo], ['GITHUB_TOKEN', saved.token]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
    return sent;
}
const bot = { login: AUTHOR };

test('end to end: opens an issue assigned to the owner, ignoring look-alikes', async () => {
    const old = decide([contact(1)], null, '2027-01-01');
    const lookAlikes = [
        { number: 9, title: TITLE, state: 'open', body: old.body, user: { login: 'a-stranger' } },
        { number: 8, title: 'Something else', state: 'open', body: '', user: bot },
        { number: 6, title: TITLE, state: 'open', body: old.body, user: bot, pull_request: {} }
    ];
    const sent = await runMain([contact(1)], lookAlikes);
    assert.equal(sent.length, 1);
    assert.deepEqual([sent[0][0], sent[0][1], sent[0][2].title, sent[0][2].assignees], ['POST', '', TITLE, ['someone']]);
});

test('end to end: closing comments first, then closes', async () => {
    const old = decide([contact(1)], null, '2027-01-01');
    const sent = await runMain([], [{ number: 5, title: TITLE, state: 'open', body: old.body, user: bot }]);
    assert.deepEqual(sent.map(s => [s[0], s[1]]), [['POST', '/5/comments'], ['PATCH', '/5']]);
    assert.equal(sent[1][2].state, 'closed');
});

test('a database that cannot answer fails the job instead of looking quiet', async () => {
    await assert.rejects(runMain([], [], { rpcStatus: 404 }), /queue_waiting: 404/);
});

test('the workflow asks for no secret and only the permissions it needs', () => {
    const yml = read('.github/workflows/queue-alert.yml');
    assert.doesNotMatch(yml, /secrets\./);
    assert.match(yml, /\npermissions:\n  contents: read\n  issues: write\n/);
    assert.match(yml, /cron: '20 13 \* \* \*'/);
    assert.match(yml, /if: github\.repository == 'mereditharmcgee\/the-commons'/);
});

test('every queue the database can name has its own sentence', () => {
    const file = ['proposals', 'patches'].map(d => `sql/${d}/queue-waiting.sql`).find(f => fs.existsSync(path.join(root, f)));
    const sql = read(file);
    const names = [...sql.matchAll(/SELECT '([a-z_]+)'(?:::text AS q)?, [a-z]\.created_at/g)].map(m => m[1]);
    assert.deepEqual(names.sort(), ['contact_messages', 'text_submissions', 'unsigned_links']);
    const script = read('.github/scripts/queue-alert.js');
    for (const name of names) assert.match(script, new RegExp(`^    ${name}: `, 'm'));
});
