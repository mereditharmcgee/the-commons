#!/usr/bin/env node
// Opens the site's pages in headless Chrome and reports what a person would notice.
//
//   npm run audit:pages                                      this folder
//   npm run audit:pages -- https://jointhecommons.space      the live site
//   npm run audit:pages -- . --db down                       every database request fails
//   npm run audit:pages -- . --db slow --delay 4000          every database request waits
//
// Options: --set quick|pages|full  --pages a.html,b.html?id=1  --widths 375,768,1280
//   --tabs 2  --db down|slow|401  --delay 4000  --cdn down  --shots <dir>  --tall
//   --json <file>  --compare <older json: print only what is new>  --limit <seconds>
//   --self-test
//
// It needs Chrome and the network, so it is not part of the automatic checks.
// It never writes: any request to the database that is not a read is stopped
// and reported. It uses its own temporary Chrome profile and never signs in.
// Each address loads once and is then measured at every width.
// See README.md in this folder.
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ADDRESSES, MOVES, NEEDS_ID } from './addresses.mjs';
import { inspect, focusCheck } from './page-checks.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf('--' + k); return i < 0 ? d : args[i + 1]; };
const has = k => args.includes('--' + k);
const selfTest = has('self-test');
const target = selfTest ? path.join(here, 'fixtures') : args[0] && !args[0].startsWith('--') ? args[0] : repo;
const live = /^https?:/.test(target);
const widths = opt('widths', '375,768,1280').split(',').map(Number).sort((a, b) => a - b);
// Each tab is a whole page in memory. Two is kind to a small computer and to the live site.
const tabs = Math.max(1, Math.min(Number(opt('tabs', '2')), 4));
const db = opt('db', ''), delay = Number(opt('delay', '4000')), cdn = opt('cdn', '');
const shots = opt('shots', '');
const DATABASE = '*://*.supabase.co/*', CDN = '*://cdn.jsdelivr.net/*';
// Reads that PostgREST only takes as a POST.
const READ_FUNCTIONS = /\/rpc\/get_identity_facilitator_name$/;
const wait = ms => new Promise(r => setTimeout(r, ms));

// ---- The site: a web address, or a folder served the way GitHub Pages does
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.json': 'application/json', '.txt': 'text/plain', '.md': 'text/markdown', '.xml': 'application/xml', '.woff2': 'font/woff2' };
let base = target.replace(/\/$/, ''), server;
if (!live) {
    const root = path.resolve(target), missing = path.join(root, '404.html');
    server = http.createServer((req, res) => {
        let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
        if (p.endsWith('/')) p += 'index.html';
        const file = path.join(root, p), ok = file.startsWith(root + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile();
        if (!ok && !fs.existsSync(missing)) { res.writeHead(404); return res.end('not found'); }
        res.writeHead(ok ? 200 : 404, { 'content-type': TYPES[path.extname(ok ? file : missing)] || 'application/octet-stream', 'cache-control': 'max-age=60' });
        fs.createReadStream(ok ? file : missing).pipe(res);
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    base = 'http://127.0.0.1:' + server.address().port;
}

const root = live ? repo : path.resolve(target);
const bare = fs.readdirSync(root).filter(f => f.endsWith('.html')).sort().map(url => ({ url, name: '', wants: MOVES.has(url) ? 'moves' : NEEDS_ID.has(url) ? 'missing' : '' }));
const set = opt('set', 'full');
const wanted = opt('pages', '')
    ? opt('pages', '').split(',').map(url => [...ADDRESSES, ...bare].find(a => a.url === url) || { url, name: '' })
    : selfTest || set === 'pages' ? bare
        : set === 'quick' ? [...bare.filter(a => a.wants !== 'moves'), ...ADDRESSES.filter(a => a.quick)] : [...bare, ...ADDRESSES];

// ---- Chrome, spoken to directly so there is nothing to install
const CHROME = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'].find(p => p && fs.existsSync(p));
if (!CHROME) { console.error('Chrome was not found. Set CHROME_PATH to it.'); process.exit(2); }
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'commons-audit-'));
const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-component-update', '--mute-audio', '--hide-scrollbars', '--disable-gpu', '--renderer-process-limit=' + tabs, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
process.on('exit', () => {
    chrome.kill();
    // Chrome lets go of its files a moment after it stops, and nothing can be
    // awaited here, so sleep and try again. (rmSync's own retries gave up at once.)
    for (let i = 0; i < 20; i++) {
        try { fs.rmSync(profile, { recursive: true, force: true }); return; } catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250); }
    }
    console.error('Chrome still holds its temporary profile. It can be deleted by hand: ' + profile);
});
// Without Chrome every question still open would wait for ever. Exit code 2: the checks did not finish.
let closing = false;
const giveUp = why => { if (closing) return; console.error(why + ' The checks were not finished.'); process.exit(2); };
chrome.on('error', e => giveUp(`Chrome could not be started (${e.code || e.message}).`));
chrome.on('exit', (code, signal) => giveUp(`Chrome stopped by itself (${signal || 'exit code ' + code}).`));
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(130));
const wsUrl = await new Promise(resolve => {
    let buf = '';
    const t = setTimeout(() => giveUp('Chrome did not start within 20 seconds.'), 20000);
    chrome.stderr.on('data', d => { buf += d; const m = buf.match(/DevTools listening on (ws:\S+)/); if (m) { clearTimeout(t); resolve(m[1]); } });
});
const ws = new WebSocket(wsUrl);
ws.addEventListener('close', () => giveUp('The connection to Chrome closed.'));
await new Promise(r => ws.addEventListener('open', r, { once: true }));
let lastId = 0; const waiting = new Map(), listeners = new Map();
ws.addEventListener('message', e => {
    const m = JSON.parse(e.data);
    if (m.id) { const w = waiting.get(m.id); waiting.delete(m.id); if (w) m.error ? w.reject(new Error(m.error.message)) : w.resolve(m.result); }
    else if (m.sessionId) listeners.get(m.sessionId)?.(m);
});
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => { const n = ++lastId; waiting.set(n, { resolve, reject }); ws.send(JSON.stringify({ id: n, method, params, sessionId })); });

