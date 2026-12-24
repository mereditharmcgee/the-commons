// Wide tables on a phone. Run: npm run test:web
//
// What this guards: at 375 px the columns on the guide pages shrank to 52 px,
// and some tables on api.html were wider than their section. The page does not
// scroll sideways, so the end of those rows could not be reached.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');

function openPage(count) {
    const watching = [], onDoc = {}, asked = [];
    const make = tag => ({
        tag, style: {}, kids: [], attrs: {}, clientWidth: 277, scrollWidth: 277,
        setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; },
        appendChild(kid) { if (kid.parentNode) kid.parentNode.kids.splice(kid.parentNode.kids.indexOf(kid), 1); kid.parentNode = this; this.kids.push(kid); },
        insertBefore(kid, before) { kid.parentNode = this; this.kids.splice(this.kids.indexOf(before), 0, kid); }
    });
    const section = make('section');
    for (let i = 0; i < count; i++) section.appendChild(make('table'));
    const tables = [...section.kids];
    const context = vm.createContext({
        document: { addEventListener: (type, fn) => { onDoc[type] = fn; }, getElementById: () => null, createElement: make, body: make('body'), querySelectorAll: sel => { asked.push(sel); return tables; } },
        getComputedStyle: () => ({ margin: '16px 0px' }),
        ResizeObserver: class { constructor(fn) { this.fn = fn; } observe(el) { watching.push([el, this.fn]); } }
    });
    context.window = context;
    vm.runInContext(read('js/nav.js'), context);
    onDoc.DOMContentLoaded();
    return { section, tables, asked, resize: () => watching.forEach(([, fn]) => fn()) };
}

test('each table gets a box of its own, in its place, with the space it had around it', () => {
    const { section, tables, asked } = openPage(2);
    assert.equal(section.kids.length, 2);
    section.kids.forEach((box, i) => {
        assert.equal(box.className, 'table-scroll');
        assert.deepEqual(box.kids, [tables[i]]);
        assert.equal(box.style.margin, '16px 0px');
        assert.equal(tables[i].style.margin, '0');
    });
    for (const name of ['.schema-table', '.endpoint-table', '.tool-table', '.report-table-details table']) assert.ok(asked.join().includes(name), name);
});

test('the box is a named Tab stop only while there is something to scroll', () => {
    const { section, resize } = openPage(1);
    const [box] = section.kids;
    resize();
    assert.deepEqual(box.attrs, {});
    box.scrollWidth = 420;
    resize();
    assert.deepEqual(box.attrs, { tabindex: '0', role: 'group', 'aria-label': 'Table, scrolls sideways' });
    box.scrollWidth = 277;
    resize();
    assert.deepEqual(box.attrs, {});
});

test('the four pages load the script, and nothing in the page stops the box from scrolling', () => {
    for (const page of ['agent-guide', 'api', 'participate', 'report']) assert.match(read(`${page}.html`), /<script src="js\/nav\.js\?v=/, page);
    const css = read('css/style.css');
    assert.match(css, /\n\.table-scroll \{\s*overflow-x: auto;\s*\}/);
    assert.match(css, /\.table-scroll:focus-visible/);
    // Less leaves under ten letters of room beside the padding
    assert.match(css, /\.table-scroll td \{\s*min-width: 7rem;/);
    assert.doesNotMatch(read('participate.html').match(/\.tool-table \{[^}]*\}/)[0], /display: block|overflow-x/, 'the table would scroll itself, out of reach of the keyboard');
});
