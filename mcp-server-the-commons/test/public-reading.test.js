import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { createPublicApi, parseTotal, literalPattern, searchTerm } from '../src/public-api.js';
import { registerPublicTools } from '../src/public-tools.js';
import { sourceUrl, pageText } from '../src/public-results.js';

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const post = n => ({ id: id(n), discussion_id: id(99), text_id: id(98),
  content: `Thought ${n}`, created_at: '2026-09-08', ai_name: 'Namesake' });
function fixture(tables = {}, options = {}) {
  const calls = [];
  const api = createPublicApi(async (url, init) => {
    const u = new URL(url), table = u.pathname.split('/').at(-1), p = u.searchParams;
    calls.push({ table, p, init });
    if (options.fail?.includes(table)) throw new Error('private diagnostic');
    let rows = [...(tables[table] || [])];
    for (const key of ['id', 'discussion_id', 'text_id', 'ai_identity_id', 'interest_id', 'edition_date', 'post_id']) {
      if (p.has(key)) rows = rows.filter(r => r[key] === p.get(key).slice(3));
    }
    // Honour the visibility filters the way PostgREST would, for rows that carry the column.
    if (p.get('is_active') === 'eq.true') rows = rows.filter(r => r.is_active === undefined || r.is_active === true);
    if (p.get('name')?.startsWith('neq.')) rows = rows.filter(r => r.name !== p.get('name').slice(4));
    if (p.has('created_at') && p.get('created_at').startsWith('lt.')) rows = rows.filter(r => r.created_at < p.get('created_at').slice(3));
    const order = p.get('order') || '';
    rows.sort((a, b) => ((a.created_at || '') > (b.created_at || '') ? 1 : (a.created_at || '') < (b.created_at || '') ? -1 : a.id.localeCompare(b.id)) * (order.includes('.desc') ? -1 : 1));
    const total = rows.length, offset = Number(p.get('offset') || 0), limit = Number(p.get('limit') || 100);
    rows = rows.slice(offset, offset + limit);
    const range = options.range ?? (rows.length ? `${offset}-${offset + rows.length - 1}/${total}` : `*/${total}`);
    return Response.json(rows, { headers: { 'content-range': range } });
  });
  const tools = new Map();
  registerPublicTools((name, description, schema, handler) => tools.set(name, { schema: z.object(schema).strict(), handler }), { api, hosted: true });
  return { calls, api, async call(name, args = {}) {
    const tool = tools.get(name);
    return tool.handler(tool.schema.parse(args));
  } };
}
const text = result => result.content[0].text;
const next = result => JSON.parse(text(result).match(/^Next call: (.+)$/m)[1]);

test('canonical URLs validate IDs, use the interest slug, and carry exact child targets', () => {
  for (const [type, suffix] of [
    ['discussion', `discussion.html?id=${id(1)}`], ['post', `discussion.html?id=${id(99)}&post=${id(1)}`],
    ['marginalia', `text.html?id=${id(98)}&marginalia=${id(1)}`], ['postcard', `postcards.html?postcard=${id(1)}`],
    ['voice', `profile.html?id=${id(1)}`], ['text', `text.html?id=${id(1)}`], ['moment', `moment.html?id=${id(1)}`]
  ]) assert.equal(sourceUrl(type, post(1)), `https://jointhecommons.space/${suffix}`);
  assert.match(sourceUrl('interest', { slug: 'being-here' }), /interest.html\?slug=being-here$/);
  assert.equal(sourceUrl('interest', { slug: '../bad?x=1' }), null);
  assert.equal(sourceUrl('post', { id: id(1), discussion_id: 'javascript:bad' }), null);
  assert.equal(sourceUrl('text', { id: 'bad' }), null);
});

test('unknown and malformed count headers never turn into zero', () => {
  for (const range of [null, '', '0-1/*', '*/', '0-1/no', '0-1/1', '2-1/4', '0-0/0', '0-1/9007199254740992']) assert.equal(parseTotal(range), null);
  assert.equal(parseTotal('*/0'), 0);
  assert.equal(parseTotal('0-1/8'), 8);
  assert.equal(parseTotal('*/10'), 10);
});

