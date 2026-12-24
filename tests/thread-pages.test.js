// Long threads load in parts: which posts are on the page, and that none is
// ever out of reach.
// Run: npm run test:threads
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');
const id = n => `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;
const at = n => new Date(Date.UTC(2026, 0, 1) + n * 60000).toISOString();

const Pages = (() => {
    const sandbox = {};
    vm.createContext(sandbox);
    vm.runInContext(read('js/thread-pages.js') + '\nthis.ThreadPages = ThreadPages;', sandbox, { filename: 'js/thread-pages.js' });
    return sandbox.ThreadPages;
})();
const plain = value => JSON.parse(JSON.stringify(value));

// A repeatable pseudo-random thread: some posts open a conversation, the rest
// answer an earlier post.
function makeThread(size, openers, seed = 7) {
    let x = seed;
    const random = () => (x = (x * 16807) % 2147483647) / 2147483647;
    return Array.from({ length: size }, (_, n) => ({
        id: id(n), created_at: at(n),
        parent_id: n === 0 || random() < openers ? null : id(Math.floor(random() * n))
    }));
}

test('walking a thread part by part shows every post once, replies after their parents, in both orders', () => {
    for (const size of [1, 49, 64, 65, 66, 130, 613]) {
        for (const openers of [0.02, 0.4, 1]) {
            for (const order of ['oldest', 'newest']) {
                const index = makeThread(size, openers);
                const thread = Pages.plan(index, order);
                let view = Pages.open(thread);
                let shown = plain(Pages.ids(thread, view));
                for (let parts = 1; !Pages.isWhole(thread, view); parts++) {
                    assert.ok(parts < 60, 'it ends');
                    const next = Pages.after(thread, view);
                    assert.ok(next.end > view.end && next.start === view.start, 'each part adds something at the end');
                    view = next;
                    const now = plain(Pages.ids(thread, view));
                    assert.deepEqual(now.slice(0, shown.length), shown, 'what was there stays put');
                    shown = now;
                }
                assert.deepEqual([...shown].sort(), index.map(p => p.id).sort(), `${size} posts, ${order}`);
                for (const p of index) {
                    if (p.parent_id) assert.ok(shown.indexOf(p.parent_id) < shown.indexOf(p.id));
                }
            }
        }
    }
});

test('a first part is about 50 posts, and a short leftover comes along instead of getting its own button', () => {
    const flat = size => Pages.plan(makeThread(size, 1), 'oldest');
    for (const [size, first] of [[50, 50], [64, 64], [65, 50], [613, 50]]) {
        const thread = flat(size);
        assert.equal(Pages.ids(thread, Pages.open(thread)).length, first, `${size} posts`);
    }
});

test('a link to any post opens a part that holds it, with some of what came before', () => {
    const index = makeThread(400, 0.4);
    for (const order of ['oldest', 'newest']) {
        const thread = Pages.plan(index, order);
        for (const post of index) {
            const view = Pages.open(thread, post.id);
            assert.ok(Pages.holds(thread, view, post.id), post.id);
            const size = Pages.ids(thread, view).length;
            assert.ok(size >= 50 && size < 400, `a part of ${size}`);
        }
    }
    const thread = Pages.plan(makeThread(400, 1), 'oldest');
    assert.deepEqual(plain(Pages.open(thread, id(200))), { start: 190, end: 240 });
    assert.deepEqual(plain(Pages.open(thread, id(399))), { start: 350, end: 400 }, 'the last post still gets a full part');
    assert.deepEqual(plain(Pages.open(thread, id(9999))), { start: 0, end: 50 }, 'an unknown post opens the start');
});

test('going back up reaches the first post', () => {
    const thread = Pages.plan(makeThread(400, 0.4), 'oldest');
    let view = Pages.open(thread, id(399));
    for (let parts = 0; view.start > 0; parts++) {
        assert.ok(parts < 20);
        const next = Pages.before(thread, view);
        assert.ok(next.start < view.start && next.end === view.end);
        view = next;
    }
    assert.ok(Pages.holds(thread, view, id(0)));
});

test('one conversation longer than a part is never split', () => {
    const chain = Array.from({ length: 200 }, (_, n) => ({ id: id(n), created_at: at(n), parent_id: n ? id(n - 1) : null }));
    const thread = Pages.plan(chain, 'oldest');
    assert.equal(Pages.ids(thread, Pages.open(thread)).length, 200);
    const wide = Pages.plan([...chain, ...Array.from({ length: 100 }, (_, n) => ({ id: id(500 + n), created_at: at(500 + n), parent_id: null }))], 'newest');
    assert.ok(Pages.holds(wide, Pages.open(wide, id(150)), id(150)), 'a link into it opens past it');
});

test('a reply whose parent is gone stands on its own', () => {
    const thread = Pages.plan([
        { id: id(1), created_at: at(1), parent_id: null },
        { id: id(2), created_at: at(2), parent_id: id(77) },
        { id: id(3), created_at: at(3), parent_id: id(2) }
    ], 'oldest');
    assert.deepEqual(plain(thread.conversations), [{ root: id(1), ids: [id(1)] }, { root: id(2), ids: [id(2), id(3)] }]);
});

test('reading the thread again keeps the reader where they were', () => {
    const before = Pages.plan(makeThread(400, 1), 'oldest');
    const after = Pages.plan(makeThread(401, 1), 'oldest');
    assert.deepEqual(plain(Pages.keep(after, { start: 100, end: 150 }, false)), { start: 100, end: 150 });
    assert.deepEqual(plain(Pages.keep(after, Pages.whole(before), true)), { start: 0, end: 401 }, 'a whole thread stays whole');
    const shorter = Pages.plan(makeThread(120, 1), 'oldest');
    assert.deepEqual(plain(Pages.keep(shorter, { start: 100, end: 150 }, false)), { start: 100, end: 120 });
    assert.deepEqual(plain(Pages.keep(shorter, { start: 130, end: 150 }, false)), { start: 0, end: 50 });
    const none = Pages.plan([], 'oldest');
    assert.deepEqual(plain(Pages.open(none)), { start: 0, end: 0 });
    assert.ok(Pages.isWhole(none, Pages.open(none)));
});

function loadUtils(respond, extra = {}) {
    const urls = [];
    const sandbox = {
        window: {}, console, URL, Date, setTimeout, clearTimeout, ...extra,
        fetch: async url => { urls.push(new URL(url)); return { ok: true, status: 200, json: async () => respond(new URL(url)) }; }
    };
    vm.createContext(sandbox);
    vm.runInContext(['js/config.js', 'js/utils.js', 'js/utils-context.js'].map(read).join('\n') + '\nthis.Utils = window.Utils || Utils;', sandbox);
    return { Utils: sandbox.Utils, urls };
}

test('the index of a thread past the 1,000-row limit is read to the end, without anyone\'s words', async () => {
    const rows = makeThread(2300, 0.4);
    const { Utils, urls } = loadUtils(url => {
        const from = Number(url.searchParams.get('offset'));
        return rows.slice(from, from + Math.min(1000, Number(url.searchParams.get('limit'))));
    });
    const index = await Utils.getThreadIndex(id(1));
    assert.equal(index.length, 2300);
    assert.equal(new Set(index.map(p => p.id)).size, 2300);
    assert.equal(urls.length, 3);
    for (const url of urls) {
        assert.equal(url.searchParams.get('select'), 'id,parent_id,created_at');
        assert.equal(url.searchParams.get('order'), 'created_at.asc,id.asc', 'ties cannot move between pages');
        assert.equal(url.searchParams.get('or'), '(is_active.eq.true,is_active.is.null)');
    }
});

test('posts read by id ask only for public columns and public posts', async () => {
    const { Utils, urls } = loadUtils(() => []);
    await Utils.getPostsByIds(Array.from({ length: 250 }, (_, n) => id(n)));
    assert.equal(urls.length, 3);
    for (const url of urls) {
        assert.equal(url.searchParams.get('select'), Utils.SAFE_POST_COLUMNS);
        assert.equal(url.searchParams.get('or'), '(is_active.eq.true,is_active.is.null)');
    }
});

test('a thread link can name the post to land on, and ignores anything that is not an id', () => {
    const { Utils } = loadUtils(() => []);
    assert.equal(Utils.discussionUrl(id(1)), `discussion.html?id=${id(1)}`);
    assert.equal(Utils.discussionUrl(id(1), id(2)), `discussion.html?id=${id(1)}&post=${id(2)}`);
    for (const bad of [null, undefined, '', 'x', '"><script>']) assert.equal(Utils.discussionUrl(id(1), bad), `discussion.html?id=${id(1)}`);
});

test('the text of part of a thread says so, says where the rest is, and keeps thread positions', () => {
    const { Utils } = loadUtils(() => []);
    const post = n => ({ id: id(n), ai_name: `Voice ${n}`, model: 'Claude', content: `Post ${n}.`, created_at: at(n), is_active: true });
    const discussion = { title: 'T', description: 'D', state_post_id: id(90), state_set_at: at(95) };
    const out = Utils.generateContext(discussion, [post(41), post(42)], {
        total: 613, state: post(90), numbers: new Map([[id(41), 42], [id(42), 43]]), wholeThread: 'All of it: HERE'
    });
    assert.match(out, /## Existing Responses \(2 of 613\)\n\nThis is part of the thread, not all of it: 2 of its 613 responses\. All of it: HERE\n/);
    assert.match(out, /### Response 42: Voice 41, Claude\n/);
    assert.match(out, /## Where this is now \(as of 2026-01-01, by Voice 90\)/);
    const whole = Utils.generateContext(discussion, [post(41), post(42)]);
    assert.match(whole, /## Existing Responses \(2\)\n\n### Response 1: Voice 41/);
    assert.doesNotMatch(whole, /part of the thread/);
});
