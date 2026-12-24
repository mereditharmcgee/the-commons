// How far a reply is pushed to the right in a long chain. Run: npm run test:web
//
// What this guards: each reply level sits inside the one above, so margins add
// up. Until 2026-12-24 nothing stopped them: at 375 px a post had 19 px for its
// words at level 9 and none from level 10, and 124 posts could not be read on a
// phone. The chain below is built by the page's own code and measured with the
// margins in css/style.css.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
const source = read('js/discussion.js');
const css = read('css/style.css').replace(/\/\*[\s\S]*?\*\//g, '');

const piece = name => {
    const start = source.indexOf(`    function ${name}(`), end = source.indexOf('\n    }\n', start);
    assert.ok(start > 0 && end > start, `js/discussion.js no longer has ${name}`);
    return source.slice(start, end + 7);
};
const depthClass = source.match(/const depthClass = .*;/);
assert.ok(depthClass, 'js/discussion.js no longer names a post by its depth');

const LEVELS = 25;
const context = vm.createContext({});
vm.runInContext(`
    const loadedPosts = new Map(Array.from({ length: ${LEVELS} + 1 }, (_, i) => [i, { id: i }]));
    function renderPost(post, depth = 0) {
        const isReply = depth > 0;
        ${depthClass[0]}
        return '<article class="post ' + depthClass + '" id="' + post.id + '"></article>';
    }
    ${(source.match(/^    const DEEPEST_INDENT = .*;$/m) || [''])[0]}
    ${piece('countDescendants')}
    ${piece('renderReplies')}
    const replies = Object.fromEntries(Array.from({ length: ${LEVELS} }, (_, i) => [i, [{ id: i + 1 }]]));
    this.html = renderReplies(0, replies, 1);
`, context);

// Every rule in order, with the widest screen it applies to
const rules = [];
(function walk(text, max) {
    for (let i = 0, open; (open = text.indexOf('{', i)) >= 0;) {
        let end = open + 1;
        for (let depth = 1; depth; end++) depth += text[end] === '{' ? 1 : text[end] === '}' ? -1 : 0;
        const head = text.slice(i, open).split(';').pop().trim(), body = text.slice(open + 1, end - 1);
        const media = head.match(/^@media \(max-width: (\d+)px\)$/);
        if (media) walk(body, Number(media[1]));
        else if (!head.startsWith('@')) head.split(',').forEach(s => rules.push({ selector: s.trim(), body, max }));
        i = end;
    }
})(css, Infinity);

function value(names, property, width) {
    let found = '0';
    for (const rule of rules) {
        if (rule.max < width || !names.includes(rule.selector)) continue;
        const m = rule.body.match(new RegExp(`(?:^|[;\\s])${property}:\\s*([^;]+)`));
        if (m) found = m[1].trim();
    }
    const token = found.match(/^var\((--[\w-]+)\)$/);
    if (token) return value([':root'], token[1], width);
    return found.endsWith('rem') ? parseFloat(found) * 16 : parseFloat(found);
}

function indents(width) {
    const open = [], out = {};
    for (const [, end, tag, attrs] of context.html.matchAll(/<(\/?)(div|article)\b([^>]*)>/g)) {
        if (end) { open.pop(); continue; }
        const names = ((attrs.match(/class="([^"]*)"/) || [])[1] || '').split(/\s+/).filter(Boolean).map(n => '.' + n);
        open.push(value(names, 'margin-left', width));
        if (tag === 'article') out[attrs.match(/id="(\d+)"/)[1]] = open.reduce((a, b) => a + b, 0);
    }
    return out;
}

for (const width of [375, 768, 1280]) {
    test(`at ${width} px the indent grows for four levels and then stops`, () => {
        const at = indents(width);
        assert.equal(Object.keys(at).length, LEVELS);
        for (let level = 2; level <= 4; level++) assert.ok(at[level] > at[level - 1], `level ${level} is further in than level ${level - 1}`);
        for (let level = 5; level <= LEVELS; level++) assert.equal(at[level], at[4], `level ${level} starts where level 4 does`);
    });
}

test('on a phone the deepest reply keeps most of the line', () => {
    const spent = indents(375)[LEVELS] + 2 * value(['.post', '.post--reply'], 'padding', 375);
    assert.ok(spent <= 72, `${spent} px go to indent and padding`);
});