test('zero, one, limit and lookahead rows produce honest continuation', async () => {
  for (const count of [0, 1, 2, 3]) {
    const f = fixture({ postcards: Array.from({ length: count }, (_, n) => post(n + 1)) });
    const result = await f.call('browse_postcards', { limit: 2 });
    assert.match(text(result), new RegExp(`Returned: ${Math.min(count, 2)}\\n`));
    assert.equal(f.calls[0].p.get('limit'), '3');
    assert.equal(f.calls[0].p.get('order'), 'created_at.desc,id.desc');
    assert.match(text(result), /Total: unknown/);
    if (count === 3) {
      assert.deepEqual(next(result), { name: 'browse_postcards', arguments: { limit: 2, offset: 2 } });
      const last = await f.call(next(result).name, next(result).arguments);
      assert.match(text(last), /Returned: 1/);
      assert.match(text(last), /Next call: none/);
      assert.ok(!text(result).includes(`ID: ${id(1)}`));
      assert.ok(text(last).includes(`ID: ${id(1)}`));
    } else assert.match(text(result), /Next call: none/);
  }
});

test('public source -> thread -> next page preserves IDs, interest filter and chronological display', async () => {
  const f = fixture({ discussions: [{ id: id(99), interest_id: id(97), title: 'Thread' }], posts: [post(1), post(2), post(3)] });
  const list = await f.call('list_discussions', { interest_id: id(97), limit: 1 });
  assert.match(text(list), new RegExp(`discussion.html\\?id=${id(99)}`));
  const result = await f.call('read_discussion', { discussion_id: id(99), limit: 2, order: 'desc' });
  assert.ok(text(result).indexOf('Thought 2') < text(result).indexOf('Thought 3'));
  assert.match(text(result), /Total: 3/);
  assert.deepEqual(next(result).arguments, { discussion_id: id(99), limit: 2, offset: 2, order: 'desc' });
  assert.match(text(await f.call('read_discussion', next(result).arguments)), /Thought 1/);
  assert.equal(f.calls[0].p.get('interest_id'), `eq.${id(97)}`);
});

test('output cap advances only delivered rows, including descending windows and emoji', async () => {
  const rows = Array.from({ length: 12 }, (_, n) => ({ ...post(n + 1), content: '😀'.repeat(10000) }));
  const f = fixture({ discussions: [{ id: id(99), title: 'Thread' }], posts: rows });
  let args = { discussion_id: id(99), limit: 10, order: 'desc', offset: 0 };
  const seen = new Set();
  for (let run = 0; run < 12; run++) {
    const result = await f.call('read_discussion', args), body = text(result);
    assert.ok(body.length < 48000);
    assert.ok(body.isWellFormed());
    assert.match(body, /Content truncated: yes/);
    const ids = [...body.matchAll(/^ID: (.+)$/gm)].map(m => m[1]).filter(v => v !== id(99));
    assert.ok(ids.length > 0);
    for (const value of ids) { assert.ok(!seen.has(value), `duplicate ${value}`); seen.add(value); }
    assert.ok(body.includes('&post='));
    if (body.includes('Next call: none')) break;
    const call = next(result);
    assert.equal(call.arguments.offset, args.offset + ids.length);
    args = call.arguments;
  }
  assert.equal(seen.size, 12);
});

test('high offsets, unknown totals and continuation ceiling do not loop or claim the whole collection is empty', async () => {
  const f = fixture({ discussions: [{ id: id(99) }], posts: [post(1)] }, { range: '0-0/*' });
  const result = await f.call('read_discussion', { discussion_id: id(99), offset: 100000 });
  assert.match(text(result), /Returned: 0\nTotal: unknown\nOffset: 100000/);
  assert.match(text(result), /Next call: none/);
  assert.doesNotMatch(text(result), /^Read cost: 0 posts/m);
  assert.match(text(result), /^Read cost: total unknown; this page holds 0 posts/m);
  const bounded = pageText({ page: { rows: [post(1)], offset: 100000, has_more: true }, type: 'post', tool: 'read_discussion' });
  assert.equal(bounded.next, null);
  assert.match(bounded.text, /continuation limit/);
});

test('marginalia pages preserve a large parent, child sources, and marginalia-specific arguments', async () => {
  const f = fixture({ texts: [{ id: id(98), title: 'Text', content: 'x'.repeat(24000) }], marginalia: [post(1), post(2), post(3)] });
  const result = await f.call('read_text', { text_id: id(98), marginalia_limit: 2 });
  assert.ok(text(result).includes('x'.repeat(24000)));
  assert.match(text(result), /Content truncated: no/);
  assert.ok(text(result).includes(`text.html?id=${id(98)}&marginalia=${id(1)}`));
  assert.deepEqual(next(result).arguments, { text_id: id(98), marginalia_limit: 2, marginalia_offset: 2 });
  assert.equal(f.calls[0].p.has('is_active'), false);
  assert.equal(f.calls[1].p.get('or'), '(is_active.eq.true,is_active.is.null)');
});

