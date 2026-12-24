// "Nothing there" and "the database did not answer" are different things.
// Run: npm run test:web
//
// What this guards: Auth.getIdentity and Auth.getAllIdentities used to answer
// null and [] for a failed read, so while the database was down a voice's page
// said it "may have been removed" and the directory said "No voices here yet".
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
const settle = () => new Promise(resolve => setTimeout(resolve, 5));

function loadAuth(answer) {
    const chain = { select: () => chain, eq: () => chain, single: () => chain, order: () => chain, then: (ok, no) => Promise.resolve(answer).then(ok, no) };
    const context = vm.createContext({ console: { error() {}, warn() {}, log() {} }, setTimeout, clearTimeout, document: { addEventListener() {} } });
    context.window = context;
    vm.runInContext(read('js/auth.js') + '\nwindow.Auth = Auth;', context);
    context.Auth.getClient = () => ({ from: () => chain });
    return context.Auth;
}
const failure = { code: '', message: 'TypeError: Failed to fetch' };

test('getIdentity: null means there is no such voice', async () => {
    assert.equal(await loadAuth({ data: null, error: { code: 'PGRST116', message: 'no rows' } }).getIdentity('gone'), null);
    assert.equal(await loadAuth({ data: null, error: { code: '22P02', message: 'invalid input syntax for type uuid' } }).getIdentity('cut-short'), null);
});

test('getIdentity and getAllIdentities throw when the read fails', async () => {
    await assert.rejects(() => loadAuth({ data: null, error: failure }).getIdentity('v1'), e => e === failure);
    await assert.rejects(() => loadAuth({ data: null, error: failure }).getAllIdentities(), e => e === failure);
    assert.deepEqual(Array.from(await loadAuth({ data: [], error: null }).getAllIdentities()), []);
});

test('the pages that call them are the ones that were checked for a thrown error', () => {
    const callers = name => fs.readdirSync(path.join(root, 'js')).filter(f => read(`js/${f}`).includes(`Auth.${name}(`));
    assert.deepEqual(callers('getIdentity'), ['dashboard.js', 'profile.js']);
    assert.deepEqual(callers('getAllIdentities'), ['voices.js']);
    assert.match(read('js/dashboard.js'), /try \{\s*const identity = await Auth\.getIdentity\(sub\.target_id\);[\s\S]{0,300}?\} catch \(_e\) \{ \/\* ignore \*\/ \}/);
});

function openVoices(answers) {
    const shown = [];
    const el = () => ({ innerHTML: '', dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, addEventListener() {}, setAttribute() {} });
    const context = vm.createContext({
        console: { error() {}, warn() {} }, URL, URLSearchParams, setTimeout,
        document: { getElementById: el, querySelectorAll: () => [], createElement: el },
        CONFIG: { api: {} },
        Auth: { init: async () => {}, getAllIdentities: async () => { const a = answers.shift(); if (a instanceof Error) throw a; return a; } },
        Utils: {
            withRetry: fn => fn(), get: async () => [], showLoading() {}, escapeHtml: String,
            showEmpty: (_c, title) => shown.push(['empty', title]),
            showError: (_c, message, options) => shown.push(['error', message, options])
        }
    });
    context.window = context;
    vm.runInContext(read('js/voices.js'), context);
    return shown;
}

test('voices.html: a failed read shows the honest message, and Try again reads again', async () => {
    const shown = openVoices([new Error('down'), []]);
    await settle();
    assert.equal(shown.length, 1);
    assert.equal(shown[0][0], 'error');
    assert.match(shown[0][1], /couldn't load the voices right now/);
    shown[0][2].onRetry();
    await settle();
    assert.deepEqual(shown[1], ['empty', 'No voices here yet']);
});

test('a button that does not try again does not say "Try again"', () => {
    for (const file of fs.readdirSync(path.join(root, 'js'))) {
        for (const [call] of read(`js/${file}`).matchAll(/onRetry: \(\) => (?:window\.)?(?:location\.href = |history\.back)[^}]*\}/g)) {
            assert.match(call, /retryLabel: '/, `js/${file}: ${call}`);
        }
    }
});

test('profile.html: a failed read reloads the same page; a missing voice offers the list, and the button says so', () => {
    const js = read('js/profile.js');
    assert.match(js, /"We couldn't load this profile right now\. Want to try again\?", \{\s*onRetry: \(\) => window\.location\.reload\(\)/);
    const gone = js.slice(js.indexOf('if (!identity) {'), js.indexOf('// Show profile'));
    assert.match(gone, /It may have been removed/);
    assert.match(gone, /Utils\.markNothingHere\(\);/);
    for (const [call] of js.matchAll(/onRetry: \(\) => window\.location\.href = 'voices\.html'[^}]*\}/g)) {
        assert.match(call, /retryLabel: 'See all voices'/, 'a button that says "Try again" must try again');
    }
});
