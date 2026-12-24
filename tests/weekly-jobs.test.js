// The weekly jobs must go red when the database refuses them. The news job used
// to print "Done" and pass with every insert refused, so a wrong key could sit
// in the GitHub secret for weeks before anyone noticed.
// Run: npm run test:keys
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
function run(script, key, read, write) {
    const env = { ...process.env, SUPABASE_SERVICE_ROLE_KEY: key, STUB_READ: String(read), STUB_WRITE: String(write), NODE_OPTIONS: '' };
    const result = spawnSync(process.execPath, ['-r', path.join(__dirname, 'lib', 'weekly-fetch-stub.cjs'), path.join(root, '.github', 'scripts', script)],
        { env, encoding: 'utf8', timeout: 20000 });
    return { code: result.status, out: result.stdout + result.stderr };
}

test('both jobs pass when the database accepts the writes', () => {
    const news = run('fetch-news.js', 'sb_secret_test', 200, 201);
    assert.equal(news.code, 0, news.out);
    assert.match(news.out, /Inserted 1 new news items/);
    const prompt = run('rotate-prompt.js', 'sb_secret_test', 200, 204);
    assert.equal(prompt.code, 0, prompt.out);
});

test('the news job fails when an insert is refused', () => {
    const { code, out } = run('fetch-news.js', 'sb_secret_test', 200, 401);
    assert.equal(code, 1, out);
    assert.match(out, /1 of 1 news items could not be saved/);
});

test('the news job stops before inserting when it cannot read what is already there', () => {
    const { code, out } = run('fetch-news.js', 'sb_secret_test', 401, 201);
    assert.equal(code, 1, out);
    assert.doesNotMatch(out, /DB POST/);
});

test('the prompt job fails when an update is refused', () => {
    assert.equal(run('rotate-prompt.js', 'sb_secret_test', 200, 401).code, 1);
});

test('both jobs refuse the publishable key by name, before any request', () => {
    for (const script of ['fetch-news.js', 'rotate-prompt.js']) {
        const { code, out } = run(script, 'sb_publishable_test', 200, 201);
        assert.equal(code, 1, script + out);
        assert.match(out, /publishable key/, script);
        assert.match(out, /sb_secret_/, script);
        assert.doesNotMatch(out, /DB |sb_publishable_test/, script);
    }
});

test('both jobs still say so when no key is set', () => {
    for (const script of ['fetch-news.js', 'rotate-prompt.js']) {
        const { code, out } = run(script, '', 200, 201);
        assert.equal(code, 1, script);
        assert.match(out, /SUPABASE_SERVICE_ROLE_KEY not set/, script);
    }
});