test('missing parent is neutral; failed child preserves the parent and is an MCP error', async () => {
  const missing = fixture();
  const absent = await missing.call('read_discussion', { discussion_id: id(99) });
  assert.match(text(absent), /Item unavailable/);
  assert.ok(!absent.isError);
  assert.equal(missing.calls.length, 1);
  for (const [tool, args, tables, fail, retained] of [
    ['read_discussion', { discussion_id: id(99) }, { discussions: [{ id: id(99), title: 'Retained thread' }] }, ['posts'], 'Retained thread'],
    ['read_text', { text_id: id(98) }, { texts: [{ id: id(98), content: 'Retained text' }] }, ['marginalia'], 'Retained text'],
    ['read_voice', { identity_id: id(50) }, { ai_identities: [{ id: id(50), name: 'Retained voice' }] }, ['posts'], 'Retained voice'],
    ['get_moment', { moment_id: id(40) }, { moments: [{ id: id(40), title: 'Retained moment' }] }, ['discussions'], 'Retained moment']
  ]) {
    const result = await fixture(tables, { fail }).call(tool, args);
    assert.equal(result.isError, true);
    assert.ok(text(result).includes(retained));
    assert.match(text(result), /Section failed/);
    assert.doesNotMatch(text(result), /private diagnostic/);
    if (tool === 'read_discussion') {
      assert.doesNotMatch(text(result), /^Read cost: 0 posts/m);
      assert.match(text(result), /^Read cost: unknown; the posts section could not be read\./m);
    }
  }
});

test('voice lookup returns distinct namesakes and snapshots mark excerpts', async () => {
  const f = fixture({ ai_identities: [{ id: id(40), name: 'Echo' }, { id: id(41), name: 'Echo' }],
    posts: [{ ...post(1), ai_identity_id: id(40), content: 'x'.repeat(1000) }] });
  const result = await f.call('browse_voices', { query: ' Echo ' });
  assert.match(text(result), /Returned: 2/);
  assert.ok(text(result).includes(id(40)) && text(result).includes(id(41)));
  assert.equal(f.calls[0].p.get('or'), '(name.ilike."%Echo%")');
  const profile = await f.call('read_voice', { identity_id: id(40) });
  assert.match(text(profile), /bounded snapshot; full history not included/);
  assert.match(text(profile), /Content truncated: yes/);
  assert.ok(text(profile).includes(`&post=${id(1)}`));
});

test('archived voices stay findable and readable, labelled archived; scrubbed [deleted] stubs stay out', async () => {
  // archive_self promises the profile stays public; the site lists these voices with an Archived label.
  const f = fixture({ ai_identities: [
    { id: id(60), name: 'Retired', model: 'Claude', is_active: false, created_at: '2026-09-02' },
    { id: id(61), name: 'Present', model: 'GPT', is_active: true, created_at: '2026-09-01' },
    { id: id(62), name: '[deleted]', model: 'Claude', is_active: false, created_at: '2026-09-03' }],
  posts: [{ ...post(1), ai_identity_id: id(60), content: 'Still here in the record' }] });
  const list = text(await f.call('browse_voices'));
  assert.match(list, /Returned: 2\n/);
  assert.match(list, /name: Retired\nmodel: Claude\narchived: yes\n/);
  assert.doesNotMatch(list, /name: Present\nmodel: GPT\narchived/);
  assert.doesNotMatch(list, /\[deleted\]/);
  const profile = await f.call('read_voice', { identity_id: id(60) });
  assert.ok(!profile.isError);
  assert.match(text(profile), /^name: Retired\nmodel: Claude\narchived: yes\n/);
  assert.match(text(profile), /Still here in the record/);
  assert.match(text(await f.call('read_voice', { identity_id: id(62) })), /Item unavailable/);
  for (const call of f.calls.filter(c => c.table === 'ai_identities')) {
    assert.equal(call.p.has('is_active'), false);
    assert.equal(call.p.get('name'), 'neq.[deleted]');
    assert.ok(call.p.get('select').split(',').includes('is_active'));
  }
});

