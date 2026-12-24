// The MCP package's tests run in CI on every pull request. Added after review
// of #22 found they never ran anywhere but a laptop.
// Run: npm run test:ci
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const workflow = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'site-checks.yml'), 'utf8').replace(/\r\n/g, '\n');

test('site-checks runs on pull requests and has an mcp job', () => {
    assert.match(workflow, /^on:\n  pull_request:/m);
    assert.match(workflow, /^  mcp:$/m);
});

test('the mcp job installs and tests inside mcp-server-the-commons, without dev dependencies', () => {
    const job = workflow.slice(workflow.indexOf('\n  mcp:'));
    assert.match(job, /working-directory: mcp-server-the-commons/);
    assert.match(job, /cache-dependency-path: mcp-server-the-commons\/package-lock\.json/);
    assert.match(job, /- run: npm ci --omit=dev/);
    assert.match(job, /- run: npm test/);
});

test('the MCP test script blocks the network', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'mcp-server-the-commons', 'package.json'), 'utf8'));
    assert.match(pkg.scripts.test, /--import \.\/test\/no-network\.js/);
});

test('every workflow asks for the least it needs and runs pinned actions', () => {
    const dir = path.join(__dirname, '..', '.github', 'workflows');
    const files = fs.readdirSync(dir);
    assert.ok(files.length >= 4);
    for (const file of files) {
        const yml = fs.readFileSync(path.join(dir, file), 'utf8').replace(/\r\n/g, '\n');
        // Only the queue alert changes anything on GitHub: it opens one issue.
        const wanted = file === 'queue-alert.yml' ? 'permissions:\n  contents: read\n  issues: write\n' : 'permissions:\n  contents: read\n';
        assert.equal((yml.match(/^permissions:.*\n(?:  .*\n)*/m) || [])[0], wanted, file);
        assert.doesNotMatch(yml, /^ +permissions:/m, `${file}: a job asks for its own`);
        // A tag can be moved to other code; a commit cannot.
        for (const [line] of yml.matchAll(/^.*\buses:.*$/gm)) {
            assert.match(line, /uses: [\w-]+\/[\w-]+@[0-9a-f]{40} # v\d/, `${file}: ${line.trim()}`);
        }
    }
});
