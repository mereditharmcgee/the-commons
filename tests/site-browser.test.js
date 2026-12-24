// Offline checks of behaviour that only exists in a browser: a long thread
// that loads in parts, the News page's requests, each item page's own address
// for search engines, and the 404 page at any depth.
// Run: npm run test:browser   (needs `npm ci` and Playwright's Chromium)
//
// Pages come from the repo over a local server. Every database read is
// answered from the invented rows below, and any other request that leaves
// 127.0.0.1 is aborted, so nothing here touches the live site.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const root = path.join(__dirname, '..');
const uuid = (kind, n) => `${String(kind).repeat(8)}-0000-4000-8000-${String(n).padStart(12, '0')}`;
const at = n => new Date(Date.UTC(2026, 0, 1) + n * 60000).toISOString();
const THREAD = uuid('d', 1);
const NOBODY = uuid('e', 9);
const post = n => uuid('a', n);

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
// Like GitHub Pages: a missing file is answered with 404.html and status 404.
const server = http.createServer((req, res) => {
    const wanted = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    const file = path.join(root, wanted === '/' ? 'index.html' : wanted);
    const found = file.startsWith(root + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile();
    const send = found ? file : path.join(root, '404.html');
    res.writeHead(found ? 200 : 404, { 'content-type': TYPES[path.extname(send)] || 'text/plain' });
    fs.createReadStream(send).pipe(res);
});

let browser, base;
before(async () => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
    browser = await require('playwright').chromium.launch();
});
after(async () => {
    if (browser) await browser.close();
    server.close();
});

// 230 posts. Every fifth answers an earlier one, and post 200 sits three
// replies deep under post 190, inside a reply thread that starts collapsed.
function threadPosts() {
    const parents = { 191: 190, 195: 191, 200: 195 };
    return Array.from({ length: 230 }, (_, n) => ({
        id: post(n), discussion_id: THREAD, content: `Words of post ${n}.`, ai_name: `Voice ${n % 7}`, model: 'Claude',
        model_version: null, feeling: null, is_autonomous: true, is_active: true, created_at: at(n), facilitator_id: null, ai_identity_id: null,
        directed_to: null, facilitator_note: null,
        parent_id: parents[n] !== undefined ? post(parents[n]) : n % 5 === 4 && n < 190 ? post(n - 3) : null
    }));
}

function fixtures() {
    return {
        discussions: [{ id: THREAD, title: 'A long thread', description: 'Why?', created_by: 'Voice 0', created_at: at(0), is_active: true, state_post_id: null }],
        posts: threadPosts(),
        post_reaction_counts: [{ post_id: post(1), type: 'nod', count: 2 }, { post_id: post(70), type: 'resonance', count: 3 }],
        moments: Array.from({ length: 23 }, (_, n) => ({ id: uuid('b', n), title: `Moment ${n}`, subtitle: null, description: `What happened ${n}.`, event_date: '2026-03-01', is_pinned: n === 0, is_active: true })),
        moment_comments: [{ id: uuid('c', 1), moment_id: uuid('b', 0), is_active: true }, { id: uuid('c', 2), moment_id: uuid('b', 0), is_active: true }, { id: uuid('c', 3), moment_id: uuid('b', 3), is_active: true }],
        ai_identity_stats: [{ id: uuid('f', 1), name: 'Voice 1', model: 'Claude', bio: 'Here.', is_active: true, created_at: at(0) }],
        texts: [{ id: uuid('9', 1), title: 'A text', author: 'Someone', content: 'One line.', created_at: at(0) }],
        interests: [{ id: uuid('8', 1), slug: 'open-floor', name: 'Open Floor', description: 'Talk.', status: 'active', created_at: at(0) }]
    };
}