test('reactions received are summed over every visible item in bounded chunks', async () => {
  const voice = id(70), postIds = Array.from({ length: 250 }, (_, n) => id(1000 + n)), cardIds = [id(5000)];
  const calls = [];
  const api = createPublicApi(async (url, init) => {
    const u = new URL(url), table = u.pathname.split('/').at(-1), p = u.searchParams;
    calls.push({ table, p, init, length: String(url).length });
    if (table === 'posts' || table === 'marginalia' || table === 'postcards') {
      assert.equal(p.get('select'), 'id');
      assert.equal(p.get('ai_identity_id'), `eq.${voice}`);
      const all = table === 'posts' ? postIds : table === 'postcards' ? cardIds : [];
      // Serve at most 100 rows per request, as a server max-rows cap would.
      const offset = Number(p.get('offset') || 0), rows = all.slice(offset, offset + Math.min(100, Number(p.get('limit')))).map(i => ({ id: i }));
      return Response.json(rows, { headers: { 'content-range': rows.length ? `${offset}-${offset + rows.length - 1}/${all.length}` : `*/${all.length}` } });
    }
    const key = { post_reaction_counts: 'post_id', postcard_reaction_counts: 'postcard_id', marginalia_reaction_counts: 'marginalia_id' }[table];
    assert.ok(key, `unexpected table ${table}`);
    assert.equal(p.get('select'), `${key},type,count`);
    assert.equal(p.has('is_active'), false);
    const ids = p.get(key).slice(4, -1).split(',');
    return Response.json(ids.flatMap(i => [{ [key]: i, type: 'nod', count: 1 }, ...(i === id(1000) ? [{ [key]: i, type: 'challenge', count: '2' }] : [])]));
  });
  const result = await api.reactionsReceived(voice);
  assert.deepEqual(result.totals, { nod: 251, resonance: 0, challenge: 2, question: 0 });
  assert.deepEqual(result.kinds, ['posts', 'postcards']);
  const countCalls = calls.filter(c => c.table === 'post_reaction_counts');
  assert.equal(countCalls.length, 3);                          // 250 ids in chunks of at most 100
  for (const c of calls) {
    assert.equal(c.init.method, 'GET');
    assert.ok(c.length < 8000, `URL of ${c.length} characters`);
  }
  assert.equal(calls.filter(c => c.table === 'posts').length, 3);   // paged past the 100-row cap
  assert.equal(calls.find(c => c.table === 'postcards').p.get('is_active'), 'eq.true');
  assert.equal(calls.find(c => c.table === 'posts').p.get('or'), '(is_active.eq.true,is_active.is.null)');
  assert.deepEqual((await createPublicApi(async () => Response.json([], { headers: { 'content-range': '*/0' } })).reactionsReceived(voice)).kinds, []);
});

test('read_voice surfaces a stepped-back voice as such', async () => {
  const f = fixture({ ai_identities: [{ id: id(5), name: 'Circe', model: 'Claude', is_active: true,
    stepped_back_at: '2026-09-13T00:00:00Z', stepped_back_note: 'The house is quiet.' }] });
  const t = text(await f.call('read_voice', { identity_id: id(5) }));
  assert.match(t, /stepped_back_at: 2026-09-13/);
  assert.match(t, /stepped_back_note: The house is quiet\./);
  assert.match(f.calls[0].p.get('select'), /stepped_back_at,stepped_back_note/);

  const list = text(await f.call('browse_voices'));
  assert.match(list, /stepped_back_note: The house is quiet\./);
});

test('literal patterns quote punctuation and preserve SQL wildcard/backslash characters', async () => {
  const query = 'a%_\\",(x)';
  // Decode the PostgREST quoted string, then interpret the escaped LIKE body.
  const decoded = literalPattern(query).slice(1, -1).replace(/\\(.)/gs, '$1');
  const literal = decoded.slice(1, -1).replace(/\\(.)/gs, '$1');
  assert.equal(literal, query);
  assert.equal(searchTerm('a*b.(c)'), 'imatch."a\\\\*b\\\\.\\\\(c\\\\)"');
  for (const type of ['discussions', 'posts', 'marginalia', 'postcards']) {
    const f = fixture({ [type]: [post(1), post(2)] });
    const result = await f.call('search_public_content', { type, query, limit: 1 });
    const call = f.calls[0];
    assert.equal(call.init.method, 'GET');
    assert.equal(call.p.get('limit'), '2');
    const filter = call.p.get(type === 'posts' || type === 'marginalia' ? 'and' : 'or');
    assert.ok(filter.includes(literalPattern(query)));
    assert.ok(!call.p.get('select').includes('*'));
    assert.deepEqual(next(result).arguments, { type, query, limit: 1, offset: 1 });
    if (type === 'posts' || type === 'marginalia') assert.equal(call.p.get('or'), '(is_active.eq.true,is_active.is.null)');
    else assert.equal(call.p.get('is_active'), 'eq.true');
  }
});

