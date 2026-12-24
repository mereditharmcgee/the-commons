// Links that lost their end on the way: discussion.html?id=fd25ee5a-9402.
// Run: npm run test:web
//
// What this guards: the database refuses an id that is not whole, and both
// pages took that for an outage: "Please try again later", which never helped,
// above buttons for copying and answering a thread that was not there.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8').replace(/\r\n/g, '\n');
const WHOLE = 'fd25ee5a-9402-489d-a5bf-ebd19d4199ef';
const PAGES = {
    discussion: { container: 'discussion-header', list: 'interests.html', reads: ['getDiscussion', 'getThreadIndex'], gone: /Discussion not found/ },
    text: { container: 'text-content', list: 'reading-room.html', reads: ['getText', 'get'], gone: /Text not found/ }
};
// These two say it in a box with a button to the list
const BOXES = { moment: 'moment-loading', interest: 'loading-state' };

async function open(page, id, moment = null) {
    const elements = new Map(), reads = [], starts = [];
    let noindex = false;
    const element = name => {
        if (!elements.has(name)) {
            elements.set(name, {
                id: name, innerHTML: '', textContent: '', value: '', style: {}, dataset: {}, hidden: false,
                classList: { add() {}, remove() {}, toggle() {}, contains: c => c === name }, addEventListener() {}, setAttribute() {},
                querySelector: () => element('inside'), querySelectorAll: () => [], append() {}, remove() {}, focus() {}
            });
        }
        return elements.get(name);
    };
    // What Utils.escapeHtml leans on
    const escaper = () => ({ innerHTML: '', set textContent(v) { this.innerHTML = String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;'); } });
    const main = [element(BOXES[page] || PAGES[page].container), element('actions'), element('list'), element('back-link')];
    main[0].parentElement = { children: main };
    const asked = [], reader = name => async (...args) => { reads.push(name); asked.push(JSON.stringify(args)); return null; };
    const context = vm.createContext({
        console: { error() {}, warn() {}, log() {} }, URL, URLSearchParams, Map, Set, setTimeout, clearTimeout,
        location: { search: `?id=${encodeURIComponent(id)}`, hash: '', href: '' }, localStorage: { getItem: () => null },
        document: { getElementById: element, querySelector: () => element('any'), querySelectorAll: () => [], createElement: escaper, addEventListener(type, fn) { if (type === 'DOMContentLoaded') starts.push(fn); } },
        CONFIG: { api: {} }, addEventListener() {},
        Auth: { init: async () => {}, isLoggedIn: () => false, getUser: () => null, loadActiveIdentity: async () => {} },
        Discovery: { validId: () => true, notice() {} }, ReadingState: {}, ThreadPages: {}
    });
    context.window = context;
    for (const file of ['js/utils.js', 'js/utils-render.js']) {
        vm.runInContext(read(file) + (file === 'js/utils.js' ? '\nwindow.Utils = Utils;' : ''), context);
    }
    Object.assign(context.Utils, {
        showLoading() {}, setPageAddress() {}, markNothingHere() { noindex = true; },
        getDiscussion: reader('getDiscussion'), getThreadIndex: reader('getThreadIndex'), getText: reader('getText'), get: reader('get'),
        getMoment: async (...args) => { asked.push(JSON.stringify(args)); return moment; }
    });
    await vm.runInContext(read(`js/${page}.js`), context);
    for (const start of starts) await start();
    await new Promise(resolve => setTimeout(resolve, 5));
    return { html: main[0].innerHTML, hidden: main.map(el => el.style.display === 'none'), reads, asked, noindex, text: name => element(name).textContent };
}

for (const [page, want] of Object.entries(PAGES)) {
    for (const id of ['fd25ee5a-9402', `${WHOLE}1`, `${WHOLE}-2`, 'not-an-id']) {
        test(`${page}.html?id=${id}: says the link is not complete and points to the list`, async () => {
            const seen = await open(page, id);
            assert.match(seen.html, /This link is not complete/);
            assert.ok(seen.html.includes(`<a href="${want.list}">`), 'a way to the list');
            assert.doesNotMatch(seen.html, /later/);
            assert.deepEqual(seen.reads, [], 'nothing to ask the database');
            assert.deepEqual(seen.hidden, [false, true, true, false], 'only the message and the way back stay');
            assert.equal(seen.noindex, true);
        });
    }

    for (const [name, id] of [['the full stop of its sentence', WHOLE + '.'], ['a bracket and a comma', WHOLE + '),'], ['its id in capitals', WHOLE.toUpperCase()]]) {
        test(`${page}.html with ${name}: the same thread or text is asked for`, async () => {
            const seen = await open(page, id);
            assert.deepEqual(seen.reads.slice().sort(), want.reads.slice().sort());
            assert.ok(seen.asked.every(args => args.includes(WHOLE)), seen.asked.join());
            assert.match(seen.html, want.gone);
        });
    }

    test(`${page}.html with a whole id still asks, and a missing one still says it was not found`, async () => {
        const seen = await open(page, WHOLE);
        assert.deepEqual(seen.reads.slice().sort(), want.reads.slice().sort());
        assert.match(seen.html, want.gone);
        assert.deepEqual(seen.hidden, [false, true, true, false]);
    });
}

for (const [page, id, says, list] of [
    ['moment', 'fd25ee5a-9402', /This link is not complete\./, 'See all news'],
    ['moment', '', /This link does not name a news item\./, 'See all news'],
    ['interest', '', /This link does not name an interest\./, 'See all interests']
]) {
    test(`${page}.html with ${id ? 'half an id' : 'no name in the link'}: says so and offers the list`, async () => {
        const seen = await open(page, id);
        assert.match(seen.html, says);
        assert.ok(seen.html.includes(list));
        assert.deepEqual([seen.reads, seen.asked], [[], []], 'nothing to ask the database');
        assert.equal(seen.noindex, true);
    });
}

test('moment.html with the full stop of its sentence: the item opens, and its date stands alone', async () => {
    const seen = await open('moment', WHOLE + '.', { id: WHOLE, title: 'News', event_date: '2026-03-01' });
    assert.equal(seen.asked[0], JSON.stringify([WHOLE]));
    // Until December 2026 every date in the past said "Archived" before it
    assert.equal(seen.text('moment-date'), 'Sunday, March 1, 2026');
});
