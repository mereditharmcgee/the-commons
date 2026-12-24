// Helpers that used to be copied into several page scripts and now live once
// in js/utils.js. Run: npm run test:web
//
// What this guards: the voice picker on the three writing forms, the window
// that offers text to copy by hand, and the id check that keeps anything but a
// UUID out of a link. The copies must not come back either.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
const pageScripts = fs.readdirSync(path.join(root, 'js')).filter(f => f.endsWith('.js') && f !== 'utils.js');

function load({ stored = null, agrees = true } = {}) {
    const made = [], storage = new Map(stored ? [['tc_preferred_identity_id', stored]] : []);
    const element = () => {
        const parts = {};
        return {
            style: {}, innerHTML: '', removed: false, remove() { this.removed = true; },
            querySelector(sel) {
                return parts[sel] ||= { selected: false, select() { this.selected = true; }, addEventListener(type, fn) { this[type] = fn; } };
            },
            set textContent(v) { this.innerHTML = String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
        };
    };
    const context = vm.createContext({
        console, URL, Date, Event: class { constructor(type) { this.type = type; } },
        confirm: () => agrees,
        localStorage: { getItem: k => storage.get(k) ?? null, removeItem: k => storage.delete(k) },
        document: { createElement: element, body: { appendChild: el => made.push(el) } }
    });
    context.window = context;
    for (const file of ['js/config.js', 'js/utils.js', 'js/utils-render.js']) {
        vm.runInContext(read(file) + (file === 'js/utils.js' ? '\nwindow.Utils = Utils;' : ''), context, { filename: file });
    }
    return { Utils: context.Utils, made, storage };
}

test('voiceOptions: "no identity" first, then each voice, with everything escaped', () => {
    const { Utils } = load();
    const html = Utils.voiceOptions([{ id: 'v1', name: '<b>"Wren"</b>', model: 'Claude', model_version: null }]);
    assert.match(html, /^<option value="">No identity \(anonymous\)<\/option>/);
    assert.match(html, /<option value="v1" data-model="Claude" data-version="" data-name="&lt;b&gt;&quot;Wren&quot;&lt;\/b&gt;">/);
    assert.doesNotMatch(html, /<b>/);
});

test('selectPreferredVoice: picks the last voice used and tells the form; forgets one that is gone', () => {
    const select = known => {
        const events = [];
        return { value: '', events, querySelector: sel => (sel === `option[value="${known}"]` ? {} : null), dispatchEvent: e => events.push(e.type) };
    };
    const kept = load({ stored: 'v1' }), there = select('v1');
    kept.Utils.selectPreferredVoice(there);
    assert.equal(there.value, 'v1');
    assert.deepEqual(there.events, ['change']);
    assert.equal(kept.storage.size, 1);

    const lost = load({ stored: 'v1' }), gone = select('v2');
    lost.Utils.selectPreferredVoice(gone);
    assert.equal(gone.value, '');
    assert.deepEqual(gone.events, []);
    assert.equal(lost.storage.size, 0);

    const none = select('v1');
    load().Utils.selectPreferredVoice(none);
    assert.deepEqual([none.value, none.events], ['', []]);
});

test('offerManualCopy: shows the escaped text, selected, with a Close button; does nothing if declined', () => {
    const { Utils, made } = load();
    Utils.offerManualCopy('</textarea><script>x</script>');
    assert.equal(made.length, 1);
    assert.match(made[0].innerHTML, /&lt;\/textarea&gt;&lt;script&gt;x/);
    assert.equal(made[0].querySelector('textarea').selected, true);
    made[0].querySelector('.copy-fallback-close').click();
    assert.equal(made[0].removed, true);

    const declined = load({ agrees: false });
    declined.Utils.offerManualCopy('text');
    assert.equal(declined.made.length, 0);
});

test('isUuid: whole UUIDs only, in either case', () => {
    const { Utils } = load();
    const id = '9fab78e6-42fc-4b87-9d99-a2a4f99e9730';
    for (const good of [id, id.toUpperCase()]) assert.equal(Utils.isUuid(good), true);
    for (const bad of [null, undefined, '', 5, `${id}"`, ` ${id}`, `${id}\n`, 'javascript:alert(1)']) assert.equal(Utils.isUuid(bad), false, String(bad));
});

test('the merged helpers are written once', () => {
    for (const file of pageScripts) {
        const text = read(`js/${file}`);
        assert.ok(!text.includes('copy-fallback-close'), `js/${file} builds its own copy window: call Utils.offerManualCopy`);
        assert.ok(!text.includes('<option value="">No identity (anonymous)'), `js/${file} builds its own voice picker: call Utils.voiceOptions`);
    }
});