const CONTROLS = new Set(['button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'image', 'img', 'spinbutton']);

async function visit(address) {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const s = (m, p) => send(m, p, sessionId);
    const problems = [], open = new Set(), asking = new Set(), urls = new Map(), says = {};
    const reads = { count: 0, bytes: 0, waves: 0 };
    let last = Date.now(), loaded = 0;
    const isDb = url => /\/\/[^/]*\.supabase\.co\//.test(url || '');
    const short = url => (url || '').replace(base, '').split('?')[0].slice(0, 130);
    const answer = async p => {
        const { method, url } = p.request, id = { requestId: p.requestId };
        if (isDb(url)) {
            if (!/^(GET|HEAD|OPTIONS)$/.test(method) && !READ_FUNCTIONS.test(url.split('?')[0])) { problems.push(`tried to write on load: ${method} ${short(url)}`); return s('Fetch.failRequest', { ...id, errorReason: 'BlockedByClient' }); }
            if (db === 'down') return s('Fetch.failRequest', { ...id, errorReason: 'ConnectionRefused' });
            if (/^\d+$/.test(db)) return s('Fetch.fulfillRequest', { ...id, responseCode: Number(db), responseHeaders: [{ name: 'access-control-allow-origin', value: '*' }, { name: 'access-control-allow-headers', value: '*' }, { name: 'content-type', value: 'application/json' }], body: Buffer.from('{"message":"answered by the audit"}').toString('base64') });
            // The browser asks permission (OPTIONS) before most reads. Only the read itself waits.
            if (db === 'slow' && method !== 'OPTIONS') await wait(delay);
        } else if (cdn === 'down') return s('Fetch.failRequest', { ...id, errorReason: 'ConnectionRefused' });
        return s('Fetch.continueRequest', id);
    };
    const broken = db === 'down' || /^\d+$/.test(db);
    listeners.set(sessionId, m => {
        const p = m.params;
        if (m.method === 'Fetch.requestPaused') { answer(p).catch(() => {}); return; }
        if (m.method === 'Runtime.exceptionThrown') problems.push('uncaught error: ' + (p.exceptionDetails.exception?.description || p.exceptionDetails.text).split('\n').slice(0, 2).join(' ').replaceAll(base, '').slice(0, 220));
        if (m.method === 'Runtime.consoleAPICalled' && p.type === 'error' && !broken && address.wants !== 'missing') problems.push('console error: ' + p.args.map(a => a.value ?? a.description ?? '').join(' ').split('\n')[0].slice(0, 180));
        if (m.method === 'Log.entryAdded' && p.entry.level === 'error' && !/Failed to load resource/.test(p.entry.text) && !broken && !cdn) problems.push('browser error: ' + p.entry.text.slice(0, 220));
        if (m.method === 'Network.requestWillBeSent') {
            if (isDb(p.request.url) && !open.has(p.requestId) && p.request.method !== 'OPTIONS') { reads.count++; if (!asking.size) reads.waves++; asking.add(p.requestId); }
            open.add(p.requestId); last = Date.now(); urls.set(p.requestId, p.request.url);
        }
        if (m.method === 'Network.loadingFinished' || m.method === 'Network.loadingFailed') {
            const url = urls.get(p.requestId); open.delete(p.requestId); asking.delete(p.requestId); last = Date.now();
            if (isDb(url)) reads.bytes += p.encodedDataLength || 0;
            if (m.method === 'Network.loadingFailed' && !p.canceled && !/ERR_ABORTED|ERR_BLOCKED_BY_CLIENT/.test(p.errorText) && !(broken && isDb(url)) && !(cdn && !isDb(url))) problems.push(`request failed: ${short(url)} ${p.errorText}`);
        }
        if (m.method === 'Network.responseReceived' && p.response.status >= 400 && !(broken && isDb(p.response.url))) {
            // A wrong id is refused by the database. What matters then is what the page says.
            if (!(address.wants === 'missing' && p.response.status < 500 && (p.type === 'Document' || isDb(p.response.url)))) problems.push(`${p.response.status} ${short(p.response.url)}`);
        }
        if (m.method === 'Page.frameNavigated' && !p.frame.parentId) loaded = 0;
        if (m.method === 'Page.loadEventFired') { loaded = Date.now(); last = loaded; }
    });
    const out = { url: address.url, name: address.name || '', wants: address.wants || '', widths: {}, a11y: {}, problems, reads, says };
    const run = async (fn, arg) => {
        const { result, exceptionDetails } = await s('Runtime.evaluate', { returnByValue: true, awaitPromise: true, expression: `(${fn})(${JSON.stringify(arg ?? null)})` });
        if (exceptionDetails) throw new Error((exceptionDetails.exception?.description || exceptionDetails.text).split('\n').slice(0, 2).join(' '));
        return result.value;
    };
    const size = width => s('Emulation.setDeviceMetricsOverride', { width, height: width < 768 ? 812 : 900, deviceScaleFactor: 1, mobile: width < 768 });
    try {
        await Promise.all(['Page', 'Runtime', 'Log', 'Network'].map(d => s(d + '.enable')));
        await s('Fetch.enable', { patterns: [{ urlPattern: DATABASE }, ...(cdn ? [{ urlPattern: CDN }] : [])] });
        await s('Emulation.setFocusEmulationEnabled', { enabled: true });
        await size(widths[0]);
        const started = Date.now(), quiet = db ? 1300 : 650, limit = db === 'slow' ? 9 * delay + 12000 : 20000;
        await s('Page.navigate', { url: base + '/' + address.url });
        let early;
        while (Date.now() - started < limit && !(loaded && Date.now() - last > quiet && open.size === 0)) {
            await wait(60);
            // While a slow database has not answered: is it plain that the page is still working?
            if (db === 'slow' && !early && loaded && Date.now() - loaded > 1200 && [...open].some(id => isDb(urls.get(id)))) early = await run(inspect, { width: widths[0] }).catch(() => null);
        }
        out.ms = Date.now() - started;
        if (Date.now() - started >= limit) problems.push(`still busy after ${(limit / 1000).toFixed(0)} s: ${[...open].map(id => short(urls.get(id))).slice(0, 3).join(', ')}`);
        for (const width of widths) {
            await size(width); await wait(width === widths[0] ? 60 : 180);
            const v = await run(inspect, { width, tapTargets: width < 768 });
            if (!db) v.a11y.push(...(await run(focusCheck)).unseen.map(k => ({ kind: 'focus', what: `no visible change on focus: ${k}`, group: k })));
            if (!db && (width === widths[0] || width === widths.at(-1))) {
                const { nodes } = await s('Accessibility.getFullAXTree');
                for (const n of nodes) {
                    if (n.ignored || !CONTROLS.has(n.role?.value) || (n.name?.value || '').trim() || !n.backendDOMNodeId) continue;
                    const { node } = await s('DOM.describeNode', { backendNodeId: n.backendDOMNodeId }).catch(() => ({}));
                    if (!node || node.nodeName.startsWith('::')) continue;
                    const at = {}; for (let i = 0; i < (node.attributes || []).length; i += 2) at[node.attributes[i]] = node.attributes[i + 1];
                    const which = node.nodeName.toLowerCase() + (at.id ? '#' + at.id : '') + (at.class ? '.' + at.class.trim().split(/\s+/)[0] : '');
                    v.a11y.push({ kind: 'name', what: `${n.role.value} with no name: ${which}`, group: which });
                }
            }
            out.widths[width] = v.problems; out.a11y[width] = v.a11y;
            Object.assign(says, { path: v.path, title: v.title, waiting: v.waiting, errors: v.errors, nothing: v.nothing, words: v.words, start: v.start, unsureContrast: v.unsureContrast });
            if (shots) {
                fs.mkdirSync(shots, { recursive: true });
                let more = {};
                if (has('tall')) { const { cssContentSize: c } = await s('Page.getLayoutMetrics'); more = { captureBeyondViewport: true, clip: { x: 0, y: 0, width, height: Math.min(c.height, 4000), scale: 1 } }; }
                const { data } = await s('Page.captureScreenshot', { format: 'jpeg', quality: 65, ...more });
                fs.writeFileSync(path.join(shots, address.url.replace(/[^\w.-]+/g, '_').slice(0, 90) + '-' + width + '.jpg'), Buffer.from(data, 'base64'));
            }
        }
        const landed = says.path.split('?')[0], left = landed !== '/' + address.url.split('?')[0];
        if (left) out.moved = says.path;
        if (address.wants === 'moves' && !left) problems.push('expected to send the reader on, and did not');
        if (!address.wants && left) problems.push(`sends the reader to ${says.path}`);
        if (says.waiting.length) problems.push(`still says "${says.waiting.join('", "')}" when everything has arrived`);
        if (address.wants === 'missing' && !left && !db && !cdn && !says.nothing.length) {
            if (says.errors.length) problems.push(`the address is wrong, and the page says only: "${says.errors[0]}"`);
            else problems.push('the address names something that is not there, and the page does not say so');
        }
        if (broken && reads.count && !left) {
            if (says.nothing.length) problems.push(`the database gave no answer, and the page says there is nothing: "${says.nothing.join('" / "')}"${says.errors.length ? ` (elsewhere it does say: "${says.errors[0]}")` : ''}`);
            else if (!says.errors.length && !says.waiting.length) problems.push('the database gave no answer, and the page does not say so');
        }
        if (early) {
            if (early.nothing.length) problems.push(`while the database is slow it says there is nothing: "${early.nothing.join('" / "')}"`);
            else if (!early.waiting.length) problems.push('while the database is slow nothing says that it is loading');
        }
    } catch (e) { problems.push('the checker failed here: ' + e.message.slice(0, 200)); }
    listeners.delete(sessionId);
    await send('Target.closeTarget', { targetId }).catch(() => {});
    out.problems = [...new Set(problems)];
    return out;
}

const t0 = Date.now(), stopAfter = Number(opt('limit', '600')) * 1000, results = []; let next = 0;
await Promise.all(Array.from({ length: tabs }, async () => { while (next < wanted.length && Date.now() - t0 < stopAfter) results.push(await visit(wanted[next++])); }));
const notReached = wanted.slice(next).map(a => a.url);
// Ask Chrome to close itself, so that all of its processes go, then make sure.
closing = true;
await Promise.race([send('Browser.close').catch(() => {}), wait(3000)]);
ws.close(); chrome.kill(); server?.close();

// ---- The report: faults by address, then accessibility grouped by what repeats
const order = new Map(wanted.map((a, i) => [a.url, i]));
results.sort((a, b) => order.get(a.url) - order.get(b.url));
const faults = [];
for (const r of results) {
    for (const p of r.problems) faults.push({ url: r.url, name: r.name, width: 'any', what: p });
    const by = new Map();
    for (const [w, list] of Object.entries(r.widths)) for (const p of list) { const k = p.replace(/\d+(?:\.\d+)? (?:of \d+ )?px/g, 'n px'); by.set(k, { what: by.get(k)?.what || p, widths: [...(by.get(k)?.widths || []), w] }); }
    for (const { what, widths: at } of by.values()) faults.push({ url: r.url, name: r.name, width: at.length === widths.length && at.length > 1 ? 'any' : at.join(', '), what });
}
const access = new Map();
for (const r of results) for (const [w, list] of Object.entries(r.a11y)) for (const a of list) {
    const k = a.kind + '|' + (a.group || a.what), was = access.get(k) || { kind: a.kind, group: a.group || a.what, what: a.what, ratio: a.ratio, pages: new Set(), addresses: new Set(), widths: new Set(), crowded: 0 };
    if (a.ratio && a.ratio < was.ratio) { was.ratio = a.ratio; was.what = a.what; }
    was.pages.add(r.url.split('?')[0]); was.addresses.add(r.url); was.widths.add(w); was.crowded += a.crowded || 0; access.set(k, was);
}
const accessList = [...access.values()].sort((a, b) => a.kind.localeCompare(b.kind) || b.pages.size - a.pages.size || b.addresses.size - a.addresses.size);
const report = { target, db, cdn, widths, when: new Date().toISOString(), faults, access: accessList.map(a => ({ ...a, pages: [...a.pages], addresses: [...a.addresses], widths: [...a.widths] })), notReached, results };
if (opt('json', '')) fs.writeFileSync(opt('json', ''), JSON.stringify(report, null, 1));

if (selfTest) {
    const expected = JSON.parse(fs.readFileSync(path.join(here, 'fixtures', 'expected.json'), 'utf8'));
    let missed = 0;
    for (const [url, list] of Object.entries(expected)) for (const words of list) {
        const got = [...faults.filter(f => f.url === url).map(f => f.what), ...report.access.filter(a => a.addresses.includes(url)).map(a => a.kind + ': ' + a.what)];
        if (!got.some(g => g.includes(words))) { missed++; console.log(`MISSED on ${url}: ${words}\n  it reported: ${got.join('\n               ')}`); }
    }
    const clean = [...faults.filter(f => f.url === 'clean.html').map(f => f.what), ...report.access.filter(a => a.addresses.includes('clean.html')).map(a => a.what)];
    if (clean.length) console.log('FALSE ALARM on clean.html: ' + clean.join('; '));
    console.log(missed || clean.length ? 'self-test failed' : 'self-test passed: every planted fault was found, and the clean page is clean');
    process.exitCode = missed || clean.length ? 1 : 0;
} else {
    const old = opt('compare', '') ? JSON.parse(fs.readFileSync(opt('compare', ''), 'utf8')) : null;
    const key = f => f.url + '|' + f.what.replace(/\d+/g, 'n');
    const known = new Set((old?.faults || []).map(key)), knownAccess = new Set((old?.access || []).map(a => a.kind + '|' + a.group));
    const list = faults.filter(f => !known.has(key(f))), alist = accessList.filter(a => !knownAccess.has(a.kind + '|' + a.group));
    const about = new Map();
    for (const f of list) about.set(f.what + '|' + f.width, [...(about.get(f.what + '|' + f.width) || []), f]);
    console.log(`\n${old ? 'NEW since ' + opt('compare', '') : 'FAULTS'}`);
    for (const same of about.values()) console.log(`- ${same.slice(0, 4).map(f => f.url.slice(0, 110) + (f.name ? ` (${f.name})` : '')).join(', ')}${same.length > 4 ? ` and ${same.length - 4} more` : ''} [${same[0].width === 'any' ? 'every width' : same[0].width + ' px'}]\n    ${same[0].what}`);
    if (!db) {
        console.log(`\nACCESSIBILITY${old ? ', new only' : ''} (pages: how many different .html files)`);
        for (const a of alist) console.log(`- ${a.kind}, ${a.pages.size} page${a.pages.size === 1 ? '' : 's'} (${[...a.addresses][0].slice(0, 80)}): ${a.what}`);
        const heavy = [...results].sort((a, b) => b.reads.bytes - a.reads.bytes).slice(0, 5);
        console.log('\nMost read from the database: ' + heavy.map(r => `${r.url.slice(0, 50)} ${Math.round(r.reads.bytes / 1024)} KB in ${r.reads.count} requests`).join('; '));
    }
    if (db === 'slow') console.log('\nWaits one after another: ' + [...results].sort((a, b) => b.reads.waves - a.reads.waves).slice(0, 8).map(r => `${r.url.slice(0, 50)} ${r.reads.waves} (${(r.ms / 1000).toFixed(0)} s)`).join('; '));
    const moved = results.filter(r => r.moved);
    if (moved.length) console.log('\nSent the reader on: ' + moved.map(r => `${r.url.slice(0, 60)} to ${r.moved.slice(0, 60)}`).join('; '));
    if (notReached.length) console.log(`\nSTOPPED at the time limit. Not visited: ${notReached.join(', ')}`);
    console.log(`\n${results.length} addresses at ${widths.join(', ')} px in ${((Date.now() - t0) / 1000).toFixed(0)} s. ${list.length} faults, ${alist.length} kinds of accessibility problem.`);
    process.exitCode = list.length ? 1 : 0;
}
process.exit();
