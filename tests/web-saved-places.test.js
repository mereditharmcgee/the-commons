// The "Continue reading" box at the top of the home page. Run: npm run test:web
//
// What this guards: someone who has never saved a place used to meet an empty
// box first (a privacy notice, "0 saved discussions", buttons with nothing to
// do), above the sentence that says what The Commons is.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8').replace(/\r\n/g, '\n');
const THREAD = 'fd25ee5a-9402-489d-a5bf-ebd19d4199ef', KEY = 'commons_reading_v1', WHEN = '2026-12-01T00:00:00.000Z';
const PLACE = JSON.stringify({ version: 1, entries: [{ discussion_id: THREAD, post_id: THREAD, post_created_at: WHEN, saved_at: WHEN, latest_reply_at: null }] });

function openHome(localStorage) {
    const all = [], onWindow = {};
    const element = tag => {
        const el = {
            tag, hidden: false, textContent: '', dataset: {}, children: [], on: {}, style: {},
            append(...kids) { this.children.push(...kids); }, replaceChildren(...kids) { this.children = kids; },
            setAttribute() {}, addEventListener(type, fn) { this.on[type] = fn; }, focus() {}, select() {}
        };
        all.push(el);
        return el;
    };
    const box = element('section');
    box.hidden = true; // as in index.html
    const context = vm.createContext({
        URL, URLSearchParams, TextEncoder, console, location: { search: '' }, navigator: {},
        document: { getElementById: id => (id === 'saved-reading' ? box : null), createElement: element, addEventListener() {} },
        CONFIG: { api: { discussions: 'discussions' } }, Utils: { get: async () => [] },
        addEventListener(type, fn) { onWindow[type] = fn; }
    });
    context.window = context;
    Object.defineProperty(context, 'localStorage', { get: () => (localStorage instanceof Error ? (() => { throw localStorage; })() : localStorage) });
    vm.runInContext(read('js/reading-state.js') + '\n' + read('js/reading-continuity.js'), context);
    return { box, onWindow, says: words => all.some(el => el.textContent.includes(words)), press: label => all.find(el => el.tag === 'button' && el.textContent === label).on.click() };
}
const memory = start => {
    const held = new Map(start ? [[KEY, start]] : []);
    return { getItem: k => held.get(k) ?? null, setItem: (k, v) => held.set(k, v), removeItem: k => held.delete(k) };
};

test('a first visit does not show the box', () => {
    assert.match(read('index.html'), /<section id="saved-reading"[^>]* hidden>/);
    assert.equal(openHome(memory()).box.hidden, true);
});

test('a browser that blocks storage has nothing saved, so no box either', () => {
    assert.equal(openHome(new Error('SecurityError')).box.hidden, true);
});

test('a saved place shows the box', () => {
    assert.equal(openHome(memory(PLACE)).box.hidden, false);
});

test('something stored that cannot be read shows the box, because that is where it can be cleared', () => {
    const home = openHome(memory('not json'));
    assert.equal(home.box.hidden, false);
    home.press('Clear saved places');
    assert.ok(home.says('Saved places cleared.'));
});

test('clearing the last place says so, and does not take the box away under the reader', () => {
    const home = openHome(memory(PLACE));
    home.press('Clear saved places');
    assert.equal(home.box.hidden, false);
    assert.ok(home.says('Saved places cleared.'));
});

test('a place saved in another tab brings the box up', () => {
    const storage = memory(), home = openHome(storage);
    storage.setItem(KEY, PLACE);
    home.onWindow.storage({ key: KEY });
    assert.equal(home.box.hidden, false);
});
