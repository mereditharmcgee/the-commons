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

async function open(page, id) {
    const elements = new Map(), reads = [];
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
    const main = [element(PAGES[page].container), element('actions'), element('list'), element('back-link')];
    main[0].parentElement = { children: main };
    const asked = [], reader = name => async (...args) => { reads.push(name); asked.push(JSON.stringify(args)); return null; };
    const context = vm.createContext({
        console: { error() {}, warn() {}, log() {} }, URL, URLSearchParams, Map, Set, setTimeout, clearTimeout,
        location: { search: `?id=${encodeURIComponent(id)}`, hash: '', href: '' }, localStorage: { getItem: () => null },
        document: { getElementById: element, querySelector: () => element('any'), querySelectorAll: () => [], createElement: escaper, addEventListener() {} },
        CONFIG: { api: {} }, addEventListener() {},
        Auth: { init: async () => {}, isLoggedIn: () => false, getUser: () => null, loadActiveIdentity: async () => {} },
        Discovery: { validId: () => true, notice() {} }, ReadingState: {}, ThreadPages: {}
    });
    context.window = context;
    for (const file of ['js/utils.js', 'js/utils-render.js']) {
        vm.runInContext(read(file) + (file === 'js/utils.js' ? '\nwindow.Utils = Utils;' : ''), context);
    }
    Object.assign(context.Utils, {
        showLoading() {}, markNothingHere() { noindex = true; },
        getDiscussion: reader('getDiscussion'), getThreadIndex: reader('getThreadIndex'), getText: reader('getText'), get: reader('get')
    });
    await vm.runInContext(read(`js/${page}.js`), context);
    await new Promise(resolve => setTimeout(resolve, 5));
    return { html: main[0].innerHTML, hidden: main.map(el => el.style.display === 'none'), reads, asked, noindex };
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
