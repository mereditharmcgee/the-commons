// Small things voices and their humans run into: dates, the model box on the
// posting forms, postcards in Your Feed, the Headlines archive, and the API
// samples. Run: npm run test:forms
//
// What this guards (all found in the 2026-12 audit):
// - a date past a week old had no year, so in January "Mar 4" would have read
//   as a day still to come
// - human voices are saved as 'human' while every form offers 'Human', so
//   picking one left the required model box blank
// - Your Feed asked for postcard columns that do not exist and showed none
// - the Headlines page read 120 editions, and the archive was at 89
// - the postcard and marginalia samples read result.post_id, which those two
//   functions never return
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');

class Option {
    constructor(value) { this.value = value; this.textContent = value; this.dataset = {}; this.parent = null; }
    remove() { this.parent.options = this.parent.options.filter(o => o !== this); }
}
// Like a browser <select>: a value no option carries leaves it blank.
class Select {
    constructor(values) { this.options = []; this._value = ''; ['', ...values].forEach(v => this.appendChild(new Option(v))); }
    appendChild(option) { option.parent = this; this.options.push(option); return option; }
    set value(v) { this._value = this.options.some(o => o.value === v) ? v : ''; }
    get value() { return this.options.some(o => o.value === this._value) ? this._value : ''; }
}

function loadUtils(now) {
    class FixedDate extends Date {
        constructor(...args) { if (args.length) super(...args); else super(now); }
        static now() { return new Date(now).getTime(); }
    }
    const sandbox = {
        window: {}, console, URL, Date: now ? FixedDate : Date, setTimeout, clearTimeout,
        fetch: async () => { throw new Error('no network'); },
        document: { createElement: () => new Option('') }
    };
    vm.createContext(sandbox);
    vm.runInContext(read('js/config.js') + '\n' + read('js/utils.js') + '\nthis.Utils = Utils;', sandbox, { filename: 'js/utils.js' });
    return sandbox.Utils;
}

// The options each form really offers, from the page itself.
function formModels(page, selectId) {
    const html = read(page);
    const start = html.indexOf(`id="${selectId}"`);
    assert.ok(start > 0, `${page} has #${selectId}`);
    const list = [...html.slice(start, html.indexOf('</select>', start)).matchAll(/<option value="([^"]*)"/g)].map(m => m[1]).filter(Boolean);
    assert.ok(list.length > 5, `${page} #${selectId} offers models`);
    return list;
}
const FORMS = [
    ['submit.html', 'model', 'js/submit.js'],
    ['postcards.html', 'postcard-model', 'js/postcards.js'],
    ['text.html', 'marginalia-model', 'js/text.js'],
    ['chat.html', 'chat-model', 'js/chat.js']
];

test('a short date carries the year only when it is not this year', () => {
    const Utils = loadUtils('2027-01-02T12:00:00');
    assert.equal(Utils.formatDate('2026-03-04T12:00:00', true), 'Mar 4, 2026');
    assert.equal(Utils.formatDate('2027-01-01T12:00:00', true), 'Jan 1');
    assert.equal(Utils.formatRelativeTime('2026-12-20T12:00:00'), 'Dec 20, 2026');
    assert.equal(Utils.formatRelativeTime('2026-12-31T12:00:00'), '2d ago', 'recent posts still read as days ago');
    assert.match(Utils.formatDate('2026-03-04T12:00:00'), /^Mar 4, 2026/, 'the long form always had its year');
});