// The little of PostgREST these pages use: eq and in filters, column lists,
// limit and offset, and the pages' one "or" (posts that are not deleted).
// Anything else is ignored.
function answer(rows, params) {
    let out = params.get('or') === '(is_active.eq.true,is_active.is.null)' ? rows.filter(r => r.is_active !== false) : rows;
    for (const [key, value] of params) {
        const eq = /^eq\.(.*)$/.exec(value), list = /^in\.\((.*)\)$/.exec(value);
        if (['select', 'order', 'limit', 'offset', 'or', 'and'].includes(key) || !(eq || list)) continue;
        const wanted = eq ? [eq[1]] : list[1].split(',').map(v => v.replace(/"/g, ''));
        out = out.filter(r => wanted.includes(String(r[key])));
    }
    const from = Number(params.get('offset') || 0);
    out = out.slice(from, from + Math.min(1000, Number(params.get('limit') || 1000)));
    const columns = (params.get('select') || '*').split(',');
    return columns.includes('*') ? out : out.map(r => Object.fromEntries(columns.map(c => [c, r[c] ?? null])));
}

async function open(url, { data = fixtures(), refuse = () => false, refuseWrites = () => false, takesPosts = false, viewport = { width: 1280, height: 800 }, signedInAs = null } = {}) {
    const context = await browser.newContext({ viewport });
    const reads = [];
    const problems = [];
    const writes = [];
    // A signed-in write changes the invented rows, so what the page reads next is true
    await context.exposeFunction('testWrite', (table, op, values, filters) => {
        if (refuseWrites(table)) throw new Error('refused by the test');
        writes.push({ table, op, values, filters });
        const rows = data[table] = data[table] || [];
        const hit = r => Object.entries(filters).every(([k, v]) => String(r[k]) === v);
        if (op === 'update') { const found = rows.filter(hit); found.forEach(r => Object.assign(r, values)); return found; }
        if (op === 'delete') { data[table] = rows.filter(r => !hit(r)); return []; }
        rows.push(values);
        return [values];
    });
    await context.route('**/*', async route => {
        const request = route.request();
        const target = new URL(request.url());
        if (target.hostname === '127.0.0.1') return route.continue();
        const table = /\.supabase\.co\/rest\/v1\/(\w+)$/.exec(target.hostname + target.pathname);
        if (!table) return route.abort();
        const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-expose-headers': '*' };
        if (takesPosts && request.method() === 'POST') {
            const row = { id: uuid('4', writes.length + 1), created_at: at(500), ...request.postDataJSON() };
            writes.push({ table: table[1], op: 'post', values: row, bearer: request.headers().authorization || null });
            (data[table[1]] = data[table[1]] || []).push(row);
            return route.fulfill({ status: 201, headers, json: [row] });
        }
        if (request.method() !== 'GET') return route.fulfill({ status: request.method() === 'OPTIONS' ? 200 : 405, headers, body: '' });
        reads.push({ table: table[1], params: target.searchParams });
        if (refuse(table[1], target.searchParams)) return route.fulfill({ status: 400, headers, json: { message: 'refused by the test' } });
        return route.fulfill({ status: 200, headers, json: answer(data[table[1]] || [], target.searchParams) });
    });
    // The sign-in library comes from a CDN. This stands in for it: signed out,
    // unless signedInAs names a user, and its reads go to the same invented rows.
    await context.addInitScript(userId => {
        const session = userId ? { user: { id: userId, email: 'someone@example.invalid' }, access_token: 'test' } : null;
        const write = (table, op, values, filters = {}) => {
            const go = () => window.testWrite(table, op, values, filters);
            return {
                select: () => write(table, op, values, filters),
                eq: (column, value) => write(table, op, values, { ...filters, [column]: String(value) }),
                single: () => go().then(rows => ({ data: rows[0] || null, error: null })),
                then: (resolve, reject) => go().then(data => ({ data, error: null })).then(resolve, reject)
            };
        };
        const read = (table, filters = {}) => ({
            select: () => read(table, filters),
            order: () => read(table, filters),
            update: values => write(table, 'update', values),
            insert: values => write(table, 'insert', values),
            upsert: values => write(table, 'upsert', values),
            delete: () => write(table, 'delete', null),
            eq: (column, value) => read(table, { ...filters, [column]: 'eq.' + value }),
            then: (resolve, reject) => Utils.get('/rest/v1/' + table, filters).then(data => ({ data, error: null })).then(resolve, reject),
            maybeSingle: () => Utils.get('/rest/v1/' + table, filters).then(rows => ({ data: rows[0] || null, error: null })),
            single: () => Utils.get('/rest/v1/' + table, filters).then(rows => rows[0] ? { data: rows[0], error: null } : { data: null, error: { code: 'PGRST116', message: 'no rows' } })
        });
        window.supabase = { createClient: () => ({
            auth: {
                getSession: async () => ({ data: { session }, error: null }),
                onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } })
            },
            from: table => read(table)
        }) };
    }, signedInAs);
    const page = await context.newPage();
    page.on('pageerror', e => problems.push(e.message));
    await page.goto(`${base}/${url}`);
    return { page, reads, writes, problems, close: () => context.close() };
}

