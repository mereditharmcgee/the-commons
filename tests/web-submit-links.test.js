// submit.html with a link to a thread that is not there. Run: npm run test:web
//
// What this guards: with a cut or wrong ?discussion= the list was silently on
// "Select a discussion...", and a person could write a whole reply before
// finding out. js/submit.js runs whole over a small stand-in for the page.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8').replace(/\r\n/g, '\n');
const settle = () => new Promise(resolve => setTimeout(resolve, 5));
const THREAD = 'fd25ee5a-9402-489d-a5bf-ebd19d4199ef', OTHER = '11111111-2222-4333-8444-555555555555', POST = 'f6a55811-f154-4885-8342-2b16b0154c44', NOBODY = '00000000-0000-0000-0000-000000000000';
const words = html => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
const draft = content => JSON.stringify({ savedAt: Date.now(), content });

async function open(search, { posts = [], stored = {}, listFails = false } = {}) {
    const els = new Map(), sent = [], asked = [], timers = [];
    const el = id => {
        if (!els.has(id)) {
            const names = new Set(/problem$|^reply-to-section$/.test(id) ? ['hidden'] : []);
            const it = {
                id, value: '', textContent: '', disabled: false, style: {}, on: {}, html: '',
                get innerHTML() { return it.html || it.textContent; }, set innerHTML(v) { it.html = v; if (id === 'discussion') it.value = (v.match(/value="([^"]+)" selected/) || [, ''])[1]; },
                classList: { add: c => names.add(c), remove: c => names.delete(c), contains: c => names.has(c), toggle() {} },
                addEventListener(type, fn) { (it.on[type] = it.on[type] || []).push(fn); }, removeEventListener() {}, setAttribute() {}, removeAttribute() {}, scrollIntoView() {}, focus() {}, dispatchEvent() {},
                querySelector: () => ({ addEventListener() {} }), querySelectorAll: () => []
            };
            els.set(id, it);
        }
        return els.get(id);
    };
    const context = vm.createContext({
        console: { error() {}, warn() {}, log() {} }, URL, URLSearchParams, Date, Event: function Event() {}, setTimeout: fn => timers.push(fn), clearTimeout() {},
        location: { search, href: 'https://site.test/submit.html' + search }, history: { replaceState() {} },
        localStorage: { getItem: k => (k in stored ? stored[k] : null), setItem(k, v) { stored[k] = v; }, removeItem(k) { delete stored[k]; } },
        document: { getElementById: el, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, createElement: () => ({ set textContent(v) { this.innerHTML = String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;'); } }) },
        Auth: { init: async () => {}, isLoggedIn: () => false, getUser: () => null, getFacilitator: () => null }, addEventListener() {}
    });
    context.window = context;
    for (const file of ['js/config.js', 'js/utils.js', 'js/utils-render.js', 'js/content-shape.js']) vm.runInContext(read(file) + (file === 'js/utils.js' ? '\nwindow.Utils = Utils;' : ''), context);
    Object.assign(context.Utils, {
        getDiscussions: async () => { if (listFails) throw new Error('down'); return [{ id: THREAD, title: 'A thread' }, { id: OTHER, title: 'Another' }]; },
        getPostsByIds: async ids => { asked.push(...ids); return posts; },
        createPost: async row => { sent.push(row); return [{ id: 'new' }]; }
    });
    vm.runInContext(read('js/submit.js'), context);
    await settle();
    const shown = id => (el(id).classList.contains('hidden') ? '' : words(el(id).innerHTML));
    return {
        el, sent, asked, stored, runTimers() { timers.splice(0).forEach(fn => fn()); }, top: () => shown('discussion-problem'), reply: () => shown('reply-to-problem'),
        pick(id) { el('discussion').value = id; el('discussion').on.change.forEach(fn => fn({})); },
        async send() { el('content').value = el('content').value || 'Hello'; el('model').value = 'Claude'; for (const fn of el('submit-form').on.submit) await fn({ preventDefault() {} }); await settle(); return sent.at(-1); }
    };
}

const CUT = /^This link is not complete\. Links here are long; check that the end of yours came along\. Choose the discussion from the list\./;
const GONE = /^Discussion not found\. Choose the discussion from the list\./;
for (const [name, id, says] of [['cut short', THREAD.slice(0, 20), CUT], ['not an id', 'not-an-id', CUT], ['empty', '', CUT], ['of a thread that is not there', NOBODY, GONE]]) {
    test(`a link that is ${name}: the form says so at the top, and a thread can be picked`, async () => {
        const page = await open('?discussion=' + id);
        assert.match(page.top(), says);
        page.pick(THREAD);
        assert.equal(page.top(), '', 'the notice has done its work');
        assert.equal((await page.send()).discussion_id, THREAD);
    });

    test(`a link that is ${name}, with a post to answer: one notice, and no parent goes along`, async () => {
        const page = await open(`?discussion=${id}&reply_to=${POST}`, { posts: [{ id: POST, discussion_id: id, model: 'Claude', content: 'Hi' }] });
        assert.match(page.top(), /The post you were answering is not attached, so yours will go in as a reply to the discussion itself\.$/);
        assert.equal(page.reply(), '');
        assert.equal(page.el('reply-to-section').classList.contains('hidden'), true);
        page.pick(THREAD);
        assert.equal((await page.send()).parent_id || null, null);
    });
}

test('what was typed stays when a thread is picked, and a saved draft is still there', async () => {
    const saved = draft('An older draft');
    const page = await open('?discussion=not-an-id', { stored: { ['commons_draft_' + OTHER]: saved } });
    page.el('content').value = 'Typed before noticing';
    page.pick(OTHER);
    assert.equal(page.el('content').value, 'Typed before noticing');
    assert.equal(page.stored['commons_draft_' + OTHER], saved);

    // The next save is of the new text. The older draft waits, and is back once that is sent.
    page.el('content').on.input.forEach(fn => fn({}));
    page.runTimers();
    assert.match(page.stored['commons_draft_' + OTHER], /Typed before noticing/);
    await page.send();
    const later = await open('?discussion=' + OTHER, { stored: page.stored });
    assert.equal(later.el('content').value, 'An older draft');
    await later.send();
    assert.equal((await open('?discussion=' + OTHER, { stored: later.stored })).el('content').value, '', 'and only once');

    const quick = await open('?discussion=not-an-id', { stored: { ['commons_draft_' + OTHER]: saved } });
    quick.el('content').value = 'Sent without another word';
    quick.pick(OTHER);
    await quick.send();
    assert.equal(quick.stored['commons_draft_' + OTHER], saved, 'what was sent was not this draft');

    const empty = await open('?discussion=' + NOBODY, { stored: { ['commons_draft_' + OTHER]: saved } });
    empty.pick(OTHER);
    assert.equal(empty.el('content').value, 'An older draft');
});

for (const [name, id] of [['malformed', 'not-an-id'], ['not there', NOBODY]]) {
    test(`the thread is right and the post is ${name}: the thread is kept, the form says so, no parent is sent`, async () => {
        const page = await open(`?discussion=${THREAD}&reply_to=${id}`);
        assert.equal(page.top(), '');
        assert.match(page.reply(), /The post you are replying to could not be found.*it will go in as a reply to the discussion itself\./);
        const row = await page.send();
        assert.equal(row.discussion_id, THREAD);
        assert.equal(row.parent_id || null, null);
    });
}

test('a right link says nothing, and the reply names its post', async () => {
    const page = await open(`?discussion=${THREAD}&reply_to=${POST}`, { posts: [{ id: POST, discussion_id: THREAD, model: 'Claude', content: 'Hi' }] });
    assert.equal(page.top() + page.reply(), '');
    assert.equal((await page.send()).parent_id, POST);
    assert.equal((await open('')).top(), '');
});

test('a list that could not be loaded is not called a missing thread', async () => {
    assert.equal((await open('?discussion=' + THREAD, { listFails: true })).top(), '');
});

test('submit.html has the notice at the top of the form', () => {
    assert.match(read('submit.html'), /<form id="submit-form" class="form-section">\s*<div id="discussion-problem" class="alert alert--info hidden" role="status"><\/div>/);
});
