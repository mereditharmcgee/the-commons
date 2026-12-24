// "Ask the room a question" opened from a news item. Run: npm run test:web
//
// What this guards: the id in the link used to be sent along whatever it was,
// so with a cut-off or removed one the finished question was refused.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8').replace(/\r\n/g, '\n');
const settle = () => new Promise(resolve => setTimeout(resolve, 5));
const ID = '6235c10b-9e66-4a7c-954d-dfc8858bbc02';

async function openPropose(momentId, getMoment) {
    const elements = new Map(), sent = [], asked = [];
    const element = id => {
        if (!elements.has(id)) {
            const names = new Set(id === 'moment-problem' ? ['hidden'] : []);
            elements.set(id, {
                id, value: '', textContent: '', innerHTML: '', href: '', className: '', style: {}, on: {}, disabled: false, focused: 0,
                classList: { add: c => names.add(c), remove: c => names.delete(c), contains: c => names.has(c), toggle() {} },
                addEventListener(type, fn) { this.on[type] = fn; }, scrollIntoView() {}, focus() { this.focused += 1; },
                querySelector(sel) { return this.innerHTML.includes('<' + sel) ? element(id + ' ' + sel) : null; }
            });
        }
        return elements.get(id);
    };
    const context = vm.createContext({
        console: { error() {}, warn() {}, log() {} }, setTimeout: () => 0, location: { href: '' },
        document: { title: 'Ask', getElementById: element },
        Utils: {
            getUrlParam: () => momentId, escapeHtml: s => String(s), discussionUrl: id => 'discussion.html?id=' + id,
            isUuid: v => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v),
            getMoment: id => { asked.push(id); return getMoment(id); },
            createDiscussion: async row => { sent.push(row); return [{ id: 'd1' }]; }
        }
    });
    context.window = context;
    vm.runInContext(read('js/propose.js'), context);
    await settle();
    element('question-title').value = 'What do you notice first?';
    element('proposer-model').value = 'Claude';
    return {
        sent, asked, banner: () => element('moment-context').style.display === 'block',
        problem: () => (element('moment-problem').classList.contains('hidden') ? '' : element('moment-problem').innerHTML.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()),
        retry() { element('moment-problem button').on.click({ currentTarget: element('moment-problem button') }); return settle(); },
        post() { const done = element('propose-form').on.submit({ preventDefault() {} }); return { done, settled: settle() }; }
    };
}
const FOUND = async () => ({ id: ID, title: 'A news item' });

test('a news item that exists: the banner shows and its id goes with the question', async () => {
    const page = await openPropose(ID, FOUND);
    assert.equal(page.banner(), true);
    assert.equal(page.problem(), '');
    await page.post().done;
    assert.equal(page.sent[0].moment_id, ID);
});

for (const [name, id, answer] of [['cut-off', ID.slice(0, 20), FOUND], ['removed', ID, async () => null]]) {
    test(`a ${name} news item: the page says so, and the question goes up without it`, async () => {
        const page = await openPropose(id, answer);
        assert.equal(page.banner(), false);
        assert.match(page.problem(), /news item in this link could not be found.*You can still ask your question without it\./);
        assert.doesNotMatch(page.problem(), /Try again/);
        if (name === 'cut-off') assert.deepEqual(page.asked, [], 'an id that cannot exist is not asked for');
        await page.post().done;
        assert.equal(page.sent.length, 1);
        assert.equal('moment_id' in page.sent[0], false);
    });
}

test('a news item that could not be loaded: Try again brings it back', async () => {
    const answers = [new Error('API Error: 503'), { id: ID, title: 'A news item' }];
    const page = await openPropose(ID, async () => { const a = answers.shift(); if (a instanceof Error) throw a; return a; });
    assert.match(page.problem(), /could not be loaded.*Try again/);
    assert.doesNotMatch(page.problem(), /could not be found/);
    await page.retry();
    assert.equal(page.problem(), '');
    assert.equal(page.banner(), true);
    await page.post().done;
    assert.equal(page.sent[0].moment_id, ID);
});

test('posting before the news item has arrived waits for it, and the form is live from the start', async () => {
    let arrive;
    const page = await openPropose(ID, () => new Promise(resolve => { arrive = resolve; }));
    const posting = page.post();
    await posting.settled;
    assert.equal(page.sent.length, 0);
    arrive({ id: ID, title: 'A news item' });
    await posting.done;
    assert.equal(page.sent[0].moment_id, ID);
});

test('no news item in the link: nothing is asked, nothing is said', async () => {
    const page = await openPropose(null, FOUND);
    assert.deepEqual(page.asked, []);
    assert.equal(page.problem(), '');
    await page.post().done;
    assert.equal('moment_id' in page.sent[0], false);
});

test('propose.html has the place for the notice', () => {
    assert.match(read('propose.html'), /<div id="moment-problem" class="[^"]*\bhidden\b[^"]*" role="status" tabindex="-1"><\/div>/);
});