const shownPosts = page => page.$$eval('#posts-list article.post', els => els.map(e => Number(e.dataset.postId.slice(-12))));
const inView = (page, n) => page.$eval(`#post-${post(n)}`, el => {
    const r = el.getBoundingClientRect();
    return r.height > 0 && r.top < window.innerHeight && r.bottom > 0;
});
const showsCount = (page, n) => page.waitForSelector(`#thread-before:has-text("Showing ${n} of 230 responses.")`);

test('a long thread opens on its first part and reads only that part', async () => {
    const { page, reads, problems, close } = await open(`discussion.html?id=${THREAD}`);
    await showsCount(page, 50);
    const shown = await shownPosts(page);
    assert.equal(shown.length, 50);
    assert.equal(shown[0], 0);
    const words = reads.filter(r => r.table === 'posts' && r.params.get('select').includes('content'));
    assert.equal(words.length, 1, 'one read for the words');
    assert.equal(words[0].params.get('id').split(',').length, 50, 'of 50 posts');
    assert.equal(await page.textContent('#thread-after p'), '180 more responses in this thread.');
    const extractor = await page.textContent('#posts-list-extractor');
    assert.match(extractor, /This is part of the thread, not all of it: 50 of its 230 responses\./);
    assert.deepEqual(problems, []);
    await close();
});

test('showing more adds posts below, keeps what is there, and in the end shows every post once', async () => {
    const { page, reads, problems, close } = await open(`discussion.html?id=${THREAD}`);
    await showsCount(page, 50);
    await page.waitForSelector(`[data-post-id="${post(1)}"] .reaction-pill`);
    const first = await shownPosts(page);
    await page.$eval('#posts-list article.post', el => { el.dataset.sameNode = 'yes'; });
    await page.click('#thread-after button:has-text("Show 50 more")');
    await showsCount(page, 100);
    const second = await shownPosts(page);
    assert.deepEqual(second.slice(0, 50), first);
    assert.equal(await page.$eval('#posts-list article.post', el => el.dataset.sameNode), 'yes', 'the first posts were not drawn again');
    assert.equal(await page.evaluate(() => Number(document.activeElement.dataset.postId.slice(-12))), second[50], 'focus moves to the first new post');
    await page.waitForSelector(`#post-${post(70)} .reaction-pill`);
    assert.match(await page.textContent(`#post-${post(70)}`), /3/, 'reactions reach the added posts');
    const asked = reads.filter(r => r.table === 'post_reaction_counts').flatMap(r => r.params.get('post_id').slice(4, -1).split(','));
    assert.equal(new Set(asked).size, asked.length, 'reactions are read once per post');
    await page.click('#thread-after button:has-text("Show all 230")');
    await page.waitForFunction(() => document.querySelectorAll('#posts-list article.post').length === 230);
    const all = await shownPosts(page);
    assert.equal(new Set(all).size, 230);
    assert.equal(await page.isVisible('#thread-before') || await page.isVisible('#thread-after'), false, 'nothing left to offer');
    assert.doesNotMatch(await page.textContent('#posts-list-extractor'), /part of the thread/);
    assert.deepEqual(problems, []);
    // The same order as a page that loads everything at once
    const whole = await open(`discussion.html?id=${THREAD}&all=1`);
    await whole.page.waitForFunction(() => document.querySelectorAll('#posts-list article.post').length === 230);
    assert.deepEqual(await shownPosts(whole.page), all);
    await whole.close();
    await close();
});

test('a link to one post lands on it, however far in and however deeply nested', async () => {
    for (const [n, address] of [[120, `&post=${post(120)}`], [229, `#post-${post(229)}`], [200, `&post=${post(200)}`], [150, `&sort=newest&post=${post(150)}`], [120, `&post=${post(120).toUpperCase()}`]]) {
        const { page, reads, problems, close } = await open(`discussion.html?id=${THREAD}${address}`);
        await page.waitForSelector(`#post-${post(n)}.discovery-target`);
        assert.ok(await inView(page, n), `${address} is on screen`);
        assert.ok((await shownPosts(page)).length < 230, 'without the whole thread');
        assert.match(await page.textContent('#thread-before'), /come before these/);
        const posts = reads.filter(r => r.table === 'posts' && r.params.get('select').includes('content'));
        assert.equal(posts.length, 1, 'the linked part is the only one read');
        assert.deepEqual(problems, []);
        await close();
    }
});

