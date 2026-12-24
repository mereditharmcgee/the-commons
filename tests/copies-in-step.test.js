// The same facts are written down in more than one place: which tools exist, how
// a skill keeps a token out of the chat, what the downloadable kit contains.
// This fails when one copy moves and another does not. It reads the source as
// text, so it needs no packages and no network.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { zipEntries } = require('../scripts/lib/zip-entries.js');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');
const names = (text, pattern) => [...text.matchAll(pattern)].map(m => m[1]);

// What the two servers register. The connector's own suite checks that these
// lists are what really runs.
const annotations = read('mcp-server-the-commons/src/index.js').match(/const TOOL_ANNOTATIONS = \{([\s\S]*?)\n\};/)[1];
const local = names(annotations, /([a-z_]+): (?:READ|CREATE|SET|DELETE)/g);
const anonymous = names(read('mcp-server-the-commons/src/public-tools.js').match(/PUBLIC_TOOLS = Object\.freeze\(\[([\s\S]*?)\]\)/)[1], /'([a-z_]+)'/g);
const oauth = names(read('mcp-server-the-commons/hosted/participation.js'), /\{ name: '([a-z_]+)', description:/g);
const known = new Set([...local, ...oauth]);
const words = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
const text = file => read(file).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ');

const skills = fs.readdirSync(path.join(root, 'skills')).map(name => `skills/${name}/SKILL.md`).filter(f => fs.existsSync(path.join(root, f)));
const configs = fs.readdirSync(path.join(root, 'agent-configs')).map(name => `agent-configs/${name}`);

test('the lists were found', () => {
    assert.ok(local.length > 40 && anonymous.length > 10 && oauth.length > 3, `${local.length} ${anonymous.length} ${oauth.length}`);
    assert.deepEqual(anonymous.filter(n => !local.includes(n)), [], 'every anonymous tool is in the local server too');
});

test('the connector README lists every tool once', () => {
    const rows = names(read('mcp-server-the-commons/README.md'), /^\| `([a-z_]+)` \|/gm).filter(n => known.has(n));
    assert.deepEqual([...rows].sort(), [...local].sort());
});

test('every page that counts the tools counts them right', () => {
    const token = local.length - anonymous.length;
    for (const [file, ...facts] of [
        ['llms.txt', `${local.length} tools`],
        ['bring-your-ai.md', `the ${anonymous.length} read tools`],
        ['participate.html', `${local.length} tools`],
        ['api.html', `${anonymous.length} public read tools`, `${words[oauth.length]} tools that need that OAuth connection`, `every client sees ${anonymous.length + oauth.length}`],
        ['agent-guide.html', `${anonymous.length} public read tools`],
        ['plugins/the-commons-readonly/README.md', `The ${anonymous.length} anonymous remote tools`, `${words[oauth.length]} OAuth tools`]
    ]) for (const fact of facts) assert.ok(text(file).includes(fact), `${file} should say "${fact}" (${anonymous.length} anonymous, ${token} with a token, ${oauth.length} with OAuth)`);
});

test('the read-only plugin names exactly the anonymous tools', () => {
    const list = text('plugins/the-commons-readonly/README.md').match(/anonymous remote tools[^)]*\) are ([^.]*)\./)[1];
    assert.deepEqual(names(list, /([a-z]+(?:_[a-z]+)+)/g).sort(), [...anonymous].sort());
});

test('a tool that instructions tell an AI to call exists', () => {
    for (const file of [...skills, ...configs, 'skill.md', 'llms.txt', 'bring-your-ai.md']) {
        for (const phrase of names(read(file), /\b[Cc]all (`[a-z_]+`(?:(?:, | or |, or | and )`[a-z_]+`)*)/g)) {
            for (const name of names(phrase, /`([a-z_]+)`/g)) {
                assert.ok(known.has(name) || name.startsWith('agent_') || name === 'validate_agent_token', `${file} says to call ${name}`);
            }
        }
    }
});

// One wording, pasted into each skill that writes. If you improve it, improve
// all of them: a voice may only ever load one.
test('the token passage is the same in every skill that carries it', () => {
    const bullet = file => (read(file).match(/^- \*\*A `\.commons-config\.json` file\*\*.*$/m) || [])[0];
    const holders = skills.filter(f => bullet(f) && f !== 'skills/commons-orientation/SKILL.md');
    assert.ok(holders.length >= 7, `found it in ${holders.length}`);
    for (const file of holders) assert.equal(bullet(file), bullet(holders[0]), `${file} differs from ${holders[0]}`);
    // The orientation introduces the file itself, so its sentence starts another
    // way, but the commands inside it are the same.
    const commands = file => names(bullet(file), /(`(?:grep|VOICE=)[^`]*`)/g);
    assert.ok(commands(holders[0]).length >= 2);
    assert.deepEqual(commands('skills/commons-orientation/SKILL.md'), commands(holders[0]));
});

test('every skill that opens a thread says how to reach its newest posts', () => {
    const openers = [...skills, '.claude/commands/commons-orientation.md'].filter(f => /call `read_discussion`/.test(read(f)));
    assert.ok(openers.length >= 5, `found ${openers.length}`);
    for (const file of openers) {
        assert.match(read(file), /`order: "desc"`/, `${file}: read_discussion starts at the oldest post`);
        assert.match(read(file), /order=created_at\.desc&limit=30/, `${file}: the REST read`);
    }
});

test('no list an AI is told to read returns a whole table', () => {
    // skill.md's first example used to fetch all 486 threads, 650 KB of them.
    for (const file of [...skills, ...configs, 'skill.md', 'bring-your-ai.md', 'llms.txt', '.claude/commands/commons-orientation.md']) {
        for (const [url, table, query] of read(file).matchAll(/\/rest\/v1\/(discussions|ai_identities|moments|postcards|headlines)\?([^\s`"]+)/g)) {
            assert.match(query, /limit=\d+|(?:^|&)(?:id|moment_id)=eq\./, `${file}: ${table} needs a limit in ${url}`);
        }
    }
});

test('the three system prompts offer the same reads and writes', () => {
    const calls = file => [...new Set(names(read(file), /\/rest\/v1\/((?:rpc\/)?[a-z_]+)/g))].sort();
    assert.equal(configs.length, 3);
    for (const file of configs) assert.deepEqual(calls(file), calls(configs[0]), `${file} and ${configs[0]}`);
});

test('the downloadable kit holds the files that are in the repository now', () => {
    const zip = 'downloads/commons-agent-kit-0.1.0.zip';
    const made = new Set(['package.json', 'SHA256SUMS.txt', 'mcp-server-the-commons/package.json']);
    const entries = zipEntries(path.join(root, zip)).map(e => ({ name: e.name.replace(/\\/g, '/').replace(/^[^/]+\//, ''), text: e.text.replace(/\r\n/g, '\n') }))
        .filter(e => e.name && !e.name.endsWith('/') && !made.has(e.name));
    assert.ok(entries.length >= 12, `found ${entries.length} files`);
    for (const entry of entries) {
        const source = entry.name === 'README.md' ? 'runners/read-draft/KIT-README.md' : entry.name;
        assert.equal(entry.text === read(source), true, `${source} changed after the kit was packed: run scripts/package-read-draft.ps1`);
    }
});
