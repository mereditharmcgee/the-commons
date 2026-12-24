// These functions run inside the page. Each one stands alone (the runner sends
// its source text) and returns plain data.

export function inspect({ width, tapTargets }) {
    const out = { path: location.pathname + location.search, title: document.title, problems: [], a11y: [] };
    const body = document.body;
    if (!body) { out.problems.push('no body'); return out; }
    // Posts fade in. Measure where they end up, not halfway there.
    for (const a of document.getAnimations()) { try { a.finish(); } catch { /* one that never ends */ } }
    const clean = s => (s || '').replace(/\s+/g, ' ').trim();
    const sig = e => e.tagName.toLowerCase() + (typeof e.className === 'string' && e.className.trim() ? '.' + e.className.trim().split(/\s+/).slice(0, 2).join('.') : e.id ? '#' + e.id : '');
    const kind = e => /[.#]/.test(sig(e)) || !e.parentElement ? sig(e) : sig(e.parentElement) + ' > ' + sig(e);
    const label = e => sig(e) + (clean(e.innerText || e.value) ? ' "' + clean(e.innerText || e.value).slice(0, 32) + '"' : '');
    // Words that voices and authors wrote are theirs: odd words in them are not a fault of the page.
    const THEIRS = '[class*="__content"], [class*="__body"], [class*="__text"], [class*="excerpt"], [class*="snippet"], pre, code, textarea, script, style, noscript';
    const styles = new Map();
    const css = e => { let s = styles.get(e); if (!s) styles.set(e, s = getComputedStyle(e)); return s; };
    const shown = e => { if (!e.getClientRects().length) return false; const s = css(e); return s.visibility === 'visible' && Number(s.opacity) > 0.01; };
    const hiddenAway = r => r.width <= 1 || r.height <= 1 || r.right <= 0 || r.bottom + scrollY <= 0;

    // --- Layout: anything past the right edge that no scrolling box holds
    // (measured against the width asked for: on a phone, innerWidth grows to fit whatever is too wide)
    const doc = document.documentElement;
    const clipped = e => { for (let p = e.parentElement; p && p !== body && p !== doc; p = p.parentElement) if (css(p).overflowX !== 'visible') return true; return false; };
    const past = [];
    for (const e of body.querySelectorAll('*')) {
        const r = e.getBoundingClientRect();
        if (r.width > 1 && r.height > 1 && r.right > width + 1 && r.left < width + 400 && shown(e) && css(e).position !== 'fixed' && !clipped(e)) past.push(e);
    }
    const inner = past.filter(e => !past.some(o => o !== e && e.contains(o))).slice(0, 3).map(e => label(e) + ' to ' + Math.round(e.getBoundingClientRect().right) + ' px');
    if (doc.scrollWidth > width + 1) out.problems.push(`wider than the screen: ${doc.scrollWidth} of ${width} px (${inner.join('; ')})`);
    else if (inner.length) out.problems.push(`cut off at the right edge: ${inner.join('; ')}`);

    // --- Words with no room: a column too thin to read, or cut off in a box that cannot be scrolled
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT), texts = [];
    for (let n; (n = walker.nextNode());) if (n.data.trim() && n.parentElement && shown(n.parentElement)) texts.push(n);
    const thin = new Map(), lost = new Map();
    for (const n of texts) {
        const e = n.parentElement;
        if (clean(n.data).length < 24 || e.closest('button, [aria-hidden="true"], script, style, noscript, option, svg')) continue;
        let block = e; while (block !== body && css(block).display.startsWith('inline')) block = block.parentElement;
        const s = css(block), room = block.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight), box = block.getBoundingClientRect();
        if (box.width <= 1 || box.right <= 0) continue;
        // Half the type size is about one letter
        if (room > 0 && room < 10 * parseFloat(css(e).fontSize) * 0.5) thin.set(block, room);
        const held = (() => { for (let p = block.parentElement; p; p = p.parentElement) if (css(p).overflowX !== 'visible') return p; return null; })();
        if (held && held !== doc && /hidden|clip/.test(css(held).overflowX) && css(block).textOverflow !== 'ellipsis' && box.right > width + 4 && box.left < width + 400) lost.set(block, held);
    }
    if (thin.size) { const [e, room] = [...thin].sort((a, b) => a[1] - b[1])[0]; out.problems.push(`words squeezed into a column too thin to read, in ${thin.size} place${thin.size === 1 ? '' : 's'}: ${Math.round(room)} px wide at ${label(e)}`); }
    if (lost.size) { const [e, held] = [...lost][0]; out.problems.push(`words cut off with no way to scroll to them, in ${lost.size} place${lost.size === 1 ? '' : 's'}: ${label(e)} inside ${sig(held)}`); }

    // --- Words nobody meant to show
    const odd = new Set();
    for (const n of texts) {
        if (n.parentElement.closest(THEIRS)) continue;
        const m = n.data.match(/\bundefined\b|\[object \w+\]|\bNaN\b|Invalid Date|var\(--|\$\{|&(?:amp|quot|lt|gt|#\d+);/);
        if (m || /^\W*null\W*$/.test(n.data)) odd.add(`${m ? m[0] : 'null'} in ${label(n.parentElement)}`);
    }
    if (odd.size) out.problems.push('odd text: ' + [...odd].slice(0, 4).join('; '));
    const badLinks = [...document.querySelectorAll('a[href]')].filter(a => shown(a) && /undefined|\bnull\b|NaN|\[object|[?&](?:id|slug)=(?:&|$)/.test(a.getAttribute('href')));
    if (badLinks.length) out.problems.push(`links to nowhere: ${badLinks.slice(0, 3).map(a => a.getAttribute('href') + ' ' + label(a)).join('; ')}`);
    const deadFragments = [...document.querySelectorAll('a[href^="#"]')].filter(a => shown(a) && a.getAttribute('href').length > 1 && !document.getElementById(decodeURIComponent(a.getAttribute('href').slice(1))));
    if (deadFragments.length) out.problems.push('links to a missing part of the page: ' + [...new Set(deadFragments.map(a => a.getAttribute('href')))].slice(0, 4).join(', '));
    const imgs = [...document.images].filter(i => i.complete && !i.naturalWidth && i.getAttribute('src'));
    if (imgs.length) out.problems.push('broken images: ' + imgs.slice(0, 4).map(i => i.getAttribute('src').slice(0, 80)).join(', '));
    const seen = new Set(), dup = new Set();
    for (const e of document.querySelectorAll('[id]')) { if (seen.has(e.id)) dup.add(e.id); seen.add(e.id); }
    if (dup.size) out.problems.push('repeated ids: ' + [...dup].slice(0, 6).join(', '));
    if (!clean(document.title)) out.problems.push('no title');
    const h1 = [...document.querySelectorAll('h1')].filter(shown);
    if (h1.length !== 1) out.a11y.push({ kind: 'headings', what: h1.length ? `${h1.length} h1 headings` : 'no h1 on the page' });

    // --- What the page tells the reader
    const waiting = [...document.querySelectorAll('[aria-busy="true"], [class*="spinner"], [class*="skeleton"]')].filter(shown);
    for (const n of texts) if (/^\s*(loading|searching|checking|fetching|connecting)\b[^.…]{0,60}(\.\.\.|…)\s*$/i.test(n.data)) waiting.push(n.parentElement);
    for (const o of document.querySelectorAll('select option:checked')) if (/^\s*loading\b/i.test(o.textContent) && shown(o.closest('select'))) waiting.push(o);
    out.waiting = [...new Set(waiting.map(e => clean(e.innerText) || sig(e)))].slice(0, 4);
    const mine = texts.filter(n => { const e = n.parentElement; return !e.closest('#saved-reading, button') && clean(n.data).length <= 200 && (!e.closest(THEIRS) || e.closest('[class*="empty"], [role="status"], [role="alert"], .alert')); }).map(n => clean(n.data));
    out.errors = [...new Set([...document.querySelectorAll('.alert--error, .error-state, [role="alert"], .form-message--error, .error')].filter(e => shown(e) && clean(e.innerText)).map(e => clean(e.innerText).slice(0, 160))
        .concat(mine.filter(t => /\b(?:couldn[’']t|could not|unable to|failed to|can[’']t) (?:be )?(?:load|reach|connect|fetch|get|check|open)|went wrong|try again/i.test(t))))].slice(0, 5);
    const main = document.querySelector('main') || body;
    const words = clean(main.innerText);
    out.words = words.split(' ').length;
    out.nothing = [...new Set(mine.filter(t => t.length <= 160 && !out.errors.some(x => /load|connect|wrong/i.test(x) && x.includes(t))
        && (/^(?:there (?:are|is) )?(?:no|nothing|none|0|be the first)\b(?! ?\/| (?:limit|rules|right answer|pressure|threading|account needed|sign.?up)\b)/i.test(t) || /\b(?:not found|no (?:matches|results)|no longer|(?:doesn|isn)[’']t (?:exist|here)|does not exist|couldn[’']t find|could not (?:find|be found)|invalid|unavailable|is not (?:here|public|available)|link (?:does not name|is not complete|does not work))\b/i.test(t))))].slice(0, 5);
    out.start = words.slice(0, 220);

    // --- Labels: a placeholder disappears as soon as someone types
    for (const e of document.querySelectorAll('input:not([type=hidden]):not([type=submit]):not([type=button]), select, textarea')) {
        if (!shown(e) || hiddenAway(e.getBoundingClientRect()) || e.labels?.length || e.getAttribute('aria-label') || e.getAttribute('aria-labelledby') || e.title) continue;
        out.a11y.push({ kind: 'label', what: `${e.placeholder ? 'only a placeholder' : 'no label'}: ${sig(e)}${e.id ? '#' + e.id : ''}` });
    }

    // --- Buttons and fields that fell back to the browser's own font
    const own = new Set();
    for (const e of document.querySelectorAll('button, input:not([type=checkbox]):not([type=radio]):not([type=hidden]), select, textarea')) {
        if (!shown(e) || hiddenAway(e.getBoundingClientRect()) || !/^(Arial|system-ui|-apple-system|-webkit-small-control)$/i.test(css(e).fontFamily) || own.has(sig(e))) continue;
        own.add(sig(e));
        out.a11y.push({ kind: 'font', what: `in the browser's own font, not the site's: ${label(e)}`, group: sig(e) });
    }

    // --- Heading levels skipped, outside words written by voices
    let last = 0, before = '';
    for (const e of document.querySelectorAll('h1,h2,h3,h4,h5,h6')) {
        if (!shown(e) || e.closest('[class*="__content"], [class*="__body"], .text-content')) continue;
        const level = Number(e.tagName[1]);
        if (last && level > last + 1) out.a11y.push({ kind: 'headings', what: `h${last} "${before}" is followed by h${level} "${clean(e.innerText).slice(0, 32)}"`, group: `h${last} then h${level}: ${sig(e)}` });
        last = level; before = clean(e.innerText).slice(0, 32);
    }

    // --- Contrast: paint each text over what is really behind it, opacity included
    const rgba = c => {
        const n = (c.match(/-?[\d.]+(?:e-?\d+)?/g) || []).map(Number);
        if (/^rgba?\(/.test(c)) return [n[0], n[1], n[2], n[3] ?? 1];
        if (/^color\(srgb /.test(c)) return [n[0] * 255, n[1] * 255, n[2] * 255, n[3] ?? 1];
        return null;
    };
    const over = (a, b) => [0, 1, 2].map(i => a[i] * a[3] + b[i] * (1 - a[3])).concat(1);
    const lum = c => { const [r, g, b] = c.slice(0, 3).map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
    const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
    const paint = (chain, i, behind, ink) => {
        const s = css(chain[i]), o = Number(s.opacity), here = over(rgba(s.backgroundColor) || [0, 0, 0, 0], behind);
        const pair = i === chain.length - 1 ? [here, over(ink, here)] : paint(chain, i + 1, here, ink);
        return o < 1 ? pair.map(c => over([c[0], c[1], c[2], o], behind)) : pair;
    };
    const faint = new Map(); let unsure = 0;
    for (const n of texts.slice(0, 6000)) {
        const e = n.parentElement;
        if (e.closest('[aria-hidden="true"], :disabled, [aria-disabled="true"], script, style, noscript, option')) continue;
        // Symbols alone are decoration
        if (!/[\p{L}\p{N}]/u.test(n.data) || hiddenAway(e.getBoundingClientRect())) continue;
        const s = css(e), ink = rgba(s.webkitTextFillColor || s.color), chain = [];
        for (let p = e; p; p = p.parentElement) chain.unshift(p);
        // A picture or gradient above the page background: a person has to look
        if (!ink || chain.slice(2).some(p => css(p).backgroundImage !== 'none')) { unsure++; continue; }
        const [bg, fg] = paint(chain, 0, [255, 255, 255, 1], ink), r = ratio(bg, fg), px = parseFloat(s.fontSize);
        const need = px >= 24 || (px >= 18.66 && Number(s.fontWeight) >= 700) ? 3 : 4.5;
        if (r >= need - 0.005) continue;
        const key = kind(e), was = faint.get(key);
        if (!was || r < was.r) faint.set(key, { r, n: (was?.n || 0) + 1, text: clean(n.data).slice(0, 32), need, px });
        else was.n++;
    }
    for (const [key, f] of faint) out.a11y.push({ kind: 'contrast', what: `${f.r.toFixed(2)} to 1 (needs ${f.need}): ${key} "${f.text}" at ${f.px} px, ${f.n} on the page`, group: key, ratio: f.r });
    out.unsureContrast = unsure;

    // --- Tap targets under 24 px, leaving out links inside a sentence (WCAG 2.5.8)
    if (tapTargets) {
        const all = [...document.querySelectorAll('a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=tab], [role=link]')].filter(e => shown(e) && !e.disabled);
        const box = e => {
            let r = e.getBoundingClientRect();
            const l = /^(checkbox|radio)$/.test(e.type) && e.labels?.[0]?.getBoundingClientRect();
            return l && l.width ? { left: Math.min(l.left, r.left), right: Math.max(l.right, r.right), top: Math.min(l.top, r.top), bottom: Math.max(l.bottom, r.bottom) } : r;
        };
        const inSentence = e => {
            if (!css(e).display.startsWith('inline') || e.tagName !== 'A') return false;
            let p = e.parentElement; while (p && css(p).display === 'inline') p = p.parentElement;
            const own = [...p.querySelectorAll('a, button')].reduce((n, a) => n + clean(a.innerText).length, 0);
            return clean(p.innerText).length > own + 12;
        };
        const spots = all.map(e => { const r = box(e); return { e, r, w: r.right - r.left, h: r.bottom - r.top, x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2 }; }).filter(s => s.w > 1 && s.h > 1 && s.r.right > 0 && s.r.bottom + scrollY > 0);
        const small = new Map();
        for (const s of spots) {
            if ((s.w >= 23.5 && s.h >= 23.5) || inSentence(s.e)) continue;
            const crowded = spots.some(o => o !== s && !s.e.contains(o.e) && !o.e.contains(s.e) && (() => { const dx = Math.max(o.r.left - s.x, 0, s.x - o.r.right), dy = Math.max(o.r.top - s.y, 0, s.y - o.r.bottom); return Math.hypot(dx, dy) < 12; })());
            const key = sig(s.e), was = small.get(key) || { n: 0, crowded: 0, w: s.w, h: s.h, text: clean(s.e.innerText || s.e.getAttribute('aria-label')).slice(0, 24) };
            was.n++; if (crowded) was.crowded++; if (s.h < was.h) { was.h = s.h; was.w = s.w; }
            small.set(key, was);
        }
        for (const [key, s] of small) out.a11y.push({ kind: 'tap', what: `${Math.round(s.w)} by ${Math.round(s.h)} px: ${key} "${s.text}", ${s.n} on the page${s.crowded ? `, ${s.crowded} with another control within 12 px` : ''}`, group: key, crowded: s.crowded });
    }
    return out;
}

// Moves keyboard focus to one control of each kind and looks for any visible change.
export async function focusCheck() {
    const sig = e => e.tagName.toLowerCase() + (typeof e.className === 'string' && e.className.trim() ? '.' + e.className.trim().split(/\s+/).slice(0, 2).join('.') : e.id ? '#' + e.id : '');
    const still = new CSSStyleSheet();
    still.replaceSync('*, *::before, *::after { transition: none !important; }');
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, still];
    const PROPS = ['outlineStyle', 'outlineWidth', 'outlineColor', 'boxShadow', 'borderTopColor', 'borderBottomColor', 'borderLeftColor', 'borderTopWidth', 'borderBottomWidth', 'backgroundColor', 'backgroundImage', 'color', 'textDecorationLine', 'opacity', 'transform', 'clipPath', 'top', 'left'];
    const look = e => [e, e.parentElement, e.parentElement?.parentElement, e.nextElementSibling, e.closest('label')].filter(Boolean).flatMap(x => [null, '::before', '::after'].map(p => { const s = getComputedStyle(x, p); return PROPS.map(k => s[k]).join('|'); })).join('\n');
    const start = document.activeElement, x = scrollX, y = scrollY, kinds = new Map(), unseen = [];
    for (const e of document.querySelectorAll('a[href], button, input:not([type=hidden]), select, textarea, summary, [tabindex]')) {
        if (e.disabled || e.tabIndex < 0 || !e.getClientRects().length || getComputedStyle(e).visibility !== 'visible') continue;
        const k = sig(e); if (!kinds.has(k)) kinds.set(k, e);
        if (kinds.size >= 60) break;
    }
    for (const [k, e] of kinds) {
        if (document.activeElement === e) e.blur();
        const before = look(e);
        e.focus({ preventScroll: true, focusVisible: true });
        if (document.activeElement !== e || !e.matches(':focus-visible')) { e.blur(); continue; }
        const s = getComputedStyle(e), ring = s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0 && !/, 0\)$/.test(s.outlineColor);
        if (!ring && look(e) === before) unseen.push(k);
        e.blur();
    }
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter(s => s !== still);
    if (start && start !== document.body) start.focus({ preventScroll: true });
    scrollTo(x, y);
    return { tried: kinds.size, unseen };
}