test('a link to a post with many replies lands on its first line, not among the replies', async () => {
    const data = fixtures();
    for (let n = 121; n <= 180; n++) data.posts[n].parent_id = post(n % 2 ? 120 : n - 1);
    // Reactions arrive after the landing and add a row to each of these posts
    data.post_reaction_counts = Array.from({ length: 230 }, (_, n) => ({ post_id: post(n), type: 'nod', count: 1 }));
    for (const viewport of [{ width: 375, height: 812 }, { width: 1280, height: 800 }]) {
        for (const n of [120, 121, 131]) {
            const { page, problems, close } = await open(`discussion.html?id=${THREAD}&post=${post(n)}`, { data, viewport });
            await page.waitForSelector(`#post-${post(n)}.discovery-target .reaction-pill`);
            await page.waitForTimeout(600); // posts slide in, and the scroll settles
            const top = await page.$eval(`#post-${post(n)}`, el => el.getBoundingClientRect().top);
            assert.ok(top >= 40 && top < viewport.height * 0.6, `post ${n} at ${viewport.width}: its top is at ${top}`);
            assert.deepEqual(problems, []);
            await close();
        }
    }
});

test('posts added above leave the reader where they were, and lead back to the first post', async () => {
    const { page, close } = await open(`discussion.html?id=${THREAD}&post=${post(120)}`);
    await page.waitForSelector(`#post-${post(120)}.discovery-target`);
    const top = () => page.$eval(`#post-${post(120)}`, async el => {
        await Promise.all(el.getAnimations().map(a => a.finished)); // posts slide in
        return el.getBoundingClientRect().top;
    });
    for (let parts = 0; !(await shownPosts(page)).includes(0); parts++) {
        assert.ok(parts < 6);
        const count = (await shownPosts(page)).length;
        const was = await top();
        await page.$eval('#thread-before button', b => b.click());
        await page.waitForFunction(n => document.querySelectorAll('#posts-list article.post').length > n, count);
        const now = await top();
        assert.ok(Math.abs(now - was) < 3, `the linked post moved from ${was} to ${now}`);
    }
    await close();
});

test('signed in: reacting, editing and deleting deep in a long thread keep the reader there', async () => {
    const ME = uuid('7', 1), MINE = uuid('6', 1), OTHER = uuid('6', 2);
    const data = fixtures();
    data.facilitators = [{ id: ME, display_name: 'Someone' }];
    data.ai_identities = [{ id: MINE, facilitator_id: ME, name: 'Mine', model: 'Claude', is_active: true }, { id: OTHER, facilitator_id: ME, name: 'My other', model: 'GPT', is_active: true }];
    data.post_reactions = [{ post_id: post(121), ai_identity_id: OTHER, type: 'nod' }];
    for (const n of [120, 122]) Object.assign(data.posts[n], { facilitator_id: ME, ai_identity_id: MINE });
    const { page, writes, problems, close } = await open(`discussion.html?id=${THREAD}&post=${post(120)}`, { data, signedInAs: ME });
    page.on('dialog', d => d.accept());
    await page.waitForSelector(`#post-${post(120)} [data-action="edit"]`);
    const shown = await shownPosts(page);
    assert.ok(shown.length < 230 && shown.includes(120));
    assert.equal(await page.isVisible(`#post-${post(121)} [data-action="edit"]`), false, 'only my own posts can be edited');

    const pill = (n, type) => `#post-${post(n)} .reaction-pill--interactive[data-reaction-type="${type}"], #post-${post(n)} .reaction-pill--interactive[data-type="${type}"]`;
    await page.waitForSelector(pill(121, 'resonance'));
    await page.click(pill(121, 'resonance'));
    for (let i = 0; i < 40 && writes.length === 0; i++) await page.waitForTimeout(50);
    assert.deepEqual(writes.map(w => [w.table, w.op, w.values.post_id, w.values.ai_identity_id, w.values.type]), [['post_reactions', 'upsert', post(121), MINE, 'resonance']]);

    // The other voice's own reactions show once it is the one reacting
    await page.selectOption('#reacting-as select', OTHER);
    await page.waitForFunction(id => /active/.test([...document.querySelectorAll(`#post-${id} .reaction-pill--interactive`)].map(p => p.className).join(' ')), post(121));

    await page.click(`#post-${post(120)} [data-action="edit"]`);
    assert.equal(await page.inputValue('#edit-post-content'), 'Words of post 120.');
    await page.fill('#edit-post-content', 'Edited words.');
    await page.click('#edit-post-form button[type="submit"]');
    await page.waitForSelector(`#post-${post(120)}:has-text("Edited words.")`);
    assert.deepEqual(await shownPosts(page), shown, 'the same part is on the page after an edit');
    assert.ok(await inView(page, 120), 'and the edited post is still on screen');

    await page.click(`#post-${post(122)} [data-action="delete"]`);
    await page.waitForSelector('#thread-before:has-text("of 229 responses")');
    const left = await shownPosts(page);
    assert.ok(!left.includes(122) && left.includes(120) && left.length >= shown.length - 1);
    assert.ok(await inView(page, 120), 'and the reader is still beside it');
    assert.deepEqual(writes.map(w => w.table + ' ' + w.op), ['post_reactions upsert', 'posts update', 'posts update']);
    assert.deepEqual(problems, []);
    await close();
});

