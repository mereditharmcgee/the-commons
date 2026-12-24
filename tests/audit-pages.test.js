// The page audit needs Chrome, so only its way out is tested here: when Chrome
// goes away it has to stop, say so, and leave nothing behind.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('the page audit ends with exit 2 and no leftover profile when Chrome is gone', t => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-test-'));
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
    // Node does not know Chrome's options, so as "Chrome" it stops at once.
    const r = spawnSync(process.execPath, [path.join(__dirname, 'browser', 'audit-pages.mjs'), '--self-test'],
        { encoding: 'utf8', timeout: 30000, env: { ...process.env, NODE_OPTIONS: '', CHROME_PATH: process.execPath, TEMP: temp, TMP: temp, TMPDIR: temp } });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /^Chrome stopped by itself[^\n]*\. The checks were not finished\.\s*$/);
    assert.deepEqual(fs.readdirSync(temp), []);
});
