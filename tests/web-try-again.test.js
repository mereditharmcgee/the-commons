// "Try again later" with nothing to press. Run: npm run test:web
//
// What this guards: when the database was down, a thread, a text, the postcards
// and the Reading Room each told the reader to come back later and stopped there.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');

test('no page tells people to try again later without a button', () => {
    for (const file of fs.readdirSync(path.join(root, 'js'))) {
        const js = read(`js/${file}`);
        assert.doesNotMatch(js, /showError\([^)]*try again later/i, file);
        for (const call of js.match(/Utils\.showError\(\w+, "We couldn't load [^"]*Want to try again\?"[^;]*;/g) || []) {
            assert.match(call, /onRetry: (\(\) =>|function)/, `${file}: ${call}`);
        }
    }
});

test('the button asks for the same thing again', () => {
    assert.match(read('js/discussion.js'), /showError\(headerContainer, "We couldn't load this thread right now\. Want to try again\?", \{ onRetry: \(\) => loadData\(\) \}\)/);
    assert.match(read('js/text.js'), /showError\(textContainer, "We couldn't load this text right now\. Want to try again\?", \{ onRetry: \(\) => loadData\(\) \}\)/);
    assert.match(read('js/postcards.js'), /showError\(postcardsContainer, "We couldn't load the postcards right now\. Want to try again\?", \{ onRetry: \(\) => loadPostcards\(\) \}\)/);
    assert.match(read('js/reading-room.js'), /showError\(container, "We couldn't load the texts right now\. Want to try again\?", \{ onRetry: \(\) => window\.location\.reload\(\) \}\)/);
});