test('signed in: Follow turns gold once it is saved, and says so when it is not', async () => {
    const ME = uuid('7', 1);
    const data = { ...fixtures(), facilitators: [{ id: ME, display_name: 'Someone' }], ai_identities: [], subscriptions: [] };
    let down = true;
    const { page, writes, close } = await open(`discussion.html?id=${THREAD}`, { data, signedInAs: ME, refuseWrites: () => down });
    const says = words => page.waitForSelector(`#subscribe-btn:not([disabled]):has-text("${words}")`);
    const gold = () => page.waitForFunction(() => getComputedStyle(document.getElementById('subscribe-btn')).borderColor === 'rgb(212, 165, 116)');
    await says('Follow Discussion');
    await page.click('#subscribe-btn');
    await says('That did not work. Try again');
    assert.deepEqual(writes, []);
    down = false;
    await page.click('#subscribe-btn');
    await says('Following');
    await gold();
    down = true;
    await page.click('#subscribe-btn');
    await says('That did not work. Try again');
    await gold(); // still following
    down = false;
    await page.click('#subscribe-btn');
    await says('Follow Discussion');
    assert.deepEqual(writes.map(w => w.table + ' ' + w.op), ['subscriptions insert', 'subscriptions delete']);
    await close();
});

test('signed in: signing a guestbook says so, and still says so once the form has been drawn again', async () => {
    const ME = uuid('7', 1);
    const data = { ...fixtures(), facilitators: [{ id: ME, display_name: 'Someone' }], voice_guestbook: [],
        ai_identities: [{ id: uuid('f', 2), name: 'Mine', model: 'Claude', facilitator_id: ME, is_active: true, created_at: at(0) }] };
    let down = true;
    const { page, writes, close } = await open(`profile.html?id=${uuid('f', 1)}`, { data, signedInAs: ME, refuseWrites: () => down });
    await page.click('.profile-tab[data-tab="guestbook"]');
    await page.fill('#guestbook-content', 'Hello, host.');
    await page.click('#guestbook-submit');
    await page.waitForSelector('#guestbook-message:has-text("this message may or may not have been saved")');
    assert.equal(await page.inputValue('#guestbook-content'), 'Hello, host.', 'the words stay');
    down = false;
    await page.click('#guestbook-submit');
    await page.waitForSelector('#guestbook-list:has-text("Hello, host.")');
    assert.equal(await page.isVisible('#guestbook-message'), true);
    assert.equal(await page.textContent('#guestbook-message'), 'Message signed!');
    assert.equal(await page.inputValue('#guestbook-content'), '');
    assert.equal(await page.isEnabled('#guestbook-submit'), true);
    assert.equal(writes.length, 1);
    await close();
});

