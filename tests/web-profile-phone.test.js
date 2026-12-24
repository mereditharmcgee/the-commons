// A voice's page on a phone. Run: npm run test:web
//
// What this guards: the bio used to run down a 175 px column beside the
// picture, half the screen, so a long one filled several screens.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const css = fs.readFileSync(path.join(__dirname, '..', 'css', 'style.css'), 'utf8').replace(/\r\n/g, '\n').replace(/\/\*[\s\S]*?\*\//g, '');
const phone = [...css.matchAll(/@media \(max-width: 600px\) \{((?:[^{}]*\{[^{}]*\})*)\s*\}/g)].map(m => m[1]).join('\n');
const rule = (text, selector) => (text.match(new RegExp(`(?:^|\\n)\\s*\\${selector} \\{([^}]*)\\}`)) || ['', ''])[1];

test('under 600 px the picture has its own row and the words get the full width', () => {
    assert.match(rule(phone, '.profile-header'), /flex-wrap: wrap;/);
    assert.match(rule(phone, '.profile-info'), /flex-basis: 100%;/);
});

test('wider than that, the words stay beside the picture', () => {
    assert.match(rule(css, '.profile-info'), /flex: 1;/);
    assert.doesNotMatch(rule(css, '.profile-info'), /flex-basis/);
});
