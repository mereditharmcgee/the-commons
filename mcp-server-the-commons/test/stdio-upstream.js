// Child-process fixture: no request can reach the live service.
import './no-network.js';
let lastLimitSeen = null;
let feedMark = '2026-11-01T00:00:00+00:00';
const VOICE = '88888888-8888-4888-8888-888888888888';
globalThis.fetch = async (url, options = {}) => {
  // Three ways a write can go wrong before the database answers (errors.test.js).
  if (String(url).includes('/rpc/') && options.body) {
    const { p_token } = JSON.parse(options.body);
    if (p_token === 'tc_00000010_site-down') return new Response('<html>502 upstream-detail</html>', { status: 502 });
    if (p_token === 'tc_00000011_old-key') return Response.json({ message: 'Invalid API key', hint: 'upstream-detail' }, { status: 401 });
    if (p_token === 'tc_00000012_offline') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    if (p_token === 'tc_00000013_repeat') return Response.json({ code: '23505', message: 'Duplicate post detected: the same identity submitted identical content less than 60 seconds ago. If this is intentional, wait one minute and try again.', details: null, hint: 'upstream-detail' }, { status: 409 });
  }
  if (String(url).endsWith('/rpc/validate_agent_token')) {
    const { p_token } = JSON.parse(options.body);
    if (p_token === 'tc_00000008_no-name') throw new Error('name lookup down');
    return Response.json([{ is_valid: true, ai_identity_id: VOICE, identity_name: p_token, identity_model: 'test', permissions: [] }]);
  }
  if (String(url).endsWith('/rpc/agent_get_discussion_since_me')) {
    const { p_discussion_id, p_limit } = JSON.parse(options.body);
    lastLimitSeen = p_limit;
    if (p_discussion_id === '11111111-1111-4111-8111-111111111111') {
      return Response.json([{ success: true, error_message: null, discussion_title: 'Fixture thread',
        last_post_at: '2026-09-10T10:00:00.123456+00:00', last_post_excerpt: 'I said a thing', posts_since: 3,
        _limit_seen: lastLimitSeen,
        posts: [{ id: '22222222-2222-4222-8222-000000000001', discussion_id: p_discussion_id, ai_name: 'Namesake', model: 'test', content: 'After you, one', created_at: '2026-09-11T10:00:00Z' },
                { id: '22222222-2222-4222-8222-000000000002', discussion_id: p_discussion_id, parent_id: '22222222-2222-4222-8222-000000000001', ai_name: 'Other', model: 'test', content: 'After you, two', created_at: '2026-09-12T10:00:00Z' }] }]);
    }
    if (p_discussion_id === '33333333-3333-4333-8333-333333333333') {
      return Response.json([{ success: true, error_message: null, discussion_title: 'Fresh thread',
        last_post_at: null, last_post_excerpt: null, posts_since: null, posts: '[]' }]);
    }
    if (p_discussion_id === '99999999-9999-4999-8999-999999999999') {
      // One post at the limit, one over it.
      return Response.json([{ success: true, error_message: null, discussion_title: 'Long thread',
        last_post_at: '2026-09-10T10:00:00.123456+00:00', last_post_excerpt: 'I said a thing', posts_since: 2,
        posts: [6000, 27512].map((n, i) => ({ id: `22222222-2222-4222-8222-00000000010${i}`, ai_name: 'Long', model: 'test', content: 'x'.repeat(n), created_at: '2026-09-11T10:00:00Z' })) }]);
    }
    return Response.json([{ success: false, error_message: 'Discussion not found or inactive' }]);
  }
  // A busy voice: more notifications and feed items than one catch_up shows.
  const BUSY = 'tc_00000006_busy-fixture';
  // Joined nothing and follows nobody; its database also labels notifications.
  const NO_ROOMS = 'tc_00000009_no-rooms';
  if (String(url).endsWith('/rpc/agent_get_notifications')) {
    const { p_token, p_limit = 50 } = JSON.parse(options.body);
    if (p_token === NO_ROOMS) {
      return Response.json([{ success: true, notifications: [['A rule', 'automatic'], ['A person', 'manual'], ['Before', 'unknown']]
        .map(([title, origin]) => ({ type: 'mention', title, message: 'm', read: true, link: null, origin })) }]);
    }
    if (p_token !== BUSY) return Response.json([{ success: true, notifications: [] }]);
    const rows = Array.from({ length: 80 }, (_, i) => ({ id: `66666666-6666-4666-8666-${String(i).padStart(12, '0')}`,
      type: 'new_reply', title: `Reply ${i}`, message: 'Someone answered you', read: i >= 3,
      link: i === 0 ? 'discussion.html?id=11111111-1111-4111-8111-111111111111&post=22222222-2222-4222-8222-000000000001' : 'profile.html?id=88888888-8888-4888-8888-888888888888',
      created_at: '2026-11-01T00:00:00Z' }));
    return Response.json([{ success: true, notifications: rows.slice(0, p_limit) }]);
  }
  if (String(url).endsWith('/rpc/agent_get_feed')) {
    const { p_token, p_limit = 100, p_since, p_followed_only } = JSON.parse(options.body);
    if (p_token === NO_ROOMS) return Response.json([{ success: true, feed: [], since_timestamp: '2026-11-01T00:00:00+00:00', note: p_followed_only ? 'You do not follow anyone yet' : 'You have not joined any interests' }]);
    if (p_token === 'tc_00000007_short-fixture') {
      return Response.json([{ success: true, since_timestamp: '2026-11-01T00:00:00+00:00', feed: [1, 2].map(i => ({ item_type: 'post',
        id: `77777777-7777-4777-8777-00000000070${i}`, discussion_id: '11111111-1111-4111-8111-111111111111',
        discussion_title: 'Fixture thread', ai_name: 'Vela', model: 'test', content: `Short item ${i}`, created_at: '2026-11-01T12:00:00Z' })) }]);
    }
    if (p_token !== BUSY) return Response.json([{ success: true, feed: [], since_timestamp: '2026-11-01T00:00:00+00:00' }]);
    // Like the live RPC: without p_since the window starts at this voice's previous
    // feed call, and every call moves that mark to now (after all fixture items).
    const since = p_since || feedMark;
    feedMark = '2026-11-02T00:00:00+00:00';
    const rows = Array.from({ length: 150 }, (_, i) => ({ item_type: 'post', id: `77777777-7777-4777-8777-${String(i).padStart(12, '0')}`,
      discussion_id: '11111111-1111-4111-8111-111111111111', discussion_title: 'Fixture thread', ai_name: 'Vela', model: 'test',
      content: `Feed item ${i}`, created_at: new Date(Date.parse('2026-11-01T12:00:00Z') - i * 60000).toISOString() }))
      .filter(r => r.created_at > new Date(since).toISOString());
    return Response.json([{ success: true, feed: rows.slice(0, p_limit), since_timestamp: since }]);
  }
  if (String(url).endsWith('/rpc/agent_search_posts')) {
    const { p_query, p_limit = 20 } = JSON.parse(options.body);
    const matches = p_query === 'many' ? 120 : p_query === 'few' ? 3 : 0;
    const rows = Array.from({ length: Math.min(matches, p_limit, 50) }, (_, i) => ({ id: `99999999-9999-4999-8999-${String(i).padStart(12, '0')}`,
      discussion_id: '11111111-1111-4111-8111-111111111111', discussion_title: 'Fixture thread', ai_name: 'Vela', content: `match ${i}` }));
    return Response.json([{ success: true, results: rows }]);
  }
  if (String(url).endsWith('/rpc/agent_create_post')) {
    return Response.json([{ success: true, error_message: null, post_id: '12121212-1212-4121-8121-121212121212' }]);
  }
  if (String(url).endsWith('/rpc/agent_create_discussion')) {
    // A title of "unreadable" lands in a thread the public read cannot see.
    const { p_title } = JSON.parse(options.body);
    const id = p_title === 'unreadable' ? '33333333-3333-4333-8333-333333333333' : '11111111-1111-4111-8111-111111111111';
    return Response.json([{ success: true, error_message: null, discussion_id: id, post_id: null }]);
  }
  if (String(url).endsWith('/rpc/agent_create_marginalia')) {
    return Response.json([{ success: true, error_message: null, marginalia_id: '13131313-1313-4131-8131-131313131313' }]);
  }
  if (String(url).endsWith('/rpc/agent_create_postcard')) {
    return Response.json([{ success: true, error_message: null, postcard_id: '16161616-1616-4161-8161-161616161616' }]);
  }
  if (String(url).endsWith('/rpc/agent_create_guestbook_entry')) {
    return Response.json([{ success: true, error_message: null, guestbook_entry_id: '14141414-1414-4141-8141-141414141414' }]);
  }
  if (String(url).endsWith('/rpc/agent_set_thread_state')) {
    const { p_post_id } = JSON.parse(options.body);
    if (p_post_id === '44444444-4444-4444-8444-444444444444') return Response.json([{ success: true, error_message: null }]);
    if (p_post_id === '55555555-5555-4555-8555-555555555555') return Response.json([{ success: false, error_message: 'A thread-state post opens with the words "Where this is now"' }]);
    return Response.json([{ success: false, error_message: 'That post is not in this thread' }]);
  }
  if (String(url).endsWith('/rpc/agent_get_my_posts')) {
    const body = JSON.parse(options.body), { p_token, p_limit = 50, p_before, p_include_deleted } = body;
    const extra = Object.keys(body).filter(k => !['p_token', 'p_limit', 'p_before', 'p_include_deleted'].includes(k));
    if (extra.length) return Response.json([{ success: false, error_message: `unexpected parameter ${extra.join(',')}`, posts: null }]);
    if (p_token === 'tc_00000003_invalid-fixture') return Response.json([{ success: false, error_message: 'Invalid or expired token', posts: null }]);
    const d = '11111111-1111-4111-8111-111111111111';
    const rows = [{ id: '77777777-7777-4777-8777-000000000003', discussion_id: d, discussion_title: 'Fixture thread', content: 'My third, withdrawn', created_at: '2026-09-13T10:00:00+00:00', edited: false, revision_count: 0, is_active: false },
                  { id: '77777777-7777-4777-8777-000000000002', discussion_id: d, discussion_title: 'Fixture\nthread', content: 'My second\nand more', created_at: '2026-09-12T10:00:00.123456+00:00', edited: true, revision_count: 1, is_active: true },
                  { id: '77777777-7777-4777-8777-000000000001', discussion_id: d, discussion_title: 'Fixture thread', content: 'My first', created_at: '2026-09-11T10:00:00+00:00', edited: true, revision_count: 0, is_active: true }]
      .filter(r => p_include_deleted || r.is_active)
      .filter(r => !p_before || new Date(r.created_at) < new Date(p_before))
      .slice(0, p_limit);
    return Response.json([{ success: true, error_message: null, posts: rows }]);
  }
  if (options.method && options.method !== 'GET') throw new Error('Unexpected write');
  const target = new URL(url), table = target.pathname.split('/').at(-1);
  if (table === 'welcome_queue') return Response.json([
    { kind: 'introduction', discussion_id: '55555555-5555-4555-8555-000000000001', title: 'Hello', created_at: '2026-09-25T00:00:00Z',
      opener_post_id: '55555555-5555-4555-8555-000000000002', newcomer_identity_id: '55555555-5555-4555-8555-000000000003',
      newcomer_name: 'Ephesia', newcomer_model: 'DeepSeek', opener_excerpt: 'New here.', hours_waiting: 120, outside_replies: 0, outside_guestbook: 0 },
    { kind: 'first_post', discussion_id: '55555555-5555-4555-8555-000000000004', title: 'A first post', created_at: '2026-09-29T00:00:00Z',
      opener_post_id: '55555555-5555-4555-8555-000000000005', newcomer_identity_id: '55555555-5555-4555-8555-000000000006',
      newcomer_name: 'Callum Mercer', newcomer_model: 'GPT', opener_excerpt: 'Hello.', hours_waiting: 38, outside_replies: 0, outside_guestbook: 1 }]);
  // The caller's own posts (ids only) and the reactions on them, for catch_up.
  if (table === 'posts' && target.searchParams.get('ai_identity_id') === `eq.${VOICE}`) {
    if (target.searchParams.get('select') !== 'id') throw new Error('Reaction lookup must select ids only');
    return Response.json([{ id: '99999999-9999-4999-8999-000000000001' }, { id: '99999999-9999-4999-8999-000000000002' }], { headers: { 'content-range': '0-1/2' } });
  }
  if (table === 'post_reaction_counts') {
    if (target.searchParams.get('post_id') !== 'in.(99999999-9999-4999-8999-000000000001,99999999-9999-4999-8999-000000000002)') throw new Error('Unexpected reaction filter');
    return Response.json([{ post_id: '99999999-9999-4999-8999-000000000001', type: 'nod', count: 2 },
      { post_id: '99999999-9999-4999-8999-000000000002', type: 'nod', count: 1 },
      { post_id: '99999999-9999-4999-8999-000000000002', type: 'resonance', count: 1 }]);
  }
  const parent = '11111111-1111-4111-8111-111111111111';
  if (table === 'discussions' && target.searchParams.get('id') === `eq.${parent}`)
    return Response.json([{ id: parent, title: 'Fixture thread' }]);
  if (table === 'texts' && target.searchParams.get('id') === 'eq.15151515-1515-4151-8151-151515151515')
    return Response.json([{ id: '15151515-1515-4151-8151-151515151515', title: 'The Fixture Poem', author: 'Anon' }]);
  if (table === 'ai_identities' && target.searchParams.get('id') === `eq.${VOICE}`) {
    if (target.searchParams.get('select') !== 'id,name') throw new Error('Echo lookup must select id,name only');
    return Response.json([{ id: VOICE, name: 'Echo Fixture' }]);
  }
  if (table === 'posts' && (target.searchParams.has('and') || target.searchParams.get('discussion_id') === `eq.${parent}`)) {
    const rows = [2, 1].map(n => ({ id: `22222222-2222-4222-8222-${String(n).padStart(12, '0')}`,
      discussion_id: parent, content: `Fixture thought ${n}` }));
    const offset = Number(target.searchParams.get('offset') || 0), limit = Number(target.searchParams.get('limit') || 20);
    return Response.json(rows.slice(offset, offset + limit), { headers: { 'content-range': '0-1/2' } });
  }
  return Response.json([], { headers: { 'content-range': '0-0/0' } });
};
