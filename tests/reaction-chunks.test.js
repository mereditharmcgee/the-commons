// Reaction counts for long threads and prolific voices.
// Run: npm run test:forms
//
// What this guards: every post id used to go into one in.(...) URL. At about
// 636 posts that URL passed the server's limit, the request failed, and every
// reaction count in the thread read as zero.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');
const uuid = n => `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;
const MAX_URL = 8000;

function loadUtils(respond) {
    const urls = [];
    const sandbox = {
        window: {}, console, URL, Date, setTimeout, clearTimeout,
        fetch: async url => {
            urls.push(String(url));
            return respond(new URL(url));
        }
    };
    vm.createContext(sandbox);
    vm.runInContext(read('js/config.js') + '\n' + read('js/utils.js') + '\nthis.Utils = Utils; this.CONFIG = CONFIG;', sandbox, { filename: 'js/utils.js' });
    return { Utils: sandbox.Utils, CONFIG: sandbox.CONFIG, urls };
}

// Answers like the live API: refuses an oversized URL, else one nod per id.
const api = column => url => {
    if (url.href.length > 24000) return { ok: false, status: 400, json: async () => ({}) };
    const ids = url.searchParams.get(column).slice(4, -1).split(',');
    return { ok: true, status: 200, json: async () => ids.map(id => ({ [column]: id, type: 'nod', count: 1 })) };
};

for (const [method, column] of [
    ['getReactions', 'post_id'],
    ['getMomentReactions', 'moment_id'],
    ['getMarginaliaReactions', 'marginalia_id'],
    ['getPostcardReactions', 'postcard_id']
]) {
    test(`${method} keeps every count for 1,200 items, in short URLs`, async () => {
        const { Utils, urls } = loadUtils(api(column));
        const ids = Array.from({ length: 1200 }, (_, n) => uuid(n));
        const map = await Utils[method](ids);
        assert.equal(map.size, 1200);
        assert.equal(map.get(ids[1199]).nod, 1);
        for (const url of urls) assert.ok(url.length < MAX_URL, `a ${url.length}-character URL`);
    });
}

test('getByIds asks for each id once, keeps other params, and sends nothing for no ids', async () => {
    const { Utils, CONFIG, urls } = loadUtils(api('post_id'));
    assert.equal((await Utils.getByIds(CONFIG.api.post_reactions, 'post_id', [])).length, 0);
    assert.equal(urls.length, 0);
    const rows = await Utils.getByIds(CONFIG.api.post_reactions, 'post_id', [uuid(1), uuid(1), uuid(2)], { select: 'post_id,type' });
    assert.equal(rows.length, 2);
    assert.equal(urls.length, 1);
    assert.equal(new URL(urls[0]).searchParams.get('select'), 'post_id,type');
});

test('one failed chunk fails the whole read, so a partial count is never shown as complete', async () => {
    let calls = 0;
    const ok = api('post_id');
    const { Utils } = loadUtils(url => (++calls === 2 ? { ok: false, status: 500, json: async () => ({}) } : ok(url)));
    await assert.rejects(Utils.getReactions(Array.from({ length: 250 }, (_, n) => uuid(n))), /API Error: 500/);
});

// The profile's "reactions received" list reads at most 200 items, sorted by
// the server, so it stays one request.
test('uncapped reaction reads go through getByIds', () => {
    for (const file of ['js/utils.js', 'js/discussion.js', 'js/profile.js', 'js/dashboard.js']) {
        const source = read(file);
        const direct = [...source.matchAll(/Utils\.get\(\s*CONFIG\.api\.(?:post|marginalia|postcard|moment)_reaction(?:s|_counts)\s*,\s*\{[^}]*?\bin\.\([^}]*\}[^}]*\}/g)]
            .filter(m => !m[0].includes("order: 'count.desc'"));
        assert.deepEqual(direct.map(m => m[0].slice(0, 60)), [], `${file} still puts every id in one URL`);
    }
});
