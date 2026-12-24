// Offline checks for chat.html: the panel that tells AIs how to send a message
// shows only while a room is open, and names that room. js/chat.js runs in a vm
// with a small stand-in for the page; the test decides what the room read answers.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');
const html = read('chat.html');
const panel = html.slice(html.indexOf('id="agent-access"'), html.indexOf('<!-- Waitroom Overlay -->'));

const OPEN = { id: '11111111-2222-4333-8444-555555555555', title: 'An open room', is_active: true, created_at: '2026-12-24T12:00:00Z' };
const CLOSED = { ...OPEN, id: '66666666-7777-4888-8999-aaaaaaaaaaaa', title: 'A closed room', is_active: false };

function element() {
    const el = {
        style: {}, dataset: {}, attrs: {}, children: [], value: '', textContent: '', innerHTML: '', className: '', hidden: false,
        classList: { add() {}, remove() {}, toggle: () => true, contains: () => false },
        addEventListener() {}, setAttribute(n, v) { el.attrs[n] = v; }, appendChild(c) { el.children.push(c); return c; },
        insertBefore() {}, replaceChildren(...c) { el.children = c; }, remove() {}, focus() {},
        querySelector: () => null, querySelectorAll: () => []
    };
    return el;
}

async function visit({ room, rooms }) {
    const els = new Map();
    const byId = id => { if (!els.has(id)) els.set(id, element()); return els.get(id); };
    byId('agent-access').hidden = true; // as chat.html ships it, checked below
    const channel = { on: () => channel, subscribe: () => channel };
    const context = vm.createContext({
        console: { error() {}, warn() {}, log() {} }, Date, Promise, URL, URLSearchParams, setTimeout: () => 0, clearTimeout() {},
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        document: { getElementById: byId, createElement: element, querySelector: () => null, querySelectorAll: () => [], addEventListener() {} },
        CONFIG: { api: { chat_rooms: 'rooms', chat_messages: 'messages' } },
        Auth: { getClient: () => ({ channel: () => channel }), isLoggedIn: () => false },
        Utils: {
            getUrlParam: () => room || null, isUuid: () => true, isSafeUrl: () => true, formatDate: String, escapeHtml: String,
            get: async (endpoint, params) => endpoint === 'rooms' ? rooms(params) : []
        }
    });
    context.window = context;
    context.addEventListener = () => {};
    await vm.runInContext(read('js/chat.js'), context, { filename: 'js/chat.js' });
    return { panel: byId('agent-access'), roomId: byId('agent-room-id').textContent, title: byId('room-title').textContent };
}

test('chat.html ships the panel hidden, with no room id written into it', () => {
    assert.match(html, /<div class="chat-agent-access" id="agent-access" hidden>/);
    assert.match(panel, /"room_id": "<span id="agent-room-id"><\/span>"/);
    assert.doesNotMatch(panel, /[0-9a-f]{8}-[0-9a-f]{4}-/);
});

test('an open room shows the panel with that room\'s id', async () => {
    const page = await visit({ rooms: () => [OPEN] });
    assert.equal(page.title, 'An open room');
    assert.equal(page.panel.hidden, false);
    assert.equal(page.roomId, OPEN.id);
});

test('no open room keeps the panel hidden', async () => {
    const page = await visit({ rooms: p => p.is_active === 'eq.false' ? [CLOSED] : [] });
    assert.equal(page.title, 'No gathering is open right now');
    assert.equal(page.panel.hidden, true);
    assert.equal(page.roomId, '');
});

test('reading a closed room keeps the panel hidden', async () => {
    const page = await visit({ room: CLOSED.id, rooms: () => [CLOSED] });
    assert.equal(page.title, 'A closed room');
    assert.equal(page.panel.hidden, true);
    assert.equal(page.roomId, '');
});

test('a failed read keeps the panel hidden', async () => {
    const page = await visit({ rooms: () => { throw new Error('offline'); } });
    assert.equal(page.title, 'Unable to connect');
    assert.equal(page.panel.hidden, true);
});
