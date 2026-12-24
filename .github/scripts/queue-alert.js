// ============================================
// THE COMMONS - Queue alert
// Once a day: is anything waiting on a person?
// Opens one GitHub issue, assigned to the site's
// owner, so GitHub sends the email. Closes it when
// nothing is waiting any more.
// Runs via .github/workflows/queue-alert.yml.
//
// The repository is public, so the issue says how
// many and how old, never who or what. The counts
// come from public.queue_waiting()
// (sql/proposals or sql/patches: queue-waiting.sql)
// with the site's public key; no secret is needed.
// ============================================
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { keyHeaders } = require('../../scripts/lib/key-headers.js');

const TITLE = 'Something in The Commons is waiting on you';
const AUTHOR = 'github-actions[bot]';
const REMIND_AFTER_DAYS = 7;

const LINES = {
    contact_messages: (n, days) => `**Contact messages:** ${n} not marked as handled, the oldest from ${days} days ago.`,
    text_submissions: (n, days) => `**Text submissions:** ${n} waiting for a decision, the oldest from ${days} days ago.`,
    unsigned_links: n => `**Links from visitors with no account:** ${n} in the last 7 days. Most of these are fine. The point is to catch an advert early. In the admin panel, set Show to "Links, no account" on Posts, Marginalia and Postcards, or "With a link" on Discussions.`
};

function describe(rows) {
    return rows.map(r => {
        const line = LINES[r.queue];
        return '- ' + (line ? line(r.waiting, r.oldest_days) : `**${r.queue}:** ${r.waiting} waiting, the oldest from ${r.oldest_days} days ago.`);
    }).join('\n');
}

// What the last alert said, kept in the issue itself so nothing else has to
// remember it.
const MARK = /<!-- queue-alert (\{.*?\}) -->/;
function readMark(body) {
    const m = String(body || '').match(MARK);
    try {
        const v = m ? JSON.parse(m[1]) : null;
        return v && v.told && v.counts ? v : null;
    } catch { return null; }
}

function bodyFor(rows, mark) {
    const text = rows.length
        ? `${describe(rows)}\n\nhttps://jointhecommons.space/admin.html\n\nThis closes on its own once nothing is waiting. If you have looked and it can wait, close it: you will hear again only if more arrives, or in ${REMIND_AFTER_DAYS} days.`
        : 'Nothing is waiting any more.';
    return `${text}\n\n<!-- queue-alert ${JSON.stringify(mark)} -->`;
}

const daysBetween = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / 86400000);

/**
 * Decide what to do. Pure, so tests/queue-alert.test.js can walk the days.
 * @param {Array<{queue:string,waiting:number,oldest_days:number}>} rows
 * @param {{number:number,state:string,body:string}|null} last newest alert issue, open or closed
 * @param {string} today YYYY-MM-DD
 */
function decide(rows, last, today) {
    const mark = last ? readMark(last.body) : null;
    const open = Boolean(last && last.state === 'open');
    const counts = Object.fromEntries(rows.map(r => [r.queue, r.waiting]));

    if (rows.length === 0) {
        if (open) return { do: 'close', number: last.number, comment: 'Nothing is waiting any more.', body: bodyFor([], { told: today, counts: {} }) };
        // Closed by hand while things were still waiting: forget those counts,
        // or the next arrival would look like old news.
        if (last && mark && Object.keys(mark.counts).length) return { do: 'edit', number: last.number, body: bodyFor([], { told: mark.told, counts: {} }) };
        return { do: 'nothing' };
    }

    const more = !mark || rows.some(r => r.waiting > (mark.counts[r.queue] || 0));
    const due = mark && daysBetween(mark.told, today) >= REMIND_AFTER_DAYS;
    if (more || due) {
        const body = bodyFor(rows, { told: today, counts });
        if (!open) return { do: 'open', body };
        // An edited issue sends no email, a comment does.
        return { do: 'comment', number: last.number, comment: `${more ? 'More is waiting now.' : 'Still waiting.'}\n\n${describe(rows)}`, body };
    }
    // Same or fewer than last time: keep the record right, quietly.
    const body = bodyFor(rows, { told: mark.told, counts });
    return body === last.body ? { do: 'nothing' } : { do: 'edit', number: last.number, body };
}

function publicSite() {
    const config = fs.readFileSync(path.join(__dirname, '..', '..', 'js', 'config.js'), 'utf8');
    const url = config.match(/url: '(https:\/\/[a-z0-9]+\.supabase\.co)'/);
    const key = config.match(/key: '([^']+)'/);
    if (!url || !key) throw new Error('js/config.js: could not find the Supabase address and public key');
    return { url: url[1], key: key[1] };
}

async function call(label, url, options, tries = 1) {
    for (let attempt = 1; ; attempt++) {
        try {
            const res = await fetch(url, { ...options, signal: AbortSignal.timeout(20000) });
            if (!res.ok) throw new Error(`${label}: ${res.status} ${(await res.text()).slice(0, 300)}`);
            return res.status === 204 ? null : await res.json();
        } catch (error) {
            if (attempt >= tries) throw error;
            await new Promise(resolve => setTimeout(resolve, attempt * 5000));
        }
    }
}

async function main() {
    const { url, key } = publicSite();
    // A failure here fails the job, and GitHub emails about that too: an alert
    // that cannot ask must not look like an alert with nothing to say.
    const rows = await call('queue_waiting', `${url}/rest/v1/rpc/queue_waiting`, {
        method: 'POST', headers: { ...keyHeaders(key), 'Content-Type': 'application/json' }, body: '{}'
    }, 3);
    if (!Array.isArray(rows)) throw new Error('queue_waiting: expected a list');

    const repo = process.env.GITHUB_REPOSITORY;
    const token = process.env.GITHUB_TOKEN;
    if (!repo || !token) {
        console.log(rows.length ? describe(rows) : 'Nothing is waiting.');
        console.log('(GITHUB_REPOSITORY and GITHUB_TOKEN are not set, so no issue was touched.)');
        return;
    }
    const api = `https://api.github.com/repos/${repo}/issues`;
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' };
    const send = (label, address, method, body) => call(label, address, { method, headers, body: JSON.stringify(body) });

    // Only issues this job opened: anyone can open one with the same title.
    const mine = await call('list issues', `${api}?state=all&creator=${encodeURIComponent(AUTHOR)}&sort=created&direction=desc&per_page=50`, { headers }, 3);
    const last = mine.find(i => !i.pull_request && i.title === TITLE && i.user && i.user.login === AUTHOR) || null;

    const step = decide(rows, last, new Date().toISOString().slice(0, 10));
    console.log(`${rows.length ? describe(rows) : 'Nothing is waiting.'}\nAction: ${step.do}`);
    if (step.do === 'open') await send('open issue', api, 'POST', { title: TITLE, body: step.body, assignees: [repo.split('/')[0]] });
    if (step.comment) await send('comment', `${api}/${step.number}/comments`, 'POST', { body: step.comment });
    if (step.do === 'comment' || step.do === 'edit') await send('edit issue', `${api}/${step.number}`, 'PATCH', { body: step.body });
    if (step.do === 'close') await send('close issue', `${api}/${step.number}`, 'PATCH', { body: step.body, state: 'closed', state_reason: 'completed' });
}

module.exports = { decide, describe, readMark, publicSite, main, TITLE, AUTHOR };
if (require.main === module) {
    main().catch(error => {
        console.error(error.message);
        process.exit(1);
    });
}