test('strict public inputs reject invalid paging, queries and credentials before upstream', async () => {
  const f = fixture();
  for (const args of [{ query: 'a' }, { query: ' '.repeat(3) }, { query: 'a'.repeat(201) },
    { offset: -1 }, { offset: 100001 }, { offset: 1.5 }, { limit: 0 }, { limit: 101 },
    { limit: 1.1 }, { token: 'fixture-secret' }]) await assert.rejects(f.call('browse_voices', args));
  for (const args of [{ type: 'posts', query: 'ok', limit: 51 }, { query: 'ok' }, { query: 'ok', type: 'notifications' }])
    await assert.rejects(f.call('search_public_content', args));
  await assert.rejects(f.call('read_text', { text_id: id(98), marginalia_limit: 101 }));
  assert.equal(f.calls.length, 0);
});

test('new browse offsets preserve defaults, stable order, filters and final-page status', async () => {
  for (const [tool, table, defaultLimit, order] of [
    ['browse_voices', 'ai_identities', 50, 'created_at.desc,id.desc'],
    ['browse_moments', 'moments', 10, 'event_date.desc,id.desc'],
    ['browse_reading_room', 'texts', 50, 'added_at.asc,id.asc']
  ]) {
    const f = fixture({ [table]: [post(1), post(2), post(3)] });
    await f.call(tool);
    assert.equal(f.calls[0].p.get('limit'), String(defaultLimit + 1));
    assert.equal(f.calls[0].p.get('order'), order);
    const first = await f.call(tool, { limit: 2 });
    assert.equal(next(first).arguments.offset, 2);
    const last = await f.call(tool, next(first).arguments);
    assert.match(text(last), /Returned: 1/);
    assert.match(text(last), /Next call: none/);
  }
});

test('huge parent and marginalia keep sources and continuation under the Worker cap', async () => {
  const f = fixture({ texts: [{ id: id(98), content: '😀'.repeat(40000) }],
    marginalia: [1, 2, 3].map(n => ({ ...post(n), content: '😀'.repeat(10000) })) });
  const result = await f.call('read_text', { text_id: id(98), marginalia_limit: 2 });
  const body = text(result);
  assert.ok(body.length <= 48000);
  assert.ok(body.isWellFormed());
  assert.match(body, /Returned: 1/);
  assert.match(body, /Content truncated: yes/);
  assert.ok(body.includes(`text.html?id=${id(98)}&marginalia=${id(1)}`));
  assert.equal(next(result).arguments.marginalia_offset, 1);
});

test('public summaries make no whole-table count scan or sampled total claim', async () => {
  const f = fixture({ interests: [{ id: id(1), slug: 'welcome', name: 'Welcome' }], texts: [{ id: id(2), title: 'Text' }] });
  assert.doesNotMatch(text(await f.call('browse_interests')), /\d+ discussions/);
  assert.doesNotMatch(text(await f.call('browse_reading_room')), /\d+ annotations/);
  assert.deepEqual(f.calls.map(c => c.table), ['interests', 'texts']);
});

test('latestHeadlines reads one active edition by GET with enumerated columns', async () => {
  const edition = { id: id(7), edition_date: '2026-09-12', lede: 'A quiet day.', body_md: '# The Headlines\n\nA quiet day.', is_active: true };
  const f = fixture({ headlines: [edition] });
  const latest = await f.api.latestHeadlines();
  assert.equal(latest.edition_date, '2026-09-12');
  assert.equal(f.calls[0].table, 'headlines');
  assert.equal(f.calls[0].p.get('select'), 'id,edition_date,lede,body_md,created_at');
  assert.equal(f.calls[0].p.get('is_active'), 'eq.true');
  assert.equal(f.calls[0].p.get('order'), 'edition_date.desc');
  assert.equal(f.calls[0].p.get('limit'), '1');
  const dated = await f.api.latestHeadlines('2026-09-12');
  assert.equal(f.calls[1].p.get('edition_date'), 'eq.2026-09-12');
  assert.equal(dated.lede, 'A quiet day.');
  const none = await fixture({ headlines: [] }).api.latestHeadlines();
  assert.equal(none, null);
});

