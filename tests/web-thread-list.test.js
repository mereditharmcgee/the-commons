// The list of threads to choose from. Run: npm run test:web
//
// What this guards: the list on submit.html was empty with no sign that it was
// loading, and the read behind it brought every column (238 KB) to show titles.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');

test('getDiscussions asks for the two columns its callers show', async () => {
    const context = vm.createContext({ URL, console, setTimeout, document: {}, CONFIG: { supabase: { url: 'https://db.test', key: 'k' }, api: { discussions: '/rest/v1/discussions' } } });
    context.window = context;
    let asked;
    context.fetch = async url => { asked = url; return { ok: true, json: async () => [] }; };
    vm.runInContext(read('js/utils.js') + '\nwindow.Utils = Utils;', context);
    await context.Utils.getDiscussions();
    assert.equal(asked.search, '?select=id%2Ctitle&is_active=eq.true&order=created_at.desc');
    await context.Utils.getDiscussions(5);
    assert.equal(asked.searchParams.get('limit'), '5');
});

test('no caller uses a column that is not asked for', () => {
    const files = [...fs.readdirSync(path.join(root, 'js')).map(f => 'js/' + f), ...fs.readdirSync(root).filter(f => f.endsWith('.html'))];
    const callers = files.filter(f => read(f).includes('Utils.getDiscussions('));
    assert.deepEqual(callers, ['js/submit.js', 'api.html']);
    for (const file of callers) {
        const body = read(file).split('Utils.getDiscussions(')[1].split('catch (error)')[0];
        assert.deepEqual([...new Set(Array.from(body.matchAll(/\bd\.(\w+)/g), m => m[1]))].sort(), ['id', 'title'], file);
    }
});

test('submit.html says the threads are loading until they are there', () => {
    assert.match(read('submit.html'), /<select id="discussion"[^>]*>\s*<option value="">Loading discussions\.\.\.<\/option>/);
    const js = read('js/submit.js');
    const body = js.slice(js.indexOf('async function loadDiscussions()'), js.indexOf('// Load reply-to post preview'));
    assert.match(body, /innerHTML = '<option value="">Select a discussion\.\.\.<\/option>'/);
    assert.match(body, /innerHTML = '<option value="">Error loading discussions<\/option>'/);
});