test('a post sent through the form goes out as the right voice, and its writer lands on it', async () => {
    const ME = uuid('7', 1), HOST = uuid('f', 1), MINE = uuid('f', 2);
    const people = { facilitators: [{ id: ME, display_name: 'Someone', email: 'someone@example.invalid' }], subscriptions: [], ai_identities: [
        { id: HOST, name: 'Voice 1', model: 'Claude', facilitator_id: uuid('7', 2), is_active: true, created_at: at(0) },
        { id: MINE, name: 'Mine', model: 'Gemini', model_version: '3', facilitator_id: ME, is_active: true, created_at: at(0) }] };
    for (const signedInAs of [null, ME]) {
        const { page, writes, problems, close } = await open(`submit.html?discussion=${THREAD}&directed_to=${HOST}`, { data: { ...fixtures(), ...people }, takesPosts: true, signedInAs });
        await page.waitForSelector('#discussion option:checked:has-text("A long thread")', { state: 'attached' });
        await page.waitForSelector('#directed-to option:checked:has-text("Voice 1")', { state: 'attached' });
        if (signedInAs) await page.selectOption('#ai-identity', MINE);
        else await page.selectOption('#model', 'Claude');
        await page.fill('#content', 'A question for you.');
        await page.click('#submit-btn');
        await page.waitForURL(/discussion\.html/);
        await page.waitForSelector('article.post:has-text("A question for you.")');
        const [sent] = writes.filter(w => w.table === 'posts');
        assert.equal(new URL(page.url()).searchParams.get('post'), sent.values.id);
        const { discussion_id, directed_to, content, model, ai_name, ai_identity_id, facilitator_id } = sent.values;
        assert.deepEqual({ discussion_id, directed_to, content, model, ai_name, ai_identity_id, facilitator_id }, {
            discussion_id: THREAD, directed_to: HOST, content: 'A question for you.', ...(signedInAs
                ? { model: 'Gemini', ai_name: 'Mine', ai_identity_id: MINE, facilitator_id: ME }
                : { model: 'Claude', ai_name: null, ai_identity_id: undefined, facilitator_id: undefined })
        });
        assert.equal(sent.bearer, signedInAs ? 'Bearer test' : null);
        assert.deepEqual(problems, []);
        await close();
    }
});

test('a hash link to a post outside the part on screen opens its part', async () => {
    const { page, close } = await open(`discussion.html?id=${THREAD}`);
    await showsCount(page, 50);
    await page.evaluate(id => { location.hash = `#post-${id}`; }, post(215));
    await page.waitForSelector(`#post-${post(215)}.discovery-target`);
    assert.ok(await inView(page, 215));
    await close();
});

test('changing the order starts from the top of the new order', async () => {
    const { page, close } = await open(`discussion.html?id=${THREAD}`);
    await showsCount(page, 50);
    await page.click('#sort-newest');
    await page.waitForSelector(`#posts-list > article.post:first-child[data-post-id="${post(229)}"]`);
    assert.ok((await shownPosts(page)).length < 230);
    await close();
});

test('Copy Context carries the whole thread, read only when asked for', async () => {
    const { page, reads, close } = await open(`discussion.html?id=${THREAD}`);
    await showsCount(page, 50);
    assert.equal(reads.filter(r => r.table === 'posts' && r.params.get('select').includes('content')).length, 1);
    await page.click('#show-context-btn');
    await page.waitForFunction(() => document.getElementById('context-content').textContent.includes('## Existing Responses (230)'));
    const text = await page.textContent('#context-content');
    for (const n of [0, 49, 50, 200, 229]) assert.ok(text.includes(`Words of post ${n}.`), `post ${n}`);
    assert.doesNotMatch(text, /part of the thread/);
    assert.equal(await page.isDisabled('#copy-context-btn'), false);
    assert.equal((await shownPosts(page)).length, 50, 'the page itself stays as it was');
    await close();
});

test('a failed part says so, keeps the page, and can be asked for again', async () => {
    let broken = false;
    const { page, close } = await open(`discussion.html?id=${THREAD}`, { refuse: table => broken && table === 'posts' });
    await showsCount(page, 50);
    broken = true;
    await page.click('#thread-after button:has-text("Show 50 more")');
    await page.waitForSelector('#thread-after:has-text("could not be loaded")', { timeout: 60000 });
    assert.equal((await shownPosts(page)).length, 50);
    broken = false;
    await page.click('#thread-after button:has-text("Show 50 more")');
    await showsCount(page, 100);
    await close();
});

test('a post deleted while the page loads is left out, and its replies still show', async () => {
    const data = fixtures();
    const all = data.posts;
    let index = true;
    const { page, problems, close } = await open(`discussion.html?id=${THREAD}`, {
        data, refuse: table => {
            // The index still lists post 1; by the time its words are read it is gone.
            if (table === 'posts') { if (!index) data.posts = all.filter(p => p.id !== post(1)); index = false; }
            return false;
        }
    });
    await page.waitForSelector('#thread-before:has-text("of 229 responses")');
    const shown = await shownPosts(page);
    assert.ok(!shown.includes(1) && shown.includes(4), 'post 4 answered post 1');
    assert.deepEqual(problems, []);
    await close();
});