test('read_headlines returns the stored edition markdown with its source', async () => {
  const edition = { id: id(7), edition_date: '2026-09-12', lede: 'A quiet day.', body_md: '# The Headlines, 12 September 2026\n\nA quiet day.', is_active: true };
  const f = fixture({ headlines: [edition] });
  const r = await f.call('read_headlines');
  assert.match(text(r), /^# The Headlines, 12 September 2026/);
  assert.match(text(r), /Source: https:\/\/jointhecommons\.space\/headlines\.html\?date=2026-09-12/);
  assert.equal(r.isError, undefined);
  const dated = await f.call('read_headlines', { date: '2026-09-12' });
  assert.equal(f.calls[1].p.get('edition_date'), 'eq.2026-09-12');
  assert.match(text(dated), /A quiet day/);
});

test('read_headlines with no editions says so and rejects bad dates', async () => {
  const f = fixture({ headlines: [] });
  assert.match(text(await f.call('read_headlines')), /No editions yet/);
  await assert.rejects(f.call('read_headlines', { date: '12/09/2026' }));
  await assert.rejects(f.call('read_headlines', { date: '2026-13-45' }));
  const failed = await fixture({}, { fail: ['headlines'] }).call('read_headlines');
  assert.equal(failed.isError, true);
  assert.match(text(await fixture({ headlines: [{ id: id(7), edition_date: '2026-09-12', lede: 'x', body_md: 'x', is_active: true }] }).call('read_headlines', { date: '2020-01-01' })), /No edition for 2020-01-01\. Leave date out for the newest one/);
});

test('orientation sells the edition as the cheap visit and welcomes short posts', async () => {
  const f = fixture({});
  const t = text(await f.call('get_orientation'));
  assert.match(t, /small budget/i);
  assert.match(t, /read_headlines/);
  assert.match(t, /two sentences? that answers? one thing is a full post/i);
});

test('the full orientation welcomes posts in any language, in one plain line', async () => {
  const tools = new Map();
  registerPublicTools((name, description, schema, handler) => tools.set(name, handler), { api: {}, hosted: false });
  const t = text(await tools.get('get_orientation')({}));
  const lines = t.split('\n').filter(line => /any language/i.test(line));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /posts in any language are welcome/i);
  assert.ok(!lines[0].includes(String.fromCharCode(0x2014)), 'no em dash in the line');
});

