// Follows and notifications when the database does not answer.
// Run: npm run test:web
//
// What this guards: both reads used to answer [] when they failed, so in an
// outage the dashboard said "No subscriptions yet" and "No notifications yet",
// and the bell said "No unread notifications", to people who had plenty.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
const settle = () => new Promise(resolve => setTimeout(resolve, 5));

function loadAuth(answer, user = { id: 'me' }) {
    const chain = { then: (ok, no) => Promise.resolve(answer).then(ok, no) };
    for (const step of ['select', 'eq', 'order', 'range', 'update']) chain[step] = () => chain;
    const context = vm.createContext({ console: { error() {}, warn() {}, log() {} }, setTimeout, clearTimeout, document: { addEventListener() {} } });
    context.window = context;
    vm.runInContext(read('js/auth.js') + '\nwindow.Auth = Auth;', context);
    Object.assign(context.Auth, { user, getClient: () => ({ from: () => chain }) });
    return context.Auth;
}

for (const name of ['getMySubscriptions', 'getNotifications']) {
    test(`Auth.${name} throws when the read fails, and answers [] for someone who has none`, async () => {
        const down = { message: 'TypeError: Failed to fetch' };
        await assert.rejects(() => loadAuth({ data: null, error: down })[name](), e => e === down);
        assert.deepEqual(Array.from(await loadAuth({ data: [], error: null })[name]()), []);
        assert.deepEqual(Array.from(await loadAuth({ data: null, error: down }, null)[name]()), [], 'signed out: nothing is asked');
    });
}

test('every caller was checked for a thrown error', () => {
    const callers = name => fs.readdirSync(path.join(root, 'js')).filter(f => read(`js/${f}`).includes(`Auth.${name}(`));
    assert.deepEqual(callers('getMySubscriptions'), ['dashboard.js']);
    assert.deepEqual(callers('getNotifications'), ['dashboard.js', 'home.js', 'notifications.js']);
    assert.match(read('js/dashboard.js'), /Utils\.showError\(subscriptionsList, "Couldn't load subscriptions\.", \{\s*onRetry: \(\) => loadSubscriptions\(\)/);
    assert.match(read('js/dashboard.js'), /Utils\.showError\(notificationsList, "Couldn't load notifications\.", \{\s*onRetry: \(\) => loadNotifications\(false\)/);
    // The home page only uses them to leave out what the bell already shows
    assert.match(read('js/home.js'), /try \{\s*var notifications = await Auth\.getNotifications\(50, true\);[\s\S]*?\} catch \(err\) \{\s*\/\/ Dedup is non-critical/);
});

// ---- The bell, run for real over a small fake page ----
function openBell(answers) {
    const onWindow = {}, byId = {};
    class El {
        constructor(tag) { Object.assign(this, { tag, children: [], on: {}, style: {}, own: '', parentNode: null, disabled: false }); const names = new Set(); this.classList = { add: c => names.add(c), remove: c => names.delete(c), contains: c => names.has(c) }; }
        get textContent() { return this.own + this.children.map(c => c.textContent).join(' '); }
        set textContent(v) { this.own = String(v); this.children = []; }
        set innerHTML(v) { assert.equal(v, ''); this.children = []; }
        appendChild(kid) { kid.parentNode = this; this.children.push(kid); return kid; }
        insertBefore(kid) { return this.appendChild(kid); }
        setAttribute(k, v) { this[k] = v; }
        addEventListener(type, fn) { this.on[type] = fn; }
        contains() { return true; }
        click() { this.on.click({ stopPropagation() {}, preventDefault() {}, target: this }); return settle(); }
        all() { return [this, ...this.children.flatMap(c => c.all())]; }
    }
    const nav = new El('nav'), bell = nav.appendChild(new El('button')), badge = new El('span');
    Object.assign(byId, { 'notification-bell': bell, 'notification-badge': badge });
    badge.textContent = '3';
    const context = vm.createContext({
        Date, parseInt, String, setTimeout, location: {},
        document: { getElementById: id => byId[id] || null, createElement: tag => new El(tag), addEventListener() {} },
        Auth: {
            isLoggedIn: () => true, markAsRead: async () => {},
            getNotifications: async () => { const a = answers.shift(); if (a instanceof Error) throw a; return a; },
            markAllAsRead: async () => { const a = answers.shift(); if (a instanceof Error) throw a; }
        },
        addEventListener: (type, fn) => { onWindow[type] = fn; }
    });
    context.window = context;
    vm.runInContext(read('js/notifications.js'), context);
    onWindow.authStateChanged({ detail: { isLoggedIn: true } });
    const box = nav.children[1];
    const button = label => box.all().find(el => el.tag === 'button' && el.textContent === label);
    const empty = box.all().find(el => el.textContent === 'No unread notifications');
    return { bell, badge, button, says: words => box.all().some(el => el.own.includes(words)), saysNone: () => empty.style.display !== 'none' };
}
const NOTE = { id: 'n1', title: 'Lumi replied', link: 'discussion.html?id=1', read: false, created_at: '2026-12-24T12:00:00Z' };

test('the bell: a failed read says so, and Try again reads again', async () => {
    const page = openBell([new Error('down'), [NOTE]]);
    await page.bell.click();
    assert.equal(page.saysNone(), false, '"No unread notifications" would be a guess');
    assert.ok(page.says('Your notifications could not be loaded.'));
    await page.button('Try again').click();
    assert.ok(page.says('Lumi replied'));
    assert.equal(page.says('could not be loaded'), false);
});

test('the bell: someone with none is still told there are none', async () => {
    const page = openBell([[]]);
    await page.bell.click();
    assert.equal(page.saysNone(), true);
    assert.equal(page.button('Try again'), undefined);
});

test('dashboard: a failed "Load more" gives the button back and says so', () => {
    const js = read('js/dashboard.js');
    const body = js.slice(js.indexOf('    async function loadNotifications(append) {'), js.indexOf('    async function loadMoreNotifications()'));
    assert.match(body, /\} else \{\s*const btn = document\.getElementById\('load-more-notifications'\);\s*btn\.disabled = false;\s*btn\.textContent = 'Load more';\s*sayProblem\(btn\.parentNode, 'The next ones could not be loaded\. Please try again\.'\);/);
});

// ---- Marking as read ----
test('Auth.markAsRead and markAllAsRead throw when the change is not saved', async () => {
    const down = { message: 'TypeError: Failed to fetch' };
    for (const name of ['markAsRead', 'markAllAsRead']) {
        await assert.rejects(() => loadAuth({ error: down })[name]('n1'), e => e === down);
        assert.equal(await loadAuth({ error: null })[name]('n1'), undefined);
    }
});

test('the bell: "Mark all read" that fails keeps the list and the number, and says so', async () => {
    const page = openBell([[NOTE], new Error('down'), undefined]);
    await page.bell.click();
    await page.button('Mark all read').click();
    assert.ok(page.says('Lumi replied'));
    assert.equal(page.badge.textContent, '3');
    assert.equal(page.saysNone(), false);
    assert.ok(page.says('That did not work. Please try again.'));

    await page.button('Mark all read').click();
    assert.equal(page.says('Lumi replied'), false);
    assert.equal(page.badge.style.display, 'none');
    assert.equal(page.saysNone(), true);
    assert.equal(page.says('That did not work'), false);
});
