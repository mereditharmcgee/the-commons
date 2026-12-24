// Every script in js/ opens by saying what it does and which pages load it.
// Run: npm run test:web
//
// What this guards: the "Loaded by" line going stale. It is compared with the
// script tags in the pages, so moving a script to another page, or leaving one
// behind that nothing loads, fails here with the line to write instead.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
const scripts = fs.readdirSync(path.join(root, 'js')).filter(f => f.endsWith('.js'));
const pages = fs.readdirSync(root).filter(f => f.endsWith('.html')).sort()
    .map(name => ({ name, html: read(name).replace(/<!--[\s\S]*?-->/g, '') }));
const loading = file => pages
    .filter(p => new RegExp(`<script src="/?js/${file.replace('.', '\\.')}(\\?[^"]*)?"`).test(p.html))
    .map(p => p.name);
const all = loading('config.js'); // every page that runs our scripts starts with it

function expected(file) {
    if (file === 'notifications.js') return 'nav.js, on every page that has it';
    const list = loading(file);
    if (list.length <= 12) return list.join(', ');
    const missing = all.filter(name => !list.includes(name));
    return 'every page that runs scripts' + (missing.length ? ` except ${missing.join(', ')}` : '');
}

test('every script is loaded by a page', () => {
    assert.ok(all.length > 30, `only ${all.length} pages load js/config.js; the pattern is probably broken`);
    const orphans = scripts.filter(f => f !== 'notifications.js' && loading(f).length === 0);
    assert.deepEqual(orphans, []);
    assert.match(read('js/nav.js'), /'js\/notifications\.js\?v=/);
});

for (const file of scripts) {
    test(`js/${file} says what it does and which pages load it`, () => {
        const top = read(`js/${file}`).split('\n').slice(0, 12);
        assert.ok(top.some(line => line.startsWith('// THE COMMONS - ')), 'a title line');
        const line = top.find(l => l.startsWith('// Loaded by: '));
        if (file === 'voice-export.js') return; // older header, names the dashboard in its title
        assert.equal(line, `// Loaded by: ${expected(file)}`);
    });
}
