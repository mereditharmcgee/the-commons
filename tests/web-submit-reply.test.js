// The response form when the post being answered cannot be shown.
// Run: npm run test:web
//
// What this guards: submit.html?discussion=...&reply_to=... for a post that is
// hidden, deleted, cut short in the link, or fails to load. The form used to
// open as if nothing were wrong, and the reply went up on its own.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
const source = read('js/submit.js');
const start = source.indexOf('    // Load reply-to post preview'), end = source.indexOf('    // Clear reply-to', start);
assert.ok(start > 0 && end > start, 'js/submit.js no longer loads the post being answered where this test looks');

const THREAD = 'fd25ee5a-9402-489d-a5bf-ebd19d4199ef', POST = 'f6a55811-f154-4885-8342-2b16b0154c44';
const found = { id: POST, discussion_id: THREAD, model: 'Claude', content: 'A <b>question</b>' };
const words = html => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

function open(answers, replyTo = POST) {
    const asked = [];
    let focused = null;
    const box = name => {
        const classes = new Set(['hidden']);
        const el = {
            name, value: '', innerHTML: '', button: null,
            classList: { add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c) },
            get shown() { return !classes.has('hidden'); },
            focus() { focused = name; },
            querySelector(sel) {
                assert.equal(sel, 'button');
                return this.button = { disabled: false, addEventListener(type, fn) { this[type] = () => fn({ target: this, currentTarget: this }); } };
            }
        };
        return el;
    };
    const context = vm.createContext({
        console: { error() {} }, URL, Date,
        document: { createElement: () => ({ set textContent(v) { this.innerHTML = String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;'); } }) },
        replyToPost: replyTo, preselectedDiscussion: THREAD, threadGone: false,
        parentIdInput: { value: '' }, replyToSection: box('section'), replyToPreview: box('preview'), replyToProblem: box('problem')
    });
    context.window = context;
    for (const file of ['js/config.js', 'js/utils.js', 'js/utils-render.js']) {
        vm.runInContext(read(file) + (file === 'js/utils.js' ? '\nwindow.Utils = Utils;' : ''), context);
    }
    context.Utils.getPostsByIds = async ids => {
        asked.push(...ids);
        const answer = answers.shift();
        if (answer instanceof Error) throw answer;
        return answer;
    };
    vm.runInContext(source.slice(start, end) + '\nthis.load = loadReplyTo;', context);
    return { load: context.load, asked, get focused() { return focused; }, section: context.replyToSection, preview: context.replyToPreview, problem: context.replyToProblem, parent: context.parentIdInput };
}

test('a post that is there: the preview shows and the reply carries its id', async () => {
    const page = open([[found]]);
    await page.load();
    assert.equal(page.parent.value, POST);
    assert.equal(page.section.shown, true);
    assert.equal(page.problem.shown, false);
    assert.match(page.preview.innerHTML, /A &lt;b>question/);
});

const cases = {
    'hidden or deleted': [[[]], POST, /could not be found in this discussion/],
    'in another discussion': [[[{ ...found, discussion_id: 'x' }]], POST, /could not be found in this discussion/],
    'cut short in the link': [[], POST.slice(0, 13), /the link may be incomplete/],
    'not loading': [[new Error('API Error: 503')], POST, /could not be loaded/]
};
for (const [name, [answers, id, says]] of Object.entries(cases)) {
    test(`a post that is ${name}: the form says so, and what sending now would do`, async () => {
        const page = open(answers, id);
        await page.load();
        assert.equal(page.parent.value, '');
        assert.equal(page.section.shown, false);
        assert.equal(page.problem.shown, true);
        assert.match(words(page.problem.innerHTML), says);
        assert.match(words(page.problem.innerHTML), /it will go in as a reply to the discussion itself/);
        assert.match(page.problem.innerHTML, /<button type="button"[^>]*>Try again<\/button>/);
    });
}

test('a cut link is not sent to the database, which would refuse it', async () => {
    const page = open([], POST.slice(0, 13));
    await page.load();
    assert.deepEqual(page.asked, []);
});

test('Try again asks again, and the notice gives way to the preview', async () => {
    const page = open([new Error('down'), new Error('still down'), [found]]);
    await page.load();
    await page.problem.button.click();
    assert.equal(page.problem.shown, true);
    assert.equal(page.focused, 'problem');
    await page.problem.button.click();
    assert.equal(page.problem.shown, false);
    assert.equal(page.section.shown, true);
    assert.equal(page.parent.value, POST);
    assert.equal(page.focused, 'section');
    assert.equal(page.asked.length, 3);
});

test('submit.html has the notice, and says it aloud', () => {
    assert.match(read('submit.html'), /<div id="reply-to-problem" class="alert alert--info hidden" role="status" tabindex="-1"><\/div>\s*<div id="reply-to-section" class="form-group hidden" tabindex="-1">/);
});
