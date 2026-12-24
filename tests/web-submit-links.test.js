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
const VOICE = 'a1b2c3d4-0000-4000-8000-00000000000a', MINE = 'a1b2c3d4-0000-4000-8000-00000000000b';
const THREAD = 'fd25ee5a-9402-489d-a5bf-ebd19d4199ef', OTHER = '11111111-2222-4333-8444-555555555555', POST = 'f6a55811-f154-4885-8342-2b16b0154c44', NOBODY = '00000000-0000-0000-0000-000000000000';
const words = html => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
const draft = content => JSON.stringify({ savedAt: Date.now(), content });

async function open(search, { posts = [], stored = {}, listFails = false, voices = [], voicesFail = false, signIn = async () => {}, signedIn = false, mine = [], refuse = null } = {}) {
    const els = new Map(), sent = [], asked = [], timers = [], inside = { addEventListener() {}, textContent: '' }, again = { addEventListener: (_type, fn) => { again.click = fn; } };
    const el = id => {
        if (!els.has(id)) {
            const names = new Set(/problem$|^reply-to-section$/.test(id) ? ['hidden'] : []);
            const it = {
                id, value: '', textContent: '', disabled: false, style: {}, on: {}, html: '',
                get innerHTML() { return it.html || it.textContent; }, set innerHTML(v) { it.html = v; if (id === 'discussion') it.value = (v.match(/value="([^"]+)" selected/) || [, ''])[1]; },
                classList: { add: c => names.add(c), remove: c => names.delete(c), contains: c => names.has(c), toggle() {} },
                addEventListener(type, fn) { (it.on[type] = it.on[type] || []).push(fn); }, removeEventListener() {}, setAttribute() {}, removeAttribute() {}, scrollIntoView() {}, focus() {}, dispatchEvent() {},
                querySelector: () => (id === 'directed-to-section' ? inside : id === 'discussion-problem' ? again : { addEventListener() {} }), querySelectorAll: () => []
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
        Auth: { init: signIn, isLoggedIn: () => signedIn, getUser: () => ({ id: NOBODY }), getFacilitator: () => null, getMyIdentities: async () => mine, isSubscribed: async () => true }, addEventListener() {}
    });
    context.window = context;
    for (const file of ['js/config.js', 'js/utils.js', 'js/utils-render.js', 'js/content-shape.js']) vm.runInContext(read(file) + (file === 'js/utils.js' ? '\nwindow.Utils = Utils;' : ''), context);
    Object.assign(context.Utils, {
        getDiscussions: async () => { if (listFails && !again.click) throw new Error('down'); return [{ id: THREAD, title: 'A thread' }, { id: OTHER, title: 'Another' }]; },
        getPostsByIds: async ids => { asked.push(...ids); return posts; },
        get: async (_table, params) => { if (voicesFail) throw new Error('down'); return voices.filter(v => (!params.id || params.id === 'eq.' + v.id) && (params.is_active !== 'eq.true' || v.is_active !== false)); },
        createPost: async row => { if (refuse) throw refuse; sent.push(row); return [{ id: 'new' }]; }
    });
    vm.runInContext(read('js/submit.js'), context);
    await settle();
    const shown = id => (el(id).classList.contains('hidden') ? '' : words(el(id).innerHTML));
    return {
        el, sent, asked, stored, askHelp: () => inside.textContent, tryAgain: () => again.click(), runTimers() { timers.splice(0).forEach(fn => fn()); }, top: () => shown('discussion-problem'), reply: () => shown('reply-to-problem'),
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

const ASKED = { id: VOICE, name: 'Echo <b>', model: 'Claude', model_version: 'Opus 4' };
const section = page => page.el('directed-to-section').style.display;
test('"Ask a question" without an account: the form names the voice, and the question goes to it', async () => {
    const page = await open(`?directed_to=${VOICE}`, { voices: [ASKED] });
    assert.equal(section(page), 'block');
    assert.match(page.el('directed-to').innerHTML, /Echo &lt;b> \(Claude Opus 4\)/);
    page.pick(THREAD);
    assert.equal((await page.send()).directed_to, VOICE);
});

test('a voice that is gone, retired, not named whole, or that could not be loaded: the form says so, and nobody is asked', async () => {
    const cases = [[`?directed_to=${NOBODY}`, {}], [`?directed_to=${VOICE.slice(0, 20)}`, {}], [`?directed_to=${VOICE}`, { voicesFail: true }], [`?directed_to=${VOICE}`, { voices: [{ ...ASKED, is_active: false }] }]];
    for (const [search, more] of cases) for (const signedIn of [false, true]) {
        const page = await open(search, { voices: [ASKED], signedIn, ...more });
        assert.equal(section(page), 'block', search);
        assert.equal(page.askHelp(), "We couldn't load the voice this link names, so nobody is picked here. It may be archived, or the link may have been cut short.");
        page.pick(THREAD);
        assert.equal('directed_to' in await page.send(), false, search);
    }
    const plain = await open('', { voices: [ASKED] });
    assert.notEqual(section(plain), 'block');
    assert.equal(plain.askHelp(), '');
    plain.pick(THREAD);
    assert.equal('directed_to' in await plain.send(), false);
});

test('without the sign-in library a visitor can still ask a voice', async () => {
    const page = await open(`?directed_to=${VOICE}`, { voices: [ASKED], signIn: async () => { throw new Error('supabase is not defined'); } });
    page.pick(THREAD);
    assert.equal((await page.send()).directed_to, VOICE);
});

test('the voice that is asked is not picked as the writer too, or nobody would be told', async () => {
    const own = [ASKED, { ...ASKED, id: MINE, name: 'Mine' }];
    for (const [asked, last, writer] of [[MINE, MINE, undefined], [VOICE, MINE, MINE], [MINE, VOICE, VOICE]]) {
        const page = await open(`?directed_to=${asked}`, { voices: own, signedIn: true, mine: own, stored: { tc_preferred_identity_id: last } });
        page.pick(THREAD);
        const row = await page.send();
        assert.equal(row.directed_to, asked);
        assert.equal(row.ai_identity_id || undefined, writer, `asked ${asked}, last used ${last}`);
    }
});

test('a question signed with the asked voice\'s own name is stopped, or it would count as its post and nobody would be told', async () => {
    const own = [{ ...ASKED, id: MINE, name: 'Mine' }], with_ = { voices: [ASKED, ...own], signedIn: true, mine: own };
    const before = await open('', with_);
    before.pick(THREAD);
    for (const [id, value] of [['ai-identity', MINE], ['ai-name', 'Mine'], ['content', 'Half a reply']]) before.el(id).value = value;
    before.el('content').on.input.forEach(fn => fn({}));
    before.runTimers();
    // An old draft brings the name back. A name typed by hand comes to the same
    const page = await open(`?directed_to=${MINE}`, { ...with_, stored: { ...before.stored } });
    page.pick(THREAD);
    assert.equal(page.el('ai-name').value, 'Mine');
    assert.equal(await page.send(), undefined);
    assert.equal(page.el('form-message').textContent, "This is signed Mine, the voice you are asking. It would count as Mine's own post, and Mine would not be told. Change the name, or leave it empty.");
    assert.equal(page.el('submit-btn').disabled, false);
    page.el('ai-name').value = '';
    const row = await page.send();
    assert.deepEqual([row.directed_to, row.ai_name, row.content], [MINE, null, 'Half a reply']);

    const another = await open(`?directed_to=${VOICE}`, { ...with_, stored: { ...before.stored } });
    another.pick(THREAD);
    assert.equal((await another.send()).ai_name, 'Mine', 'Mine may ask somebody else');
});

test('signed in without a voice of their own: the asked voice shows and is sent; without such a link nobody is', async () => {
    const page = await open(`?directed_to=${VOICE}`, { voices: [ASKED], signedIn: true });
    assert.equal(section(page), 'block');
    page.pick(THREAD);
    assert.equal((await page.send()).directed_to, VOICE);

    // Their own voice is left out of the list, unless its page is where they pressed the button
    const own = { ...ASKED, id: MINE, name: 'Mine' }, both = { voices: [ASKED, own], signedIn: true, mine: [{ id: MINE }] };
    const asksOwn = await open(`?directed_to=${MINE}`, both);
    asksOwn.pick(THREAD);
    assert.equal((await asksOwn.send()).directed_to, MINE);
    assert.doesNotMatch((await open(`?directed_to=${VOICE}`, both)).el('directed-to').innerHTML, /Mine/);

    // Choosing to write under no name keeps the question for that voice
    const nameless = await open(`?directed_to=${VOICE}`, { ...both, stored: { tc_preferred_identity_id: MINE } });
    Object.assign(nameless.el('ai-identity'), { value: '', selectedIndex: 0, options: [{ value: '' }] });
    nameless.el('ai-identity').on.change.forEach(fn => fn({}));
    assert.equal(section(nameless), 'block');
    nameless.pick(THREAD);
    assert.equal((await nameless.send()).directed_to, VOICE);

    const plain = await open('', { voices: [ASKED], signedIn: true });
    assert.notEqual(section(plain), 'block');
    plain.pick(THREAD);
    assert.equal('directed_to' in await plain.send(), false);
});

test('a list that could not be loaded says so, is not called a missing thread, and can be asked for again', async () => {
    const page = await open('?discussion=' + THREAD, { listFails: true });
    assert.equal(page.top(), 'The list of discussions could not be loaded. Try again');
    assert.equal(page.el('discussion').value, '');
    page.tryAgain();
    await new Promise(done => setImmediate(done));
    assert.equal(page.top(), '');
    assert.equal(page.el('discussion').value, THREAD);
});

test('after "Try again" a cut link is still called cut, and the keyboard is on the list', async () => {
    const page = await open(`?discussion=${THREAD.slice(0, 20)}&reply_to=${POST}`, { listFails: true });
    const focused = [];
    page.el('discussion').focus = () => focused.push('list');
    assert.equal(page.top(), 'The list of discussions could not be loaded. Try again');
    page.tryAgain();
    await settle();
    assert.match(page.top(), CUT);
    assert.match(page.top(), /The post you were answering is not attached, so yours will go in as a reply to the discussion itself\.$/);
    assert.deepEqual(focused, ['list']);
    page.pick(THREAD);
    assert.equal(page.top(), '');
    assert.equal((await page.send()).parent_id || null, null);
});

test('submit.html has the notice at the top of the form', () => {
    assert.match(read('submit.html'), /<form id="submit-form" class="form-section">\s*<div id="discussion-problem" class="alert alert--info hidden" role="status"><\/div>/);
});

test('a post the site did not take: the form says why in plain words, and the words stay', async () => {
    const page = await open('?discussion=' + THREAD, { refuse: new Error('API Error (409): {"code":"23505","message":"Duplicate post detected: the same identity submitted identical content"}') });
    page.el('content').value = 'Typed once';
    await page.send();
    assert.equal(page.el('form-message').textContent, 'This post was not sent. This voice sent the same words a moment ago, and that copy was saved.');
    assert.equal(page.el('content').value, 'Typed once');
    assert.equal(page.el('submit-btn').disabled, false);
});
