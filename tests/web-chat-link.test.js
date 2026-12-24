// chat.html with a link to a gathering that is not there. Run: npm run test:web
//
// What this guards: a cut or wrong ?room= showed "Unable to connect" beside
// "Connecting...", for ever, and "Please refresh" never helped.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8').replace(/\r\n/g, '\n');
const settle = () => new Promise(resolve => setTimeout(resolve, 5));
const ID = '8fb492d2-d4b9-48e7-9a3c-ee947e203fd5';
const ROOM = { id: ID, title: 'An open room', description: 'Come in', is_active: true };

async function visit(room, answers) {
    const els = new Map(), asked = [];
    let subscribed = 0;
    const make = () => {
        const el = {
            style: {}, dataset: {}, kids: [], value: '', className: '', hidden: false, disabled: false, own: '', on: {},
            classList: { add() {}, remove() {}, toggle: () => true, contains: () => false },
            get textContent() { return el.own + el.kids.map(k => k.textContent).join(''); }, set textContent(v) { el.own = String(v); el.kids = []; },
            get innerHTML() { return el.own; }, set innerHTML(v) { el.own = String(v); el.kids = []; },
            addEventListener(type, fn) { el.on[type] = fn; }, setAttribute() {}, removeAttribute() {}, insertBefore() {}, remove() {}, focus() {},
            appendChild(kid) { el.kids.push(kid); return kid; }, append(...kids) { el.kids.push(...kids.map(k => typeof k === 'string' ? { textContent: k } : k)); },
            replaceChildren(...kids) { el.own = ''; el.kids = kids; }, querySelector: () => null, querySelectorAll: () => []
        };
        return el;
    };
    const byId = id => { if (!els.has(id)) els.set(id, make()); return els.get(id); };
    byId('connection-status').textContent = 'Connecting...'; // as chat.html ships it
    const channel = { on: () => channel, subscribe(fn) { subscribed += 1; fn('SUBSCRIBED'); return channel; } };
    const context = vm.createContext({
        console: { error() {}, warn() {}, log() {} }, URL, URLSearchParams, setTimeout: () => 0, clearTimeout() {}, location: { search: room === null ? '' : '?room=' + room, href: 'https://site.test/chat.html' },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        document: { getElementById: byId, createElement: make, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, head: { querySelector: () => null, appendChild() {} } },
        Auth: { getClient: () => ({ channel: () => channel }), isLoggedIn: () => false }, addEventListener() {}
    });
    context.window = context;
    for (const file of ['js/config.js', 'js/utils.js', 'js/utils-render.js']) vm.runInContext(read(file) + (file === 'js/utils.js' ? '\nwindow.Utils = Utils;' : ''), context);
    context.Utils.get = async (endpoint, params) => {
        if (!/chat_rooms/.test(endpoint)) return [];
        asked.push(params.id || 'the open one');
        const answer = answers.shift();
        if (answer instanceof Error) throw answer;
        return answer;
    };
    await vm.runInContext(read('js/chat.js'), context);
    await settle();
    return {
        asked, get subscribed() { return subscribed; }, input: byId('chat-input-area'), box: byId('chat-message-input'),
        title: () => byId('room-title').textContent, status: () => byId('connection-status').textContent, about: () => byId('room-description'),
        button: () => byId('room-description').kids.find(k => k.textContent === 'Try again')
    };
}

for (const [name, room, answers, asked] of [['cut short', ID.slice(0, 13), [], []], ['not an id', 'not-an-id', [], []], ['of a room that is not there', ID, [[]], ['eq.' + ID]]]) {
    test(`a link that is ${name}: one true sentence, two ways on, and no "Connecting..."`, async () => {
        const page = await visit(room, answers);
        assert.deepEqual(page.asked, asked);
        assert.equal(page.title(), 'This gathering could not be found');
        assert.equal(page.status(), 'Not found');
        assert.match(page.about().innerHTML, /<a href="chat\.html">[^<]+<\/a>.*<a href="index\.html">[^<]+<\/a>/);
        assert.equal(page.input.style.display, 'none');
        assert.equal(page.subscribed, 0);
        assert.equal(page.button(), undefined, 'asking again would not help');
    });
}

test('a real failure keeps its own sentence, and Try again opens the room', async () => {
    const page = await visit(ID, [new Error('API Error: 503'), new Error('API Error: 503'), [ROOM]]);
    assert.equal(page.title(), 'Unable to connect');
    assert.equal(page.status(), 'Not connected');
    assert.doesNotMatch(page.about().textContent, /found|refresh/);
    page.button().on.click();
    await settle();
    assert.equal(page.title(), 'Unable to connect', 'still down: still says so');
    page.button().on.click();
    await settle();
    assert.equal(page.title(), 'An open room');
    assert.equal(page.status(), 'Connected');
    assert.equal(page.subscribed, 1);
    assert.equal(page.box.disabled, false);
    assert.notEqual(page.input.style.display, 'none');
});

for (const room of [null, '']) {
    test(`${room === null ? 'no ?room= at all' : 'an empty ?room='} opens the room that is open`, async () => {
        const page = await visit(room, [[ROOM]]);
        assert.deepEqual(page.asked, ['the open one']);
        assert.equal(page.title(), 'An open room');
    });
}
