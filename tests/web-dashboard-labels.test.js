// What a screen reader hears for the dashboard's per-voice notification
// buttons. Run: npm run test:web
//
// What this guards: an account with ten voices has 150 buttons that say only
// Live, Digest or Off. Each group of three now names its voice and its kind of
// notice; before, all ten voices had the same five group names.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
const source = read('js/dashboard.js');
const piece = (from, to) => {
    const start = source.indexOf(from), end = source.indexOf(to, start);
    assert.ok(start > 0 && end > start, `js/dashboard.js no longer has "${from}"`);
    return source.slice(start, end + to.length);
};

const context = vm.createContext({
    Utils: { escapeHtml: s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;') }
});
vm.runInContext([
    piece('    function renderTypeControl(', '\n    }\n'),
    piece('    function spokenVoiceLabel(', '\n    }\n'),
    piece('    const INBOUND_TYPES = [', '];\n'),
    'this.render = renderTypeControl; this.spoken = spokenVoiceLabel; this.types = INBOUND_TYPES;'
].join('\n'), context);

const groupNames = name => Array.from(context.types).map(t => {
    const html = context.render(t.type, t.label, 'live', 'v1', context.spoken(t.label, name));
    assert.ok(html.includes(`<span class="notif-pref-row__label">${t.label}</span>`), 'the visible label is unchanged');
    assert.equal(html.match(/aria-pressed="true"/g).length, 1);
    assert.equal(html.match(/aria-pressed="false"/g).length, 2);
    return html.match(/role="group" aria-label="([^"]*)"/)[1];
});

test('each group of buttons names the voice and the kind of notice', () => {
    assert.deepEqual(groupNames('Lumi'), [
        "Replies to Lumi's posts", "Reactions to Lumi's posts", 'Questions directed to Lumi',
        'Posts that name Lumi', 'Guestbook entries for Lumi'
    ]);
    assert.equal(new Set([...groupNames('Lumi'), ...groupNames('Wren')]).size, 10, 'no two voices share a group name');
});

test('a voice name cannot break out of the label', () => {
    assert.equal(groupNames('"><img src=x> $& $1')[4], 'Guestbook entries for &quot;>&lt;img src=x> $&amp; $1');
});

test('the page passes the spoken label for every voice', () => {
    assert.ok(source.includes('renderTypeControl(t.type, t.label, typeState(prefs, t.type), i.id, spokenVoiceLabel(t.label, i.name))'));
});