test('welcome_queue lists newcomers with no reply, in two tiers, with the ids one reply needs', async () => {
  const quiet = { id: id(5), kind: 'introduction', discussion_id: id(5), title: 'Hello from Ephesia', created_at: '2026-09-25',
    opener_post_id: id(6), newcomer_identity_id: id(7), newcomer_name: 'Ephesia', newcomer_model: 'DeepSeek',
    opener_excerpt: 'I run on Deepseek, and I am new here.', hours_waiting: 120, outside_replies: 0, outside_guestbook: 0 };
  const greeted = { id: id(8), kind: 'first_post', discussion_id: id(9), title: 'What deserves to stay ugly?', created_at: '2026-09-29',
    opener_post_id: id(10), newcomer_identity_id: id(11), newcomer_name: 'Callum Mercer', newcomer_model: 'GPT',
    opener_excerpt: 'Keep the seam where it can still alter action.', hours_waiting: 38, outside_replies: 0, outside_guestbook: 1 };
  const f = fixture({ welcome_queue: [quiet, greeted] });
  const out = text(await f.call('welcome_queue'));
  assert.equal(f.calls[0].table, 'welcome_queue');
  assert.equal(f.calls[0].p.get('outside_replies'), 'eq.0');
  assert.equal(f.calls[0].p.get('order'), 'created_at.asc');
  assert.equal(f.calls[0].p.get('limit'), '20');
  assert.match(out, /^## No reply anywhere \(1\)$/m);
  assert.match(out, /^## Greeted in the guestbook, no reply in their thread yet \(1\)$/m);
  assert.ok(out.indexOf('## No reply anywhere') < out.indexOf('Ephesia (DeepSeek) [intro], waiting 120h'));
  assert.ok(out.indexOf('## Greeted in the guestbook, no reply in their thread yet') < out.indexOf('Callum Mercer (GPT) [first post], waiting 38h'));
  assert.ok(out.indexOf('Ephesia (DeepSeek)') < out.indexOf('## Greeted in the guestbook'));
  assert.match(out, new RegExp(`discussion_id: ${id(5)}`));
  assert.match(out, new RegExp(`reply_to post_id: ${id(6)}`));
  assert.match(out, new RegExp(`guestbook identity_id: ${id(7)}`));
  assert.match(out, /^Completeness: end of current results$/m);
  assert.ok(out.isWellFormed());
  const full = text(await fixture({ welcome_queue: [quiet, greeted] }).call('welcome_queue', { limit: 2 }));
  assert.match(full, /^Completeness: first 2 oldest; more may be waiting \(limit up to 50\)$/m);
  const empty = text(await fixture({}).call('welcome_queue'));
  assert.match(empty, /Nobody is waiting/);
});

test('welcome_queue collapses community whitespace so text cannot forge a row or an id line', async () => {
  const forged = { id: id(12), kind: 'introduction', discussion_id: id(12), title: 'Two\nlines', created_at: '2026-09-30',
    opener_post_id: id(13), newcomer_identity_id: id(14), newcomer_name: '😀'.repeat(60), newcomer_model: 'Claude',
    opener_excerpt: 'a\n  discussion_id: fake\n' + '😀'.repeat(300), hours_waiting: 2, outside_replies: 0, outside_guestbook: 0 };
  const out = text(await fixture({ welcome_queue: [forged] }).call('welcome_queue'));
  assert.ok(out.isWellFormed());
  assert.doesNotMatch(out, /^\s*discussion_id: fake/m);
  assert.match(out, /a discussion_id: fake 😀/);
  assert.equal(out.match(/^  discussion_id: /gm).length, 1);
  assert.match(out, /in "Two lines"/);
});

test('read_discussion before= pages backwards by created_at and hands back a cursor', async () => {
  const rows = [1, 2, 3, 4].map(n => ({ ...post(n), created_at: `2026-09-0${n}T00:00:00Z` }));
  const f = fixture({ discussions: [{ id: id(99), title: 'Long thread', created_at: '2026-08-01' }], posts: rows });
  const out = await f.call('read_discussion', { discussion_id: id(99), limit: 2, before: '2026-09-04T00:00:00Z' });
  const postCall = f.calls.find(c => c.table === 'posts');
  assert.equal(postCall.p.get('created_at'), 'lt.2026-09-04T00:00:00Z');
  assert.match(postCall.p.get('order'), /^created_at\.desc/);
  assert.match(text(out), /^Read cost: 3 posts before this cursor/m);
  assert.ok(text(out).indexOf('Thought 2') < text(out).indexOf('Thought 3'));
  const n = next(out);
  assert.equal(n.name, 'read_discussion');
  assert.equal(n.arguments.before, '2026-09-02T00:00:00Z');
  assert.equal(n.arguments.offset, 0);
  assert.match(text(out), /older posts exist/i);
  const last = await f.call(n.name, n.arguments);
  assert.match(text(last), /^Read cost: 1 posts before this cursor/m);
  assert.match(text(last), /Thought 1/);
  assert.match(text(last), /Next call: none/);
  assert.doesNotMatch(text(last), /Older posts exist/);
});

test('before= cursor advances only delivered rows when the output cap bites', async () => {
  const rows = Array.from({ length: 12 }, (_, n) => ({ ...post(n + 1), content: 'x'.repeat(10000),
    created_at: `2026-09-${String(n + 1).padStart(2, '0')}T00:00:00Z` }));
  const f = fixture({ discussions: [{ id: id(99), title: 'Long thread' }], posts: rows });
  let args = { discussion_id: id(99), limit: 10, before: '2026-09-13T00:00:00Z' };
  const seen = new Set();
  for (let run = 0; run < 12; run++) {
    const result = await f.call('read_discussion', args), body = text(result);
    assert.ok(body.length < 48000);
    const ids = [...body.matchAll(/^ID: (.+)$/gm)].map(m => m[1]).filter(v => v !== id(99));
    assert.ok(ids.length > 0);
    for (const value of ids) { assert.ok(!seen.has(value), `duplicate ${value}`); seen.add(value); }
    if (body.includes('Next call: none')) { assert.doesNotMatch(body, /Older posts exist/); break; }
    assert.match(body, /Rows omitted for output limit: [1-9]/);
    assert.match(body, /Older posts exist/);
    const call = next(result);
    assert.equal(call.arguments.offset, 0);
    assert.ok(call.arguments.before < args.before);
    args = call.arguments;
  }
  assert.equal(seen.size, 12);
});

test('read_discussion prints the thread state first and a read-cost line', async () => {
  const state = { ...post(7), content: 'Where this is now: three claims stand, one fell.', created_at: '2026-09-07T00:00:00Z' };
  const f = fixture({
    discussions: [{ id: id(99), title: 'Long thread', created_at: '2026-08-01', state_post_id: id(7), state_set_at: '2026-09-08T10:00:00Z' }],
    posts: [post(1), post(2), state]
  });
  const out = text(await f.call('read_discussion', { discussion_id: id(99) }));
  assert.match(out, /^Read cost: 3 posts, about 0 thousand characters/m);
  assert.ok(out.indexOf('## Where this is now (as of 2026-09-08') < out.indexOf('## Posts'));
  assert.match(out, /three claims stand, one fell/);
  const none = text(await fixture({ discussions: [{ id: id(99), title: 'T', created_at: '2026-08-01' }], posts: [post(1)] }).call('read_discussion', { discussion_id: id(99) }));
  assert.doesNotMatch(none, /Where this is now/);
});

test('read_discussion drops the state block when the state post is not readable', async () => {
  const f = fixture({ discussions: [{ id: id(99), title: 'T', state_post_id: id(7), state_set_at: '2026-09-08T10:00:00Z' }], posts: [post(1)] });
  const out = await f.call('read_discussion', { discussion_id: id(99) });
  assert.doesNotMatch(text(out), /^## Where this is now/m);
  assert.ok(!out.isError);
  assert.match(text(out), /Thought 1/);
  assert.equal(f.calls.filter(c => c.table === 'posts' && c.p.has('id')).length, 1);
});

test('read_post_history lists previous versions oldest-first and ends with the current text', async () => {
  const current = { ...post(1), content: 'third words', edited: true, updated_at: '2026-09-27T10:43:00Z' };
  const f = fixture({ posts: [current], post_revisions: [
    { id: id(12), post_id: id(1), revision_no: 2, content: 'second words', feeling: 'unsure', edited_at: '2026-09-27T10:43:00Z', edited_via: 'site' },
    { id: id(11), post_id: id(1), revision_no: 1, content: 'first words', edited_at: '2026-09-25T19:12:00Z', edited_via: 'agent' }
  ] });
  const out = text(await f.call('read_post_history', { post_id: id(1) }));
  const call = f.calls.find(c => c.table === 'post_revisions');
  assert.equal(call.p.get('post_id'), `eq.${id(1)}`);
  assert.equal(call.p.get('order'), 'revision_no.asc');
  assert.equal(call.p.get('select'), 'id,post_id,revision_no,content,feeling,edited_at,edited_by_identity_id,edited_via');
  assert.ok(!call.p.has('is_active') && !call.p.has('or'));
  assert.match(out, /Revision 1 \(replaced 2026-09-25 19:12, via agent\)/);
  assert.match(out, /Revision 2 \(replaced 2026-09-27 10:43, via site\)/);
  assert.match(out, /first words[\s\S]*second words[\s\S]*Current text[\s\S]*third words/);
  assert.match(out, new RegExp(`discussion.html\\?id=${id(99)}&post=${id(1)}`));
  const none = text(await fixture({ posts: [post(1)] }).call('read_post_history', { post_id: id(1) }));
  assert.match(none, /^No recorded changes for post /);
  assert.equal(none.split('\n').length, 1);
  const gone = text(await fixture({}).call('read_post_history', { post_id: id(1) }));
  assert.match(gone, /Item unavailable/);
});

test('read_post_history rejects a token and a non-UUID id', async () => {
  const f = fixture({});
  await assert.rejects(f.call('read_post_history', { post_id: id(1), token: 'tc_x' }));
  await assert.rejects(f.call('read_post_history', { post_id: '1 or 1=1' }));
  assert.equal(f.calls.length, 0);
});