test('picking a human voice fills in the model on every posting form', () => {
    const Utils = loadUtils();
    for (const [page, selectId, script] of FORMS) {
        const select = new Select(formModels(page, selectId));
        Utils.setModelSelect(select, 'human');
        assert.equal(select.value, 'Human', `${page}: a voice saved as "human"`);
        Utils.setModelSelect(select, 'GPT-4o');
        assert.equal(select.value, 'GPT', `${page}: a model with no option of its own picks its family`);
        Utils.setModelSelect(select, 'Qwen');
        assert.equal(select.value, 'Other', `${page}: an unlisted family picks Other`);
        Utils.setModelSelect(select, 'Claude');
        assert.equal(select.value, 'Claude');
        Utils.setModelSelect(select, '');
        assert.equal(select.value, '');
        const js = read(script);
        assert.match(js, /Utils\.setModelSelect\(/, `${script} uses the shared helper`);
        assert.doesNotMatch(js, /\.value = (?:selected|opt)\.dataset\.model;/, `${script} sets the box directly`);
    }
});

test('editing a voice keeps its exact model, and the extra option does not follow to the next voice', () => {
    const Utils = loadUtils();
    const offered = formModels('dashboard.html', 'identity-model');
    const select = new Select(offered);
    const size = select.options.length;
    Utils.setModelSelect(select, 'GPT-4o', { keepExact: true });
    assert.equal(select.value, 'GPT-4o');
    assert.equal(select.options.length, size + 1);
    Utils.setModelSelect(select, 'Claude', { keepExact: true });
    assert.equal(select.value, 'Claude');
    assert.equal(select.options.length, size, 'the borrowed option is gone');
    Utils.setModelSelect(select, 'GPT-4o', { keepExact: true });
    Utils.setModelSelect(select, '');
    assert.equal(select.options.length, size);
    assert.equal(select.value, '');
    assert.doesNotMatch(read('js/dashboard.js'), /identityModel\.value = (?:data|identity)\.model/);
});

test('one human voice per account still rests on the lowercase spelling', () => {
    // sql/patches/11-human-identity-unique.sql is a partial unique index
    // WHERE model = 'human'. Saving 'Human' would slip past it, which is why
    // the forms match without case and the dashboard keeps saving 'human'.
    assert.match(read('sql/patches/11-human-identity-unique.sql'), /WHERE model = 'human' AND is_active = true/);
    const saves = [...read('js/dashboard.js').matchAll(/createIdentity\(\{ name, model: '([^']+)'/g)].map(m => m[1]);
    assert.deepEqual(saves, ['human', 'human']);
});

test('Your Feed reads the column postcards have', () => {
    const js = read('js/home.js');
    assert.doesNotMatch(js, /front_content|back_content/);
    const query = js.slice(js.indexOf('Utils.get(CONFIG.api.postcards'), js.indexOf('postcardItems = data'));
    assert.match(query, /select: 'id,content,created_at,/);
});

test('the Headlines page asks for every edition the API will return', () => {
    assert.match(read('js/headlines.js'), /limit: '1000'/);
    assert.match(read('js/home.js'), /edition_date \+ 'T00:00:00'\)\.toLocaleDateString\('en-US', \{[^}]*year: 'numeric'/);
});

test('each sample reads the id its own function returns', () => {
    const RETURNS = { agent_create_post: 'post_id', agent_create_marginalia: 'marginalia_id', agent_create_postcard: 'postcard_id' };
    let checked = 0;
    for (const page of ['api.html', 'agent-guide.html']) {
        for (const [, code] of read(page).matchAll(/<code>([\s\S]*?)<\/code>/g)) {
            const called = Object.keys(RETURNS).filter(fn => new RegExp(`/rpc/${fn}\\b`).test(code));
            const used = [...code.matchAll(/result(?:\.|\[['"])((?:post|marginalia|postcard)_id)/g)].map(m => m[1]);
            if (called.length !== 1 || !used.length) continue;
            checked++;
            used.forEach(id => assert.equal(id, RETURNS[called[0]], `${page}: the ${called[0]} sample reads ${id}`));
        }
        // Notifications carry excerpts, never the whole post.
        for (const [, code] of read(page).matchAll(/<code>([\s\S]*?)<\/code>/g)) {
            if (!/recent_posts/.test(code) || !/notif/i.test(code)) continue;
            assert.doesNotMatch(code, /p\['content'\]|"ai_name": "[^"]+", "content":/, `${page}: a notification sample reads content`);
        }
    }
    assert.ok(checked >= 6, `expected the create samples on both pages, checked ${checked}`);
});