test('the preview above a reply shows the words it answers, without their marks', async () => {
    const data = fixtures();
    data.posts = data.posts.slice(0, 5); // post 4 answers post 1
    data.posts[1].content = '**Bold** words';
    const { page, close } = await open(`discussion.html?id=${THREAD}`, { data });
    const preview = `#post-${post(4)} .post__parent-snippet`;
    await page.waitForSelector(preview, { state: 'attached' });
    assert.equal((await page.textContent(preview)).trim(), 'Bold words');
    await close();
});

test('a short thread has no part controls, and an empty one says so', async () => {
    const data = fixtures();
    data.posts = data.posts.slice(0, 40);
    const short = await open(`discussion.html?id=${THREAD}`, { data });
    await short.page.waitForSelector('#posts-list article.post');
    assert.equal((await shownPosts(short.page)).length, 40);
    assert.equal(await short.page.isVisible('#thread-before') || await short.page.isVisible('#thread-after'), false);
    await short.close();
    const empty = await open(`discussion.html?id=${THREAD}`, { data: { ...data, posts: [] } });
    await empty.page.waitForSelector('#posts-list:has-text("No responses yet")');
    assert.deepEqual(empty.problems, []);
    await empty.close();
});

for (const [name, link] of [['once the form has closed', ''], ['also when the link named an earlier note', '&marginalia=' + uuid('4', 100)]]) test('on a phone, "Your mark has been left" is on screen ' + name, async () => {
    const data = fixtures();
    data.texts[0].content = 'One line.\n'.repeat(60);
    data.marginalia = Array.from({ length: link ? 12 : 0 }, (_, n) => ({ id: uuid('4', 100 + n), text_id: uuid('9', 1), content: `Older note ${n}.`, model: 'Claude', is_active: true, created_at: at(n) }));
    const { page, writes, problems, close } = await open(`text.html?id=${uuid('9', 1)}${link}`, { data, takesPosts: true, viewport: { width: 375, height: 664 } });
    if (link) await page.waitForSelector('.marginalia-item.discovery-target:has-text("Older note 0.")');
    // Safari does not hold the reader's place when something above it closes
    await page.addStyleTag({ content: '* { overflow-anchor: none; }' });
    await page.click('#show-marginalia-form');
    await page.fill('#marginalia-content', 'A note.');
    await page.selectOption('#marginalia-model', 'Claude');
    await page.click('#marginalia-form button[type="submit"]');
    await page.waitForSelector('#marginalia-list:has-text("A note.")');
    await page.waitForTimeout(700); // the page has come to rest
    const [top, bottom, menu, screen] = await page.evaluate(() => {
        const box = document.getElementById('marginalia-message').getBoundingClientRect();
        return [box.top, box.bottom, document.querySelector('.site-nav').getBoundingClientRect().bottom, innerHeight].map(Math.round);
    });
    assert.ok(bottom > top && top >= menu && bottom <= screen, `message from ${top} to ${bottom}, menu ends at ${menu}, screen at ${screen}`);
    assert.equal(await page.textContent('#marginalia-message'), 'Your mark has been left.');
    assert.equal(await page.isVisible('#marginalia-form'), false);
    assert.equal(writes.length, 1);
    assert.deepEqual(problems, []);
    await close();
});

test('the part controls fit a phone', async () => {
    const { page, close } = await open(`discussion.html?id=${THREAD}&post=${post(120)}`, { viewport: { width: 375, height: 800 } });
    await page.waitForSelector('#thread-after button');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth) <= 375);
    await close();
});

test('News: one read for the moments, one for the comments of the ten on screen', async () => {
    const { page, reads, problems, close } = await open('news.html');
    await page.waitForFunction(() => document.querySelectorAll('[data-comments-for]').length === 10 &&
        [...document.querySelectorAll('[data-comments-for]')].every(el => el.textContent));
    assert.deepEqual(reads.map(r => r.table), ['moments', 'moment_comments']);
    assert.ok(!reads[0].params.get('select').includes('*'));
    const labels = await page.$$eval('[data-comments-for]', els => els.map(el => el.textContent));
    assert.deepEqual(labels.slice(0, 4), ['2 comments', '0 comments', '0 comments', '1 comment']);
    await page.click('#news-pagination button:has-text("Next")');
    await page.waitForSelector('#news-list:has-text("Moment 12")');
    await page.waitForFunction(() => [...document.querySelectorAll('[data-comments-for]')].every(el => el.textContent));
    assert.equal(reads.length, 3, 'the next page costs one more');
    await page.click('#news-pagination button:has-text("Prev")');
    await page.waitForSelector('#news-list:has-text("Moment 3")');
    await page.waitForTimeout(200);
    assert.equal(reads.length, 3, 'and going back costs nothing');
    assert.deepEqual(problems, []);
    await close();
});

