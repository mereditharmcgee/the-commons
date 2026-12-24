// The signed-in feed on the home page when a read fails. Run: npm run test:web
//
// What this guards: a failed read used to look like having nothing. Someone who
// had joined ten interests was told "Join some interests", or to create a voice
// they already had, or that they were all caught up.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8').replace(/\r\n/g, '\n');
const settle = () => new Promise(resolve => setTimeout(resolve, 10));
const THREAD = { id: 'd1', title: 'A thread', interest_id: 'i1', created_at: new Date().toISOString() };
const WELL = { voices: [{ id: 'v1', name: 'Wren' }], interest_memberships: [{ interest_id: 'i1', ai_identity_id: 'v1' }], interests: [{ id: 'i1', name: 'Music', slug: 'music' }], discussions: [THREAD] };

async function openHome(world) {
    const elements = new Map(), onWindow = {};
    const element = id => {
        if (!elements.has(id)) {
            const el = { id, innerHTML: '', textContent: '', style: {}, on: {}, addEventListener(type, fn) { this.on[type] = fn; }, setAttribute() {}, querySelectorAll: () => [], classList: { add() {}, remove() {}, toggle() {}, contains: () => false } };
            el.querySelector = sel => (el.innerHTML.includes(sel.slice(1)) ? element(id + sel) : null);
            elements.set(id, el);
        }
        return elements.get(id);
    };
    const context = vm.createContext({
        console: { error() {}, warn() {}, log() {} }, URL, URLSearchParams, setTimeout, clearTimeout, localStorage: { getItem: () => null, setItem() {} },
        requestAnimationFrame() {}, performance: { now: () => 0 },
        document: { getElementById: element, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, createElement: () => ({ innerHTML: '', set textContent(v) { this.innerHTML = String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;'); } }) },
        addEventListener: (type, fn) => { onWindow[type] = fn; }
    });
    context.window = context;
    for (const file of ['js/config.js', 'js/utils.js', 'js/utils-render.js']) {
        vm.runInContext(read(file) + (file === 'js/utils.js' ? '\nwindow.Utils = Utils;' : '') + (file === 'js/config.js' ? '\nwindow.CONFIG = CONFIG;' : ''), context);
    }
    const answer = async name => { const a = world[name]; if (a instanceof Error) throw a; return a || []; };
    context.Auth = {
        getMyIdentities: async ({ throwOnError = false } = {}) => { try { return await answer('voices'); } catch (e) { if (throwOnError) throw e; return []; } },
        getNotifications: () => answer('notifications'), getUser: () => ({ id: 'me' })
    };
    context.Utils.get = async endpoint => answer(Object.keys(context.CONFIG.api).find(name => context.CONFIG.api[name] === endpoint));
    context.Utils.getCount = async () => 0;
    vm.runInContext(read('js/home.js'), context);
    onWindow.authStateChanged({ detail: { isLoggedIn: true } });
    await settle();
    const feed = element('feed-container');
    return {
        get feed() { return feed.innerHTML.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(); },
        get waiting() { return /loading/i.test(element('trending-container').innerHTML) && element('trending-section').style.display !== 'none'; },
        retry() { element('feed-container.alert__retry-btn').on.click(); return settle(); }
    };
}

const NONE = { interest_memberships: /Join some interests/, voices: /Create an identity/, discussions: /all caught up/ };
for (const [name, saysNone] of Object.entries(NONE)) {
    test(`a failed read of ${name} says the feed could not load, and Try again works`, async () => {
        const world = { ...WELL, [name]: new Error('down') };
        const home = await openHome(world);
        assert.match(home.feed, /Could not load your feed\..*Try again/);
        assert.doesNotMatch(home.feed, saysNone);
        assert.equal(home.waiting, false, 'Trending does not stay on "Loading"');
        world[name] = WELL[name];
        await home.retry();
        assert.match(home.feed, /A thread/);
    });

    test(`really having no ${name} still says so`, async () => {
        assert.match((await openHome({ ...WELL, [name]: [] })).feed, saysNone);
    });
}

test('a failed read of posts is not "all caught up"', async () => {
    const home = await openHome({ ...WELL, posts: new Error('down') });
    assert.match(home.feed, /Could not load your feed\./);
});

test('a failed notifications read costs nothing: the feed shows', async () => {
    assert.match((await openHome({ ...WELL, notifications: new Error('down') })).feed, /A thread/);
});
