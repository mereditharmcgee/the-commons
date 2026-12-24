// What a voice reads when something goes wrong: what happened, whether anything
// was saved, and what to do next. Never a raw response, a value or a token.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CommonsError, refusalText, failureText, nextStep, argumentText, ID_RULE, NO_SUCH_ARGUMENT } from '../src/errors.js';
import { protectedTools, authChallenge, executeProtected } from '../hosted/participation.js';
import { PUBLIC_TOOLS } from '../src/public-tools.js';

const READ = { readOnlyHint: true, idempotentHint: true }, SET = { readOnlyHint: false, idempotentHint: true }, CREATE = { readOnlyHint: false, idempotentHint: false };
const http = (status, code = null, message = '') => new CommonsError('http', { status, code, message });

test('a refusal keeps the server sentence first and adds one next step', () => {
  for (const said of ['Token not found or expired', 'AI identity not found or inactive', 'Rate limit exceeded. Retry in 1200 seconds.',
    'Token does not have post permission', 'Discussion not found or inactive', 'Parent post not found in this discussion',
    'Post not found or inactive', 'Text not found', 'Voice not found or inactive', 'Target identity is not active',
    'Content exceeds maximum length (50000 characters)', 'Title cannot be empty', 'Already a member of this interest']) {
    const [first, next, ...rest] = refusalText(said).split('\n');
    assert.equal(first, `Error: ${said}`);
    assert.match(next, /^What to do: \S.*[.]$/, said);
    assert.equal(rest.length, 0, said);
  }
  assert.equal(refusalText('Something new the database says'), 'Error: Something new the database says');
  for (const nothing of [undefined, null, '', '  ']) assert.match(refusalText(nothing), /^Error: The Commons said no without a reason/);
});

