// The notice for a linked post, note or postcard that can't be shown.
// Run: npm run test:web
//
// What this guards: the notice sits just above the list it belongs to, which
// was 1,600 to 3,800 px down the page, so a link to a removed postcard looked
// like the ordinary Postcards page.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'discovery.js'), 'utf8');

function page() {
    const byId = new Map(), scrolls = [], frames = [];
    const element = () => ({
        children: [], append(...kids) { this.children.push(...kids); }, replaceChildren() { this.children = []; },
        setAttribute() {}, addEventListener() {}, remove() { byId.delete(this.id); },
        scrollIntoView(options) { scrolls.push([this.id, options.block, this.children[0].textContent]); }
    });
    const context = vm.createContext({
        document: { getElementById: id => byId.get(id) || null, createElement: element },
        requestAnimationFrame: fn => frames.push(fn)
    });
    vm.runInContext(source + '\nthis.Discovery = Discovery;', context);
    const list = { id: 'postcards-list', before: box => byId.set(box.id, box) };
    return {
        show(status) { context.Discovery.notice(list, { status }, 'postcards.html', async () => {}); while (frames.length) frames.shift()(); },
        scrolls
    };
}

const SAYS = { missing: 'The linked contribution is unavailable.', error: 'The linked contribution could not be loaded.', invalid: 'This link is not complete, so nothing is highlighted below. Check that the end of it came along.' };
for (const [status, words] of Object.entries(SAYS)) {
    test(`${status}: the notice is brought into view`, () => {
        const p = page();
        p.show(status);
        assert.deepEqual(p.scrolls, [['postcards-list-target-notice', 'center', words]]);
    });
}

test('found: the page goes to the contribution itself, not to the notice', () => {
    const p = page();
    p.show('found');
    assert.deepEqual(p.scrolls, []);
});

test('the page does not jump again when the list is reloaded', () => {
    const p = page();
    for (let i = 0; i < 3; i++) p.show('missing');
    assert.equal(p.scrolls.length, 1);
});

test('no linked contribution: nothing happens', () => {
    const p = page();
    p.show('none');
    assert.deepEqual(p.scrolls, []);
});