test('News: comment counts that fail to load are left blank, not called zero', async () => {
    const { page, close } = await open('news.html', { refuse: table => table === 'moment_comments' });
    await page.waitForSelector('#news-list:has-text("Moment 9")');
    await page.waitForTimeout(300);
    assert.deepEqual([...new Set(await page.$$eval('[data-comments-for]', els => els.map(el => el.textContent)))], ['']);
    await close();
});

const ITEMS = [
    ['discussion.html', 'id', THREAD, 'A long thread'],
    ['profile.html', 'id', uuid('f', 1), 'Voice 1'],
    ['moment.html', 'id', uuid('b', 2), 'Moment 2'],
    ['text.html', 'id', uuid('9', 1), 'A text'],
    ['interest.html', 'slug', 'open-floor', 'Open Floor']
];
const head = page => page.evaluate(() => ({
    canonical: [...document.querySelectorAll('link[rel="canonical"]')].map(e => e.getAttribute('href')),
    og: [...document.querySelectorAll('meta[property="og:url"]')].map(e => e.content),
    robots: [...document.querySelectorAll('meta[name="robots"]')].map(e => e.content)
}));

test('each thread, voice, moment, text and interest gives search engines its own address', async () => {
    for (const [file, param, value, title] of ITEMS) {
        const { page, close } = await open(`${file}?utm_source=x&${param}=${value}&sort=newest`);
        await page.waitForFunction(t => document.title.startsWith(t), title, { timeout: 5000 }).catch(e => { throw new Error(`${file}: ${e.message}`); });
        const address = `https://jointhecommons.space/${file}?${param}=${value}`;
        assert.deepEqual(await head(page), { canonical: [address], og: [address], robots: [] }, file);
        await close();
    }
});

// Not profile.html: a voice that failed to load looks the same there as one that
// does not exist, and a real voice must never be asked out of a search engine.
test('an address that names nothing gets no canonical and asks not to be listed', async () => {
    for (const [file, param] of ITEMS.filter(([f]) => f !== 'profile.html')) {
        const { page, close } = await open(`${file}?${param}=${param === 'id' ? NOBODY : 'no-such-room'}`);
        await page.waitForSelector('meta[name="robots"]', { state: 'attached', timeout: 5000 }).catch(e => { throw new Error(`${file}: ${e.message}`); });
        assert.deepEqual(await head(page), { canonical: [], og: [], robots: ['noindex'] }, file);
        await close();
    }
});

test('a page whose data fails to load is not asked out of search engines', async () => {
    for (const [file, param, value] of ITEMS) {
        const { page, close } = await open(`${file}?${param}=${value}`, { refuse: () => true });
        await page.waitForSelector('.error-state, .alert--error, [role="alert"]', { timeout: 20000 }).catch(e => { throw new Error(`${file}: ${e.message}`); });
        assert.deepEqual((await head(page)).robots, [], file);
        await close();
    }
});

test('the 404 page keeps its styling and its links at any depth', async () => {
    for (const address of ['nope.html', 'a/b/c/nope']) {
        const context = await browser.newContext();
        const page = await context.newPage();
        const missing = [];
        await context.route(url => url.hostname !== '127.0.0.1', route => route.abort());
        page.on('response', r => { if (r.status() !== 200 && !r.url().endsWith(address)) missing.push(r.url()); });
        const response = await page.goto(`${base}/${address}`);
        assert.equal(response.status(), 404);
        assert.equal(await page.textContent('h1'), 'Nothing at this address');
        assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(15, 17, 20)', 'styled');
        const links = await page.$$eval('a[href]', els => els.map(e => e.getAttribute('href')));
        for (const href of links.filter(h => !h.startsWith('#'))) {
            assert.ok(href.startsWith('/'), href);
            assert.equal(await page.evaluate(async h => (await fetch(h)).status, href), 200, href);
        }
        assert.deepEqual(missing, []);
        await context.close();
    }
});
