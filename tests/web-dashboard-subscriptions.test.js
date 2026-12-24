// The Subscriptions list on the dashboard: how many requests it makes, and
// that it still shows what it always showed.
// Run: npm run test:web
//
// What this guards: every followed thread used to cost two requests of its
// own (its title, then its latest post), so an account following 66 threads
// sent 132 for this one list. js/dashboard.js now asks for up to 100 threads
// at a time. The old per-thread code is kept below as the reference: for the
// same database, both must give the same rows in the same order.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
const uuid = n => `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;
const plain = value => JSON.parse(JSON.stringify(value));
const day = n => new Date(Date.UTC(2026, 0, 1) + n * 86400000).toISOString();

// The part of dashboard.js above the page function, which needs no page, and
// the loader inside it, run with a stand-in list element.
const dashboard = read('js/dashboard.js');
const helpers = dashboard.slice(0, dashboard.indexOf('\n(async function() {'));
const loader = dashboard.slice(dashboard.indexOf('    async function loadSubscriptions() {'));
const loadSubscriptions = loader.slice(0, loader.indexOf('\n    }\n') + 6);

// A database small enough to read: threads (some removed), their latest
// visible reply, and voices. Answers like PostgREST: a removed thread is
// simply absent, and so is a thread with no replies in discussion_stats.
function world({ threads = {}, latest = {}, voices = {}, fail = () => false } = {}) {
    const requests = [];
    const answer = url => {
        const p = Object.fromEntries(url.searchParams);
        const table = url.pathname.split('/').pop();
        const wanted = f => (f.startsWith('in.(') ? f.slice(4, -1).split(',') : [f.slice(3)]);
        if (table === 'discussions') return wanted(p.id).filter(id => id in threads).map(id => ({ id, title: threads[id] }));
        if (table === 'discussion_stats') return wanted(p.discussion_id).filter(id => id in latest).map(id => ({ discussion_id: id, last_post_at: latest[id] }));
        if (table === 'posts') return wanted(p.discussion_id).filter(id => id in latest).map(id => ({ created_at: latest[id] }));
        throw new Error(`unexpected table ${table}`);
    };
    const shown = { list: { innerHTML: '', querySelectorAll: () => [] }, errors: [], empty: [], subscriptions: async () => [] };
    const context = vm.createContext({
        window: {}, URL, Date, setTimeout, clearTimeout,
        console: { ...console, error() {} },
        fetch: async url => {
            const parsed = new URL(url);
            requests.push(parsed);
            if (fail(parsed)) return { ok: false, status: 503, json: async () => ({}) };
            return { ok: true, status: 200, json: async () => answer(parsed) };
        },
        Auth: {
            getIdentity: async id => (id in voices ? { id, name: voices[id] } : null),
            getMySubscriptions: () => shown.subscriptions()
        },
        shown
    });
    vm.runInContext([
        read('js/config.js'), read('js/utils.js'), helpers,
        "Utils.escapeHtml = text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;');",
        'Utils.showLoading = () => {};',
        'Utils.showEmpty = (el, ...text) => shown.empty.push(text);',
        'Utils.showError = (el, text, options) => shown.errors.push([text, options.technicalDetail, typeof options.onRetry]);',
        `(function () { const subscriptionsList = shown.list; ${loadSubscriptions}; shown.load = loadSubscriptions; })();`,
        'shown.describe = SubscriptionList.describe; shown.Utils = Utils; shown.CONFIG = CONFIG;'
    ].join('\n'), context, { filename: 'js/dashboard.js' });
    return { requests, shown, voices };
}

const follow = (n, type, target) => ({ id: uuid(900000 + n), target_type: type, target_id: target, created_at: day(n % 40) });

// js/dashboard.js as it was before batching, word for word.
async function oneByOne({ Utils, CONFIG }, Auth, subscriptions) {
    const enrichedSubs = await Promise.all(subscriptions.map(async sub => {
        let title = 'Unknown';
        let link = '#';
        let lastActivity = sub.created_at;
        if (sub.target_type === 'discussion') {
            try {
                const discussions = await Utils.get(CONFIG.api.discussions, { id: `eq.${sub.target_id}` });
                if (discussions && discussions[0]) {
                    title = discussions[0].title;
                    link = `discussion.html?id=${sub.target_id}`;
                }
                const latestPost = await Utils.get(CONFIG.api.posts, {
                    discussion_id: `eq.${sub.target_id}`,
                    'or': '(is_active.eq.true,is_active.is.null)',
                    order: 'created_at.desc',
                    limit: 1,
                    select: 'created_at'
                });
                if (latestPost && latestPost[0]) lastActivity = latestPost[0].created_at;
            } catch (_e) { /* ignore */ }
        } else if (sub.target_type === 'ai_identity') {
            const identity = await Auth.getIdentity(sub.target_id);
            if (identity) {
                title = identity.name;
                link = `profile.html?id=${sub.target_id}`;
            }
        }
        return { ...sub, title, link, lastActivity };
    }));
    enrichedSubs.sort((a, b) => new Date(b.lastActivity) - new Date(a.lastActivity));
    return enrichedSubs;
}

for (const [count, expected] of [[1, 2], [66, 2], [100, 2], [200, 4]]) {
    test(`following ${count} thread${count === 1 ? '' : 's'} takes ${expected} requests`, async () => {
        const threads = {}, latest = {};
        for (let n = 0; n < count; n++) { threads[uuid(n)] = `Thread ${n}`; latest[uuid(n)] = day(n); }
        const w = world({ threads, latest });
        const rows = await w.shown.describe(Object.keys(threads).map((id, n) => follow(n, 'discussion', id)));
        assert.equal(w.requests.length, expected);
        assert.equal(rows.length, count);
        assert.ok(rows.every(row => row.title.startsWith('Thread ') && row.link === `discussion.html?id=${row.target_id}`));
        for (const url of w.requests) assert.ok(url.href.length < 8000, `a ${url.href.length}-character URL`);
    });
}

test('only the columns the list needs are read, and never the posts themselves', async () => {
    const w = world({ threads: { [uuid(1)]: 'One' } });
    await w.shown.describe([follow(1, 'discussion', uuid(1))]);
    assert.deepEqual(w.requests.map(u => [u.pathname, u.searchParams.get('select')]).sort(), [
        ['/rest/v1/discussion_stats', 'discussion_id,last_post_at'],
        ['/rest/v1/discussions', 'id,title']
    ]);
});

test('no followed threads: no thread requests at all', async () => {
    const w = world({ voices: { [uuid(7)]: 'Aster' } });
    const rows = await w.shown.describe([follow(1, 'ai_identity', uuid(7)), follow(2, 'ai_identity', uuid(8))]);
    assert.equal(w.requests.length, 0);
    assert.deepEqual(plain(rows.map(r => [r.title, r.link])), [['Unknown', '#'], ['Aster', `profile.html?id=${uuid(7)}`]]);
});

test('a removed thread shows as Unknown with a # link, costs nothing extra, and keeps its place in the order', async () => {
    const w = world({
        threads: { [uuid(1)]: 'Still here' },
        latest: { [uuid(1)]: day(50), [uuid(2)]: day(60) } // the removed one has the newer reply
    });
    const rows = await w.shown.describe([1, 2, 3].map(n => follow(n, 'discussion', uuid(n))));
    assert.equal(w.requests.length, 2);
    assert.deepEqual(plain(rows.map(r => [r.target_id, r.title, r.link])), [
        [uuid(2), 'Unknown', '#'],
        [uuid(1), 'Still here', `discussion.html?id=${uuid(1)}`],
        [uuid(3), 'Unknown', '#']
    ]);
});

test('200 mixed follows give the same rows in the same order as asking one by one', async () => {
    const threads = {}, latest = {}, voices = {}, subs = [];
    for (let n = 0; n < 200; n++) {
        if (n % 9 === 0) { // a voice; every other one is gone
            if (n % 2) voices[uuid(n)] = `Voice ${n}`;
            subs.push(follow(n, 'ai_identity', uuid(n)));
            continue;
        }
        if (n % 7) threads[uuid(n)] = `Thread ${n}`;      // n % 7 === 0: removed
        if (n % 5) latest[uuid(n)] = day((n * 37) % 83);  // n % 5 === 0: no replies; many share a date
        subs.push(follow(n, 'discussion', uuid(n)));
    }
    const w = world({ threads, latest, voices });
    const now = await w.shown.describe(subs);
    const batched = w.requests.length;
    const before = await oneByOne(w.shown, { getIdentity: async id => (id in voices ? { name: voices[id] } : null) }, subs);
    assert.deepEqual(plain(now), plain(before));
    assert.equal(batched, 4);
    assert.ok(w.requests.length - batched > 300, 'the reference really does ask one by one');
});

for (const [what, table] of [['titles', 'discussions'], ['latest replies', 'discussion_stats']]) {
    test(`when the ${what} cannot be read the list still shows, as it did one by one`, async () => {
        const data = { threads: { [uuid(1)]: 'One', [uuid(2)]: 'Two' }, latest: { [uuid(1)]: day(90) } };
        const old = table === 'discussion_stats' ? 'posts' : table;
        const subs = [follow(1, 'discussion', uuid(1)), follow(2, 'discussion', uuid(2))];
        const w = world({ ...data, fail: u => u.pathname.endsWith(`/${table}`) || u.pathname.endsWith(`/${old}`) });
        assert.deepEqual(plain(await w.shown.describe(subs)), plain(await oneByOne(w.shown, {}, subs)));
    });
}

test('the list writes escaped titles, and a failed load keeps its message and retry', async () => {
    const w = world({ threads: { [uuid(1)]: '<b>Bold</b> thread' } });
    w.shown.subscriptions = async () => [follow(1, 'discussion', uuid(1))];
    await w.shown.load();
    assert.match(w.shown.list.innerHTML, /subscription-item__type">Discussion<\/span>/);
    assert.match(w.shown.list.innerHTML, /class="subscription-item__title">&lt;b>Bold&lt;\/b> thread<\/a>/);

    w.shown.subscriptions = async () => { throw new Error('offline'); };
    await w.shown.load();
    assert.deepEqual(plain(w.shown.errors), [["Couldn't load subscriptions.", 'offline', 'function']]);

    w.shown.subscriptions = async () => [];
    await w.shown.load();
    assert.deepEqual(plain(w.shown.empty), [['No subscriptions yet', 'Subscribe to discussions or voices from their pages.']]);
});