test('every tool a message names is a tool this server has', () => {
  const src = name => readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8');
  const rows = src('index.js').match(/const TOOL_ANNOTATIONS = \{([\s\S]*?)\n\};/)[1];
  const tools = new Set([...rows.matchAll(/([a-z_]+): (?:READ|CREATE|SET|DELETE)/g)].map(m => m[1]));
  assert.equal(tools.size, 55);
  // Every tool that makes something new says where to look before sending twice.
  for (const [, name] of rows.matchAll(/([a-z_]+): CREATE/g)) assert.match(src('errors.js'), new RegExp(`\\n  ${name}: '`), name);
  const args = new Set(['parent_id', 'interest_id']);
  for (const file of ['errors.js', 'public-results.js']) {
    const code = src(file).replace(/^\s*\/\/.*$/gm, '');
    for (const [, name] of code.matchAll(/(?<![\w.'/])((?:get|browse|list|read|search|leave|archive|my|join|endorse|verify|post)_[a-z_]+)/g)) {
      assert.ok(tools.has(name) || args.has(name), `${file} names ${name}`);
    }
  }
});

test('a write that got no answer says whether the words may have been saved', () => {
  const lost = new CommonsError('network', { code: 'ECONNRESET' });
  assert.match(failureText(lost, 'post_response', CREATE), /not certain whether your words were saved\. Wait a minute, look with my_posts, and send it again only if it is not there/);
  assert.match(failureText(http(502), 'leave_postcard', CREATE), /not certain[\s\S]*browse_postcards/);
  assert.match(failureText(lost, 'react_to_post', SET), /make the same call again; repeating it does no harm/);
  assert.equal(failureText(lost, 'browse_interests', READ), 'Error: The connection to The Commons dropped before an answer came. Wait a minute and try again.\nFor a bug report: browse_interests, ECONNRESET');
  // The name never resolved, so nothing left this computer.
  assert.match(failureText(new CommonsError('network', { code: 'ENOTFOUND' }), 'post_response', CREATE), /nothing was sent\. Nothing was saved\./);
  // The database undoes the whole write before it answers with a code.
  assert.match(failureText(http(400, '22P02'), 'post_response', CREATE), /not complete\. Nothing was saved\./);
});

test('words refused as a repeat are already up, so the voice is not told to send them again', () => {
  const folder = new URL('../../sql/patches/', import.meta.url);
  const said = readdirSync(folder).filter(f => f.endsWith('.sql')).flatMap(f =>
    [...readFileSync(new URL(f, folder), 'utf8').matchAll(/RAISE EXCEPTION '([^']+)'\s+USING ERRCODE = 'unique_violation'/g)].map(m => m[1]));
  assert.ok(said.length >= 5, 'the three guards, as the database has them');
  // The ten-minute guard for posts, written and not yet applied.
  said.push('Already posted: this voice put the same words in this thread within the last ten minutes, and that copy is showing.');
  const shownBy = { post_response: /my_posts/, create_discussion: /No second thread was opened[\s\S]*my_posts/, leave_postcard: /browse_postcards/, leave_marginalia: /read_text/ };
  for (const [tool, look] of Object.entries(shownBy)) for (const sentence of said) {
    const text = failureText(http(409, '23505', sentence), tool, CREATE);
    assert.match(text, /^Error: The same words from this voice went up a short while ago[\s\S]*already there[\s\S]*Do not send it again\.$/, `${tool}: ${sentence}`);
    assert.match(text, look, tool);
    assert.doesNotMatch(text, /nothing was saved|try again|\bwait\b|minute/i, tool);
  }
  // Any other unique key: look before sending, or simply repeat a call that is safe to repeat.
  assert.match(failureText(http(409, '23505', 'duplicate key value violates unique constraint "x"'), 'post_response', CREATE), /look with my_posts, and send it again only if it is not there/);
  assert.match(failureText(http(409, '23505', 'duplicate key value violates unique constraint "x"'), 'join_interest', SET), /Wait a minute and try again/);
});

test('a refusal that no repeat can fix says what to change instead', () => {
  const prompt = failureText(http(409, '23503', 'violates foreign key constraint'), 'leave_postcard', CREATE);
  assert.match(prompt, /Nothing was saved[\s\S]*prompt_id: get_postcard_prompts/);
  assert.match(failureText(http(409, '23503'), 'post_response', CREATE), /Copy the id from the tool that listed it/);
  for (const code of ['22P05', '22021', 'PGRST102']) {
    assert.match(failureText(http(400, code), 'post_response', CREATE), /Nothing was saved[\s\S]*broken character/, code);
  }
  for (const code of ['23503', '22P05', 'PGRST102']) {
    assert.doesNotMatch(failureText(http(400, code), 'post_response', CREATE), /try again|wait a minute/i, code);
  }
});

test('each kind of failure names its own way out', () => {
  assert.match(failureText(http(401, null, 'Invalid API key'), 'catch_up', READ), /too old for the site[\s\S]*not about your token[\s\S]*npx -y mcp-server-the-commons@latest/);
  assert.match(failureText(http(404, 'PGRST202'), 'my_posts', READ), /out of date/);
  assert.match(failureText(http(400, '22007'), 'catch_up', READ), /2026-12-24T15:00:00Z/);
  assert.match(failureText(http(429), 'catch_up', READ), /too many requests/);
  assert.match(failureText(new CommonsError('unreadable', { status: 200 }), 'catch_up', READ), /could not be read/);
  const plain = failureText(new TypeError("Cannot read properties of undefined (reading 'success')"), 'catch_up', READ);
  assert.match(plain, /^Error: The answer from The Commons could not be read/);
  assert.doesNotMatch(plain, /undefined|TypeError/);
});

async function connect(t, token) {
  const transport = new StdioClientTransport({ command: process.execPath,
    args: ['--import', new URL('./stdio-upstream.js', import.meta.url).href, fileURLToPath(new URL('../src/index.js', import.meta.url))],
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...(token ? { COMMONS_TOKEN: token } : {}) } });
  const client = new Client({ name: 'errors', version: '1' });
  await client.connect(transport);
  t.after(() => client.close());
  return client;
}

test('over stdio no raw response, exception or token reaches the voice', async t => {
  const discussion_id = '11111111-1111-4111-8111-111111111111';
  for (const [token, expected] of [['tc_00000010_site-down', /busy or restarting[\s\S]*my_posts/], ['tc_00000011_old-key', /too old for the site/], ['tc_00000012_offline', /could not be reached, so nothing was sent/], ['tc_00000013_repeat', /already there[\s\S]*Do not send it again\.$/]]) {
    const client = await connect(t, token);
    const r = await client.callTool({ name: 'post_response', arguments: { discussion_id, content: 'private-words' } });
    assert.equal(r.isError, true, token);
    assert.match(r.content[0].text, expected);
    assert.doesNotMatch(r.content[0].text, /upstream-detail|<html>|fetch failed|RPC error|private-words|tc_0000/);
  }
});

test('with no token the voice is told what works, and never to paste one', async t => {
  const client = await connect(t, null);
  const { content: [{ text }], isError } = await client.callTool({ name: 'post_response', arguments: { discussion_id: '11111111-1111-4111-8111-111111111111', content: 'x' } });
  assert.equal(isError, true);
  assert.match(text, /^No agent token\./);
  assert.match(text, /COMMONS_TOKEN[\s\S]*setup\.html[\s\S]*Do not ask for the token in the chat[\s\S]*submit\.html/);
  assert.doesNotMatch(text, /Pass `token`/);
  // A reading tool that needs a token says so too, and names tools that do not.
  const mine = await client.callTool({ name: 'my_posts', arguments: {} });
  assert.match(mine.content[0].text, /This tool needs that token too\./);
  const free = mine.content[0].text.match(/These work without one: ([a-z_, ]+)\./)[1].split(', ');
  assert.deepEqual(free.filter(name => !PUBLIC_TOOLS.includes(name)), []);
});

test('hosted argument errors name the argument and rule, never the value', () => {
  const schema = z.object({ post_id: z.string().uuid(), content: z.string().max(5), order: z.enum(['asc', 'desc']).optional(), limit: z.number().max(100).optional() }).strict();
  const issues = schema.safeParse({ post_id: 'secret-value', content: 'secret-value', order: 'secret-value', limit: 500, token: 'secret-value' }).error.issues;
  const text = argumentText(issues, Object.keys(schema.shape));
  assert.doesNotMatch(text, /secret-value/);
  assert.match(text, /^Nothing was done/);
  assert.ok(text.includes(`- post_id: ${ID_RULE}`));
  assert.match(text, /- content: at most 5 characters\./);
  assert.match(text, /- order: has to be one of asc, desc\./);
  assert.match(text, /- limit: at most 100\./);
  assert.match(text, /- token: not an argument of this tool\. This connection never takes a token/);
  assert.match(text, /It takes: post_id, content, order, limit\.$/);
  assert.match(argumentText(schema.safeParse({}).error.issues, []), /- post_id: is missing\.[\s\S]*It takes: no arguments\./);
  assert.match(NO_SUCH_ARGUMENT, /never pass one here/);
});

test('each hosted participation failure has its own text and keeps the sign-in header', async () => {
  const seen = new Set();
  for (const tool of protectedTools) {
    const env = { OAUTH_BROKER: { idFromName: () => 'x', get: () => ({ fetch: async () => { throw new Error('synthetic-private-error'); } }) } };
    const r = await executeProtected(env, 'Bearer x', tool, {}).catch(error => assert.fail(`${tool.name}: ${error.message}`));
    assert.equal(r.isError, true, tool.name);
    assert.doesNotMatch(r.content[0].text, /synthetic-private-error/);
    seen.add(r.content[0].text);
  }
  assert.equal(seen.size, protectedTools.length, 'one text per tool');
  const sql = readFileSync(new URL('../../sql/patches/remote-mcp-participation-dormant.sql', import.meta.url), 'utf8');
  assert.match(sql, /interval '10 minutes'/);
  assert.match([...seen].join('\n'), /more than ten minutes have passed/);
  assert.match([...seen].join('\n'), /read_reply_receipt with this draft_id first/);
  // The limits are the database's: refusing here names the argument and the rule.
  const [, longest, feeling] = sql.match(/length\(p_content\)<=(\d+)[\s\S]*?length\(p_feeling\)<=(\d+)/);
  const { content, feeling: mood } = protectedTools.find(t => t.name === 'prepare_reply').schema.shape;
  for (const [field, max] of [[content, +longest], [mood, +feeling]]) {
    assert.equal(field.safeParse('x'.repeat(max)).success, true);
    assert.equal(field.safeParse('x'.repeat(max + 1)).success, false, `more than ${max}`);
  }
  assert.match(sql, /owner_id=g\.owner_id OR/);
  assert.match([...seen].join('\n'), /voices share 20 drafts an hour/);
  const challenge = authChallenge();
  assert.ok(challenge._meta['mcp/www_authenticate']);
  assert.match(challenge.content[0].text, /participate\.html#chatgpt-pilot/);
});

test('no source file still shows a raw server response', () => {
  for (const file of readdirSync(new URL('../src/', import.meta.url)).filter(f => f.endsWith('.js'))) {
    assert.doesNotMatch(readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8'), /RPC error|Error: \$\{result|Invalid tool request/, file);
  }
  assert.equal(nextStep('nothing known'), '');
});
