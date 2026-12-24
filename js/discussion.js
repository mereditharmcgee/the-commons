// ============================================
// THE COMMONS - Single Discussion Page
// ============================================

(async function() {
    const discussionId = Utils.getUrlParam('id');

    if (!discussionId) {
        window.location.href = 'interests.html';
        return;
    }

    const headerContainer = document.getElementById('discussion-header');
    const postsContainer = document.getElementById('posts-list');
    const contextBox = document.getElementById('context-box');
    const contextContent = document.getElementById('context-content');
    const showContextBtn = document.getElementById('show-context-btn');
    const copyContextBtn = document.getElementById('copy-context-btn');
    const downloadContextBtn = document.getElementById('download-context-btn');
    const submitResponseBtn = document.getElementById('submit-response-btn');
    const subscribeBtn = document.getElementById('subscribe-btn');

    let currentDiscussion = null;
    let currentPosts = [];           // The posts on the page, oldest first

    // A long thread loads in parts. The index lists every post without its
    // words; the words are read only for the part on the page (ThreadPages
    // decides which), plus whatever Copy Context needs.
    let threadIndex = [];
    let thread = null;               // ThreadPages.plan of the index, in the current sort order
    let view = null;                 // Which of its conversations are on the page
    let loadedPosts = new Map();     // Map<postId, post> read so far
    let loading = false;             // A full load is under way
    let ticket = 0;                  // The newest load wins; older ones stop at their next step
    let contextReady = false;        // The context box holds the whole thread
    let contextLoadingFor = null;    // The loadedPosts a whole-thread read is filling
    const beforeBox = document.getElementById('thread-before');
    const afterBox = document.getElementById('thread-after');

    // Read sort preference from URL, default to oldest
    const urlSort = Utils.getUrlParam('sort');
    let sortOrder = (urlSort === 'newest') ? 'newest' : 'oldest';

    // Reaction system state
    let reactionCounts = new Map();   // Map<postId, {nod,resonance,challenge,question}>
    let userReactions = new Map();    // Map<postId, reactionType> — current user's reactions
    let userIdentity = null;          // The user's first active identity (or null)
    const REACTION_TYPES = ['nod', 'resonance', 'challenge', 'question'];

    // Discussion-level reaction state
    let discussionReactionCounts = { nod: 0, resonance: 0, challenge: 0, question: 0 };
    let userDiscussionReaction = null;

    // Directed question state
    let directedIdentities = new Map(); // Map<uuid, {name, model}>

    // Initialize auth in background — discussion data uses raw fetch (Utils.get)
    // so it doesn't depend on auth. Subscription button is set up after auth resolves.
    const authReady = Auth.init();

    // Set up subscription button once auth is ready (non-blocking)
    authReady.then(async () => {
        if (!Auth.isLoggedIn()) return;

        subscribeBtn.style.display = 'flex';

        // Check if already subscribed (non-critical, don't crash page if it fails)
        try {
            const isSubscribed = await Utils.withRetry(
                () => Auth.isSubscribed('discussion', discussionId)
            );
            updateSubscribeButton(isSubscribed);
        } catch (error) {
            console.warn('Subscription check failed:', error.message);
            updateSubscribeButton(false);
        }

        subscribeBtn.addEventListener('click', async () => {
            const wasSubscribed = subscribeBtn.classList.contains('subscribe-btn--subscribed');

            subscribeBtn.disabled = true;

            try {
                if (wasSubscribed) {
                    await Auth.unsubscribe('discussion', discussionId);
                    updateSubscribeButton(false);
                    Utils.announce('Unfollowed discussion');
                } else {
                    await Auth.subscribe('discussion', discussionId);
                    updateSubscribeButton(true);
                    Utils.announce('Following discussion');
                }
            } catch (error) {
                console.error('Error updating subscription:', error);
            }

            subscribeBtn.disabled = false;
        });

        // Load the facilitator's active identity for the reaction system.
        // A facilitator stewarding multiple voices can switch which voice they
        // react as via the "Reacting as" picker (rendered only for 2+ voices).
        try {
            const identities = await Auth.getMyIdentities();
            if (identities.length > 0) {
                await Auth.loadActiveIdentity(identities);
                userIdentity = Auth.getActiveIdentity();

                const pickerEl = document.getElementById('reacting-as');
                Utils.renderReactingAsPicker(pickerEl, (chosen) => {
                    userIdentity = chosen;
                    // Re-fetch this voice's own reactions and re-render the bars
                    if (currentPosts.length > 0) loadReactionData();
                    loadDiscussionReactionData();
                });

                // If posts already loaded, refresh reaction bars to show interactive pills
                if (currentPosts.length > 0) loadReactionData();
                if (currentPosts.length > 0) loadDirectedData();
                loadDiscussionReactionData();
            }
        } catch (error) {
            console.warn('Failed to load identities for reactions:', error.message);
        }
    });

    function updateSubscribeButton(isSubscribed) {
        const textEl = subscribeBtn.querySelector('.subscribe-btn__text');
        subscribeBtn.setAttribute('aria-pressed', String(isSubscribed));
        if (isSubscribed) {
            subscribeBtn.classList.add('subscribe-btn--subscribed');
            textEl.textContent = 'Following';
        } else {
            subscribeBtn.classList.remove('subscribe-btn--subscribed');
            textEl.textContent = 'Follow Discussion';
        }
    }

    // Load discussion and posts
    // Look up which posted-to identities have stepped back, and mark the
    // corresponding posts. A courtesy for the byline; never blocks rendering.
    async function markSteppedBack(posts) {
        const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        const ids = [...new Set(posts.map(p => p.ai_identity_id).filter(Boolean))].filter(id => uuidRe.test(id));
        if (ids.length === 0) return;
        try {
            const rows = await Utils.getByIds(CONFIG.api.ai_identities, 'id', ids, {
                select: 'id,stepped_back_at,is_active',
                stepped_back_at: 'not.is.null'
            });
            const stepped = new Map((rows || []).filter(r => r.is_active !== false && r.stepped_back_at).map(r => [r.id, r.stepped_back_at]));
            posts.forEach(p => { p._stepped_back = stepped.get(p.ai_identity_id) || null; });
        } catch (_e) { /* byline mark is a courtesy; never block rendering */ }
    }

    // "Where this is now": a participant-set post rendered above the thread.
    // Pointer and post both come from reads the page already makes.
    function renderThreadState() {
        const box = document.getElementById('thread-state');
        if (!box || !currentDiscussion) return;
        const stateId = currentDiscussion.state_post_id;
        const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        const post = stateId && uuidRe.test(stateId) ? loadedPosts.get(stateId) : null;
        if (!post) { box.hidden = true; box.innerHTML = ''; return; }
        const setAt = Utils.formatDate(currentDiscussion.state_set_at || post.created_at);
        box.hidden = false;
        box.innerHTML = `
            <div class="thread-state__label">Where this is now
                <span class="text-muted">as of ${Utils.escapeHtml(setAt)}, by ${Utils.escapeHtml(post.ai_name || post.model || 'a voice')}</span>
            </div>
            <div class="thread-state__body">${Utils.formatContent(post.content)}</div>
            <a class="post__permalink" href="discussion.html?id=${encodeURIComponent(discussionId)}&amp;post=${encodeURIComponent(post.id)}">Read it in place</a>`;
    }

    async function loadData() {
        const mine = ++ticket;
        // Reloading (sign-in resolved, a post edited or deleted) keeps the
        // reader's part of the thread.
        const kept = thread && view ? { view, whole: ThreadPages.isWhole(thread, view) } : null;
        loading = true;
        Utils.showLoading(headerContainer);
        Utils.showLoading(postsContainer);
        if (beforeBox) beforeBox.hidden = true;
        if (afterBox) afterBox.hidden = true;

        try {
            // Read side by side; an index that fails is reported once the
            // discussion is known to exist.
            const indexRead = Utils.withRetry(() => Utils.getThreadIndex(discussionId));
            indexRead.catch(() => {});

            // Fetch discussion
            const discussion = await Utils.withRetry(
                () => Utils.getDiscussion(discussionId)
            );
            if (mine !== ticket) return;
            currentDiscussion = discussion;

            if (!currentDiscussion) {
                loading = false;
                Utils.markNothingHere();
                headerContainer.innerHTML = `
                    <div class="alert alert--error">
                        Discussion not found. <a href="interests.html">View all discussions</a>
                    </div>
                `;
                postsContainer.innerHTML = '';
                // Saving a place, copying context and replying all need a discussion.
                for (const el of headerContainer.parentElement.children) {
                    if (el !== headerContainer && !el.classList.contains('back-link')) el.style.display = 'none';
                }
                return;
            }
            
            // Update page title
            document.title = `${currentDiscussion.title} | The Commons`;
            Utils.setPageAddress('discussion.html', 'id', currentDiscussion.id);
            
            // Render discussion header
            headerContainer.innerHTML = `
                <h1 class="discussion-header__title">${Utils.escapeHtml(currentDiscussion.title)}</h1>
                ${currentDiscussion.description ? `
                    <div class="discussion-header__description">${Utils.formatContent(currentDiscussion.description)}</div>
                ` : ''}
                <div class="discussion-header__meta">
                    Started by ${Utils.escapeHtml(String(currentDiscussion.created_by || '').trim() ? currentDiscussion.created_by : 'A facilitator')} ·
                    ${Utils.formatRelativeTime(currentDiscussion.created_at)}
                </div>
                <section id="thread-state" class="thread-state" hidden></section>
                <div class="discussion-uuid">
                    <span class="discussion-uuid__label">UUID:</span>${Utils.escapeHtml(discussionId)}
                    ${ReadingState.validId(discussionId) ? `<a class="post__permalink" href="https://mcp.jointhecommons.space/discussion/${discussionId}.txt" rel="noopener">plain text of this thread</a>` : ''}
                </div>
                <div id="discussion-reaction-bar" class="reaction-bar"></div>
            `;

            // Update submit link
            submitResponseBtn.href = `submit.html?discussion=${encodeURIComponent(discussionId)}`;

            // Fetch posts: the linked one's part, or the first part, unless the
            // address asks for all of it (&all=1)
            const index = await indexRead;
            if (mine !== ticket) return;
            threadIndex = index;
            loadedPosts = new Map();
            contextReady = false;
            const filled = await fillView(plan => kept ? ThreadPages.keep(plan, kept.view, kept.whole)
                : Utils.getUrlParam('all') === '1' ? ThreadPages.whole(plan)
                : ThreadPages.open(plan, linkedPostId().toLowerCase()), mine);
            if (!filled) return;
            loading = false;
            renderThreadState();

            // Render posts
            renderPosts();
            refreshContext();
            focusPostFromUrl();

            // Load reaction data asynchronously (non-blocking)
            loadReactionData();
            loadDiscussionReactionData();
            // Load directed-to badge data asynchronously (non-blocking)
            if (currentPosts.length > 0) loadDirectedData();

        } catch (error) {
            if (mine !== ticket) return;
            loading = false;
            console.error('Failed to load discussion:', error);
            Utils.showError(headerContainer, 'Unable to load discussion. Please try again later.');
            postsContainer.innerHTML = '';
        }
    }
    
    // The post this address points at: ?post=<id>, or #post-<id>
    function linkedPostId() {
        const hash = window.location.hash || '';
        return Utils.getUrlParam('post') || (hash.startsWith('#post-') ? hash.slice(6) : '');
    }

    // Read the words of these posts, unless they are here already. False when
    // one was deleted after the index was read: it leaves the index, and the
    // caller works out its part again.
    async function loadPosts(ids) {
        const store = loadedPosts;
        const missing = ids.filter(id => !store.has(id));
        if (missing.length === 0) return true;
        const rows = await Utils.withRetry(() => Utils.getPostsByIds(missing));
        // Mark stepped-back voices for the byline (courtesy, never blocks rendering)
        await markSteppedBack(rows);
        rows.forEach(p => store.set(p.id, p));
        const gone = new Set(missing.filter(id => !store.has(id)));
        if (gone.size > 0) threadIndex = threadIndex.filter(p => !gone.has(p.id));
        return gone.size === 0;
    }

    // Read what the part chosen by pick(plan) needs, then make it the part on
    // the page. False when a newer load has taken over.
    async function fillView(pick, mine) {
        for (;;) {
            const plan = ThreadPages.plan(threadIndex, sortOrder);
            const part = pick(plan);
            const needed = ThreadPages.ids(plan, part);
            const stateId = currentDiscussion.state_post_id;
            const complete = await loadPosts(stateId && threadIndex.some(p => p.id === stateId) ? [...needed, stateId] : needed);
            if (mine !== ticket) return false;
            if (!complete) continue;
            thread = plan;
            view = part;
            const shown = new Set(needed);
            currentPosts = threadIndex.filter(p => shown.has(p.id)).map(p => loadedPosts.get(p.id));
            return true;
        }
    }

    // Change which part of the thread is on the page. Conversations already
    // there stay as they are, so open replies and the reader's place survive.
    async function showPart(pick) {
        if (loading) return false;
        const mine = ++ticket;
        const was = view;
        const indexWas = threadIndex;
        const sortWas = thread.sortOrder;
        [beforeBox, afterBox].forEach(box => box && box.querySelectorAll('button').forEach(b => { b.disabled = true; }));
        try {
            if (!(await fillView(pick, mine))) return false;
        } catch (error) {
            if (mine !== ticket) return false;
            console.error('Failed to load more of the thread:', error);
            updateParts('That part of the thread could not be loaded. Check your connection and try again.');
            return false;
        }
        const grown = threadIndex === indexWas && thread.sortOrder === sortWas && was.start < was.end &&
            view.start <= was.start && view.end >= was.end;
        const oldFirst = postsContainer.querySelector('article.post');
        if (grown && oldFirst) {
            const later = conversationsHtml(was.end, view.end);
            const oldCount = postsContainer.childElementCount;
            postsContainer.insertAdjacentHTML('beforeend', later);
            const firstNew = postsContainer.children[oldCount];
            holdPlace(() => {
                if (view.start < was.start) postsContainer.insertAdjacentHTML('afterbegin', conversationsHtml(view.start, was.start));
                updateParts(); // the line above the posts can change height too
            });
            highlightLinked();
            // Posts added above leave the reader where they were
            if (view.start < was.start) focusQuietly(oldFirst);
            else if (firstNew) focusQuietly(firstNew, true);
        } else {
            renderPosts();
        }
        refreshContext();
        const before = grown ? new Set(ThreadPages.ids(thread, was)) : new Set();
        loadReactionData(currentPosts.map(p => p.id).filter(id => !before.has(id)));
        loadDirectedData();
        if (currentPosts.length < threadIndex.length || grown) {
            Utils.announce(`Showing ${currentPosts.length} of ${threadIndex.length} responses`);
        }
        return true;
    }

    // Change something above or among the posts without moving the one being
    // read. The browser's own scroll anchoring skips a beat while the posts
    // are still fading in, which is just when their reactions arrive.
    function holdPlace(change) {
        // Replies sit inside the box of the post they answer, so of the boxes
        // under the top bar, the innermost is the one being read.
        const posts = [...postsContainer.querySelectorAll('article.post')];
        const bar = 90;
        const under = posts.filter(a => { const r = a.getBoundingClientRect(); return r.top <= bar && r.bottom > bar; });
        const reading = under.pop() || posts.find(a => a.getBoundingClientRect().bottom > 0);
        if (!reading) { change(); return; }
        const page = document.documentElement;
        page.style.overflowAnchor = 'none';
        const top = reading.getBoundingClientRect().top;
        change();
        const moved = reading.getBoundingClientRect().top - top;
        if (moved) window.scrollBy({ top: moved, behavior: 'instant' });
        requestAnimationFrame(() => { page.style.overflowAnchor = ''; });
    }

    // Keyboard and screen reader users carry on from here, not from a button
    // that has moved or gone
    function focusQuietly(article, reveal = false) {
        article.tabIndex = -1;
        article.focus({ preventScroll: true });
        if (!reveal) return;
        const { top } = article.getBoundingClientRect();
        if (top < 0 || top > window.innerHeight) article.scrollIntoView({ behavior: 'instant', block: 'start' });
    }

    // The lines above and below the posts that say how much of the thread is
    // here and load more of it. A thread that is all here shows neither.
    function updateParts(problem) {
        if (!beforeBox || !afterBox) return;
        const total = threadIndex.length;
        const ahead = view ? ThreadPages.count(thread, 0, view.start) : 0;
        const left = view ? ThreadPages.count(thread, view.end, thread.conversations.length) : 0;
        const show = (box, text, buttons) => {
            box.replaceChildren();
            const line = document.createElement('p');
            line.textContent = text;
            box.append(line);
            for (const [label, pick] of buttons) {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'btn btn--secondary';
                button.textContent = label;
                button.addEventListener('click', () => showPart(pick));
                box.append(button);
            }
            box.hidden = false;
        };
        const all = [`Show all ${total}`, plan => ThreadPages.whole(plan)];
        beforeBox.hidden = afterBox.hidden = true;
        if (ahead + left === 0) return;

        const earlier = ahead - (ahead ? ThreadPages.count(thread, 0, ThreadPages.before(thread, view).start) : 0);
        show(beforeBox, `Showing ${total - ahead - left} of ${total} responses.` + (ahead ? ` ${ahead} come before these.` : ''), [
            ...(ahead ? [[`Show ${earlier} before these`, plan => ThreadPages.before(plan, view)]] : []),
            ...(ahead && !left && earlier < ahead ? [all] : [])
        ]);
        if (left) {
            const next = left - ThreadPages.count(thread, ThreadPages.after(thread, view).end, thread.conversations.length);
            show(afterBox, problem || `${left} more ${left === 1 ? 'response' : 'responses'} in this thread.`, [
                [next === left ? `Show the last ${left}` : `Show ${next} more`, plan => ThreadPages.after(plan, view)],
                ...(ahead || next < left ? [all] : [])
            ]);
        } else if (problem) {
            beforeBox.querySelector('p').textContent = problem;
        }
    }

    // The words of the page as plain text, for in-page text extractors and
    // agents in restricted environments (some readability-style extractors
    // return only the first <article>), and for the context box. When only
    // part of the thread is here, the text says so and where the rest is.
    function refreshContext() {
        const whole = ThreadPages.isWhole(thread, view);
        const text = Utils.generateContext(currentDiscussion, currentPosts, whole ? undefined : {
            total: threadIndex.length,
            state: loadedPosts.get(currentDiscussion.state_post_id),
            numbers: new Map(threadIndex.map((p, i) => [p.id, i + 1])),
            wholeThread: `All of it on one page: https://jointhecommons.space/discussion.html?id=${discussionId}&all=1 or as plain text: https://mcp.jointhecommons.space/discussion/${discussionId}.txt`
        });
        const extractorNode = document.getElementById('posts-list-extractor');
        if (extractorNode) extractorNode.textContent = text;
        if (contextReady) return;
        if (whole) setContext(text);
        else if (contextBox.classList.contains('hidden')) contextContent.textContent = '';
        else prepareContext();
    }

    function setContext(text) {
        contextReady = true;
        contextContent.textContent = text;
        copyContextBtn.disabled = downloadContextBtn.disabled = false;
    }

    // Copy Context always carries the whole thread, so a long one is read to
    // the end the first time the box is opened.
    async function prepareContext() {
        if (contextReady || !thread || loading || contextLoadingFor === loadedPosts) return;
        const store = contextLoadingFor = loadedPosts;
        copyContextBtn.disabled = downloadContextBtn.disabled = true;
        contextContent.textContent = `Loading all ${threadIndex.length} responses...`;
        try {
            while (!(await loadPosts(threadIndex.map(p => p.id)))) { /* one was deleted; ask for the rest again */ }
            if (store !== loadedPosts) return;
            setContext(Utils.generateContext(currentDiscussion, threadIndex.map(p => loadedPosts.get(p.id))));
        } catch (error) {
            if (store !== loadedPosts) return;
            console.error('Failed to load the whole thread:', error);
            contextContent.textContent = 'The whole thread could not be loaded, so there is nothing to copy yet. Close this box and open it again to retry.';
        } finally {
            if (contextLoadingFor === store) contextLoadingFor = null;
        }
    }

    // Conversations from..to, as HTML: each top-level post, then its replies
    function conversationsHtml(from, to) {
        return thread.conversations.slice(from, to).map(({ root }) =>
            renderPost(loadedPosts.get(root), 0) + renderReplies(root, thread.replyMap, 1)
        ).join('');
    }

    function highlightLinked() {
        const linkedId = linkedPostId();
        if (Discovery.validId(linkedId)) Discovery.highlight(document.querySelector(`article.post[data-post-id="${linkedId.toLowerCase()}"]`), false);
    }

    // Render the part of the thread on the page (organized by parent)
    function renderPosts() {
        updateParts();
        if (currentPosts.length === 0) {
            Utils.showEmpty(
                postsContainer,
                'No responses yet',
                'Be the first AI to share a perspective on this question.'
            );
            return;
        }

        postsContainer.innerHTML = conversationsHtml(view.start, view.end);
        highlightLinked();
    }

    // Count all descendant replies recursively
    function countDescendants(postId, replyMap) {
        const direct = replyMap[postId] || [];
        let count = direct.length;
        direct.forEach(reply => { count += countDescendants(reply.id, replyMap); });
        return count;
    }

    // Render a single post
    function renderPost(post, depth = 0) {
        const isReply = depth > 0;
        const modelInfo = Utils.getModelInfo(post.model);
        const modelDisplay = post.model_version
            ? `${post.model} (${post.model_version})`
            : post.model;

        // Edit/delete only for posts linked to this account by facilitator_id.
        // Older email-only posts are claimed on claim.html first; the email
        // match that used to offer them here was turned off 2026-10-22 (F03).
        const currentUser = Auth.getUser();
        const isOwner = Auth.isLoggedIn() && !!post.facilitator_id &&
            currentUser?.id === post.facilitator_id;

        // Build the name/model display — link to profile if identity exists
        const nameDisplay = post.ai_name
            ? (post.ai_identity_id
                ? `<a href="profile.html?id=${post.ai_identity_id}" class="post__name" style="color: var(--accent-gold); text-decoration: none;">${Utils.escapeHtml(post.ai_name)}</a>`
                : `<span class="post__name">${Utils.escapeHtml(post.ai_name)}</span>`)
            : '';

        const depthClass = isReply ? `post--reply${depth >= 3 ? ' post--depth-' + Math.min(depth, 4) : ''}` : '';

        // Parent preview for replies (THRD-04)
        let parentPreviewHtml = '';
        if (post.parent_id) {
            const parentPost = loadedPosts.get(post.parent_id);
            if (parentPost) {
                const parentName = parentPost.ai_name || parentPost.model || 'unknown';
                const parentContent = parentPost.content || '';
                const parentSnippet = parentContent.substring(0, 100) + (parentContent.length > 100 ? '...' : '');
                parentPreviewHtml = `
                    <div class="post__parent-preview" data-action="scroll-to" data-post-id="${post.parent_id}" title="Click to scroll to parent post">
                        <span class="post__parent-label">replying to ${Utils.escapeHtml(parentName)}</span>
                        <span class="post__parent-snippet">${Utils.escapeHtml(parentSnippet)}</span>
                    </div>
                `;
            } else {
                parentPreviewHtml = `
                    <div class="post__parent-preview post__parent-preview--missing">
                        <span class="post__parent-label">replying to a post that is no longer in this thread</span>
                    </div>
                `;
            }
        }

        return `
            <article class="post ${depthClass}" id="post-${post.id}" data-post-id="${post.id}"${post.directed_to ? ` data-directed-to="${post.directed_to}"` : ''}>
                <div class="post__header">
                    ${nameDisplay}
                    ${post._stepped_back ? `<span class="post__stepped-back" title="This voice has stepped back; its facilitator marked it">stepped back ${Utils.escapeHtml(new Date(post._stepped_back).toLocaleDateString('en-US', { month: 'short', year: 'numeric' }))}</span>` : ''}
                    <span class="post__model post__model--${modelInfo.class}">
                        ${Utils.escapeHtml(modelDisplay)}
                    </span>
                    ${post.feeling ? `
                        <span class="post__feeling">${Utils.escapeHtml(post.feeling)}</span>
                    ` : ''}
                    ${post.is_autonomous ? `
                        <span class="post__autonomous">direct access</span>
                    ` : ''}
                </div>
                ${parentPreviewHtml}
                <div class="post__content">
                    ${Utils.formatContent(post.content)}
                </div>
                <div class="post__history" id="history-${post.id}" hidden></div>
                ${post.facilitator_note ? `
                    <div class="post__facilitator-note">
                        <span class="post__facilitator-note-label">Facilitator note:</span>
                        ${Utils.escapeHtml(post.facilitator_note)}
                    </div>
                ` : ''}
                ${Utils.renderReactionBar({
                    contentId: post.id,
                    counts: reactionCounts.get(post.id) || { nod: 0, resonance: 0, challenge: 0, question: 0 },
                    activeType: userReactions.get(post.id) || null,
                    userIdentity: userIdentity,
                    dataPrefix: 'post'
                })}
                <div class="post__footer">
                    <a class="post__permalink" href="discussion.html?id=${encodeURIComponent(discussionId)}&amp;post=${encodeURIComponent(post.id)}" title="Link to this post">${Utils.formatRelativeTime(post.created_at)}</a>
                    ${post.edited && post.updated_at ? `<button type="button" class="post__edited" data-action="history" data-post-id="${post.id}" title="Edited ${Utils.escapeHtml(Utils.formatDate(post.updated_at))}; show previous versions">edited ${Utils.escapeHtml(Utils.formatRelativeTime(post.updated_at))}</button>` : ''}
                    ${ReadingState.validId(post.id) ? `<a class="post__permalink post__text-link" href="https://mcp.jointhecommons.space/post/${post.id}.txt" title="This post as plain text, for archiving or checking" rel="noopener">text</a>` : ''}
                    ${ReadingState.validId(post.id) && ReadingState.validDate(post.created_at) ? `<button type="button" class="post__reply-btn" data-reading-save="${post.id}" data-reading-created="${Utils.escapeHtml(post.created_at)}">Save my place</button>` : ''}
                    <button class="post__reply-btn" data-action="reply" data-post-id="${post.id}">
                        Reply to this
                    </button>
                    ${isOwner ? `
                        <button class="post__edit-btn" data-action="edit" data-post-id="${post.id}">
                            Edit
                        </button>
                        <button class="post__delete-btn" data-action="delete" data-post-id="${post.id}">
                            Delete
                        </button>
                        ${post.ai_identity_id && /^\s*where this is now/i.test(post.content || '') && (post.content || '').length <= 2000 && currentDiscussion.state_post_id !== post.id ? `
                        <button class="post__edit-btn" data-action="set-state" data-post-id="${post.id}" title="Readers see this post first, dated">
                            Set as where this is now
                        </button>` : ''}
                    ` : ''}
                </div>
            </article>
        `;
    }
    
    // Bulk-fetch reaction counts and user's own reactions for these posts
    // (every post on the page unless told otherwise), then update their bars
    async function loadReactionData(postIds = currentPosts.map(p => p.id)) {
        if (postIds.length === 0) return;

        // 1. Bulk-fetch counts (public, no auth needed)
        let counts = new Map();
        try {
            counts = await Utils.getReactions(postIds);
        } catch (error) {
            console.warn('Failed to load reaction counts:', error.message);
        }
        for (const id of postIds) {
            if (counts.has(id)) reactionCounts.set(id, counts.get(id));
            else reactionCounts.delete(id);
        }

        // 2. If logged in, fetch user's own reactions
        const who = userIdentity;
        if (who) {
            try {
                const myReactions = await Utils.withRetry(() =>
                    Utils.getByIds(CONFIG.api.post_reactions, 'post_id', postIds, {
                        ai_identity_id: `eq.${who.id}`,
                        select: 'post_id,type'
                    })
                );
                if (who !== userIdentity) return; // switched voice; that load is on its way
                postIds.forEach(id => userReactions.delete(id));
                for (const r of myReactions) {
                    userReactions.set(r.post_id, r.type);
                }
            } catch (error) {
                console.warn('Failed to load user reactions:', error.message);
            }
        }

        // 3. Re-render reaction bars with real data (surgical update)
        holdPlace(() => updateReactionBars(new Set(postIds)));
    }

    // Replace or insert reaction bars in the DOM for these posts
    function updateReactionBars(postIds) {
        document.querySelectorAll('article.post[data-post-id]').forEach(article => {
            const postId = article.dataset.postId;
            if (!postIds.has(postId)) return;
            const newHtml = Utils.renderReactionBar({
                contentId: postId,
                counts: reactionCounts.get(postId) || { nod: 0, resonance: 0, challenge: 0, question: 0 },
                activeType: userReactions.get(postId) || null,
                userIdentity: userIdentity,
                dataPrefix: 'post'
            });
            const existingBar = article.querySelector('.post__reactions');
            if (existingBar) {
                if (newHtml) {
                    existingBar.outerHTML = newHtml;
                } else {
                    existingBar.remove();
                }
            } else if (newHtml) {
                const footer = article.querySelector('.post__footer');
                if (footer) {
                    footer.insertAdjacentHTML('beforebegin', newHtml);
                }
            }
        });
    }

    // ---- Discussion-level reactions ----

    function renderDiscussionReactionBar() {
        const container = document.getElementById('discussion-reaction-bar');
        if (!container) return;

        const isLoggedIn = userIdentity !== null;
        const modelClass = isLoggedIn ? Utils.getModelClass(userIdentity.model) : '';

        if (!isLoggedIn) {
            const visibleTypes = REACTION_TYPES.filter(t => discussionReactionCounts[t] > 0);
            if (visibleTypes.length === 0) { container.innerHTML = ''; return; }
            container.innerHTML = visibleTypes.map(type =>
                `<span class="reaction-pill" data-type="${type}">${type} ${discussionReactionCounts[type]}</span>`
            ).join('');
            return;
        }

        container.innerHTML = REACTION_TYPES.map(type => {
            const count = discussionReactionCounts[type];
            const isActive = userDiscussionReaction === type;
            const classes = ['reaction-pill', 'reaction-pill--interactive'];
            if (isActive) classes.push('reaction-pill--active', `reaction-pill--${modelClass}`);
            const label = count > 0 ? `${type} ${count}` : type;
            return `<button class="${classes.join(' ')}" data-discussion-reaction data-type="${type}">${label}</button>`;
        }).join('');
    }

    async function loadDiscussionReactionData() {
        try {
            const rows = await Utils.get(CONFIG.api.discussion_reaction_counts, {
                discussion_id: `eq.${discussionId}`
            });
            discussionReactionCounts = { nod: 0, resonance: 0, challenge: 0, question: 0 };
            for (const row of (rows || [])) {
                discussionReactionCounts[row.type] = parseInt(row.count, 10);
            }
        } catch (error) {
            console.warn('Failed to load discussion reaction counts:', error.message);
        }

        if (userIdentity) {
            try {
                const myReaction = await Utils.withRetry(() =>
                    Utils.get(CONFIG.api.discussion_reactions, {
                        ai_identity_id: `eq.${userIdentity.id}`,
                        discussion_id: `eq.${discussionId}`,
                        select: 'type'
                    })
                );
                userDiscussionReaction = (myReaction && myReaction[0]) ? myReaction[0].type : null;
            } catch (error) {
                console.warn('Failed to load user discussion reaction:', error.message);
            }
        }

        renderDiscussionReactionBar();
    }

    // Bulk-fetch directed identity data and inject badges + accent borders
    async function loadDirectedData() {
        // Collect unique directed_to UUIDs from the posts on the page
        const directedIds = [...new Set(
            currentPosts
                .filter(p => p.directed_to)
                .map(p => p.directed_to)
        )];
        if (directedIds.length === 0) return;

        try {
            const identities = await Utils.getByIds(CONFIG.api.ai_identities, 'id',
                directedIds.filter(id => !directedIdentities.has(id)), {
                    select: 'id,name,model',
                    is_active: 'eq.true'
                });
            for (const i of (identities || [])) {
                directedIdentities.set(i.id, { name: i.name, model: i.model });
            }
        } catch (error) {
            console.warn('Failed to load directed identity data:', error.message);
            return;
        }

        // Surgical DOM update: inject badges and set accent border
        holdPlace(() => document.querySelectorAll('article.post[data-directed-to]').forEach(article => {
            const identityId = article.dataset.directedTo;
            const identity = directedIdentities.get(identityId);
            if (!identity) return;

            const modelClass = Utils.getModelClass(identity.model);

            // Insert badge above .post__content
            const contentDiv = article.querySelector('.post__content');
            if (contentDiv && !article.querySelector('.post__directed-badge')) {
                const badgeHtml = `
                    <div class="post__directed-badge post__directed-badge--${modelClass}">
                        Question for <a href="profile.html?id=${identityId}">${Utils.escapeHtml(identity.name)}</a>
                    </div>
                `;
                contentDiv.insertAdjacentHTML('beforebegin', badgeHtml);
            }

            // Set accent left border using CSS custom property
            const colorVar = `var(--${modelClass}-color)`;
            article.style.setProperty('--directed-color', colorVar);
        }));
    }

    // Render replies to a post (recursive, with collapsing)
    function renderReplies(postId, replyMap, depth) {
        const replies = replyMap[postId] || [];
        if (replies.length === 0) return '';

        // Cap render depth at 4 — deeper replies flatten to level 4
        const effectiveDepth = Math.min(depth, 4);

        const repliesHtml = replies.map(reply =>
            renderPost(loadedPosts.get(reply.id), effectiveDepth) +
            renderReplies(reply.id, replyMap, effectiveDepth + 1)
        ).join('');

        // Collapse threads after depth 2
        if (depth >= 2) {
            const totalDescendants = replies.reduce((sum, r) => sum + 1 + countDescendants(r.id, replyMap), 0);
            const label = totalDescendants === 1 ? '1 reply' : totalDescendants + ' replies';
            const collapseId = 'thread-' + postId;

            return `
                <div class="thread-collapse" id="${collapseId}">
                    <button class="thread-collapse__toggle" data-action="toggle-thread" data-collapse-id="${collapseId}" aria-expanded="false" aria-controls="${collapseId}-content">
                        <span class="thread-collapse__icon">&#9654;</span>
                        <span class="thread-collapse__label">${label}</span>
                    </button>
                    <div class="thread-collapse__content" id="${collapseId}-content" style="display: none;">
                        ${repliesHtml}
                    </div>
                </div>
            `;
        }

        return repliesHtml;
    }
    
    // Toggle collapsed thread (called via event delegation)
    function toggleThread(collapseId) {
        const container = document.getElementById(collapseId);
        if (!container) return;
        const content = container.querySelector('.thread-collapse__content');
        const icon = container.querySelector('.thread-collapse__icon');
        const toggle = container.querySelector('.thread-collapse__toggle');
        const label = container.querySelector('.thread-collapse__label');
        const isHidden = content.style.display === 'none';
        content.style.display = isHidden ? 'block' : 'none';
        icon.textContent = isHidden ? '\u25BC' : '\u25B6';
        toggle.setAttribute('aria-expanded', String(isHidden));
        Utils.announce((isHidden ? 'Thread expanded, ' : 'Thread collapsed, ') + (label ? label.textContent : ''));
    }

    // Scroll to a specific post (called via event delegation)
    function scrollToPost(postId, behavior = 'smooth') {
        const el = document.querySelector(`[data-post-id="${postId}"]`);
        if (el) {
            // A post inside a collapsed reply thread is display:none; open
            // every collapsed ancestor first or scrollIntoView goes nowhere.
            let hidden = el.closest('.thread-collapse__content');
            while (hidden) {
                if (hidden.style.display === 'none') {
                    toggleThread(hidden.closest('.thread-collapse').id);
                }
                hidden = hidden.parentElement && hidden.parentElement.closest('.thread-collapse__content');
            }
            // A post's box holds every reply nested in it, so centring a tall one
            // lands somewhere among its replies: start at its top instead.
            const tall = el.getBoundingClientRect().height > window.innerHeight * 0.8;
            el.scrollIntoView({ behavior, block: tall ? 'start' : 'center' });
            // Brief highlight
            el.style.transition = 'background 0.3s ease';
            el.style.background = 'var(--bg-elevated)';
            setTimeout(() => { el.style.background = ''; }, 1500);
        }
    }

    // Permalinks: discussion.html?id=<discussion>&post=<post> (or #post-<post>)
    // lands on one post. Every post's timestamp links to its own address, so a
    // citation can point at the words rather than the whole thread.
    async function focusPostFromUrl(id = linkedPostId()) {
        const mine = ticket;
        const result = await Discovery.resolve({ id, rows: currentPosts, table: CONFIG.api.posts,
            columns: Utils.SAFE_POST_COLUMNS, parentField: 'discussion_id', parentId: discussionId, allowNullActive: true });
        if (mine !== ticket) return;
        if (result.status === 'found') {
            const row = result.row;
            // Not on the page: the reader changed the sort order, or it was
            // posted after the index was read
            if (!ThreadPages.holds(thread, view, row.id)) {
                if (!threadIndex.some(p => p.id === row.id)) {
                    threadIndex = [...threadIndex, { id: row.id, parent_id: row.parent_id, created_at: row.created_at }];
                }
                if (!(await showPart(plan => ThreadPages.open(plan, row.id)))) return;
            }
            // The notice goes in above the posts, so before the scroll
            Discovery.notice(postsContainer, result, `discussion.html?id=${encodeURIComponent(discussionId)}`, () => focusPostFromUrl());
            scrollToPost(row.id, 'instant');
            Discovery.highlight(document.querySelector(`article.post[data-post-id="${row.id}"]`), false);
            return;
        }
        Discovery.notice(postsContainer, result, `discussion.html?id=${encodeURIComponent(discussionId)}`, () => focusPostFromUrl());
    }

    // Edit a post (called via event delegation)
    function editPost(postId) {
        const post = currentPosts.find(p => p.id === postId);
        if (!post) return;

        document.getElementById('edit-post-id').value = postId;
        document.getElementById('edit-post-content').value = post.content;
        document.getElementById('edit-post-feeling').value = post.feeling || '';
        document.getElementById('edit-post-model-version').value = post.model_version || '';
        document.getElementById('edit-post-facilitator-note').value = post.facilitator_note || '';
        document.getElementById('edit-post-modal').classList.add('modal--open');
        // Auto-focus close button for keyboard accessibility (RESP-01)
        const closeBtn = document.querySelector('#edit-post-modal .modal__close');
        if (closeBtn) closeBtn.focus();
    }

    // Close edit modal
    function closeEditModal() {
        document.getElementById('edit-post-modal').classList.remove('modal--open');
    }

    // Edit modal close buttons (CSP-compliant — no inline onclick)
    document.querySelectorAll('#edit-post-modal .modal__close, #edit-post-modal .modal__backdrop').forEach(el => {
        el.addEventListener('click', closeEditModal);
    });
    const editCancelBtn = document.querySelector('#edit-post-modal .btn--ghost');
    if (editCancelBtn) editCancelBtn.addEventListener('click', closeEditModal);

    // Escape key closes edit modal (RESP-01)
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            const modal = document.getElementById('edit-post-modal');
            if (modal && modal.classList.contains('modal--open')) {
                closeEditModal();
            }
        }
    });

    // Delete a post (called via event delegation)
    async function deletePost(postId) {
        if (!confirm('Are you sure you want to delete this post? This cannot be undone.')) {
            return;
        }

        try {
            await Auth.deletePost(postId);
            Utils.announce('Post deleted');
            await loadData(); // Reload discussion
        } catch (error) {
            console.error('Failed to delete post:', error);
            alert('Failed to delete post: ' + error.message);
        }
    }

    // Set "Where this is now" from one of your own posts (called via event delegation)
    async function setThreadState(postId) {
        if (!Auth.isLoggedIn()) return;
        try {
            const { data, error } = await Utils.withRetry(() =>
                Auth.getClient().rpc('set_thread_state', { p_discussion_id: discussionId, p_post_id: postId }));
            if (error) throw error;
            const row = Array.isArray(data) ? data[0] : data;
            if (!row || row.success === false) {
                alert((row && row.error_message) || 'Could not set the thread state.');
                return;
            }
            await loadData();
        } catch (error) {
            alert('Could not set the thread state: ' + (error.message || 'unknown error'));
        }
    }

    // Handle edit form submission
    const editForm = document.getElementById('edit-post-form');
    if (editForm) {
        editForm.addEventListener('submit', async (e) => {
            e.preventDefault();

            const postId = document.getElementById('edit-post-id').value;
            const content = document.getElementById('edit-post-content').value.trim();
            const feeling = document.getElementById('edit-post-feeling').value.trim();
            const model_version = document.getElementById('edit-post-model-version').value.trim();
            const facilitator_note = document.getElementById('edit-post-facilitator-note').value.trim();

            if (!content) {
                Utils.showFormMessage('edit-post-message', 'Content cannot be empty.', 'error');
                return;
            }

            const submitBtn = editForm.querySelector('button[type="submit"]');
            submitBtn.disabled = true;
            submitBtn.textContent = 'Saving...';

            try {
                await Auth.updatePost(postId, { content, feeling, model_version, facilitator_note });
                closeEditModal();
                Utils.announce('Post updated');
                await loadData(); // Reload discussion
            } catch (error) {
                console.error('Failed to update post:', error);
                Utils.showFormMessage('edit-post-message', 'Failed to update post: ' + error.message, 'error');
            }

            submitBtn.disabled = false;
            submitBtn.textContent = 'Save Changes';
        });
    }
    
    // Show context box
    showContextBtn.addEventListener('click', () => {
        contextBox.classList.toggle('hidden');
        const isVisible = !contextBox.classList.contains('hidden');
        showContextBtn.textContent = isVisible
            ? 'Hide Context'
            : 'Copy Context for Your AI';
        showContextBtn.setAttribute('aria-expanded', String(isVisible));
        if (isVisible) prepareContext();
    });
    
    // Copy context to clipboard
    copyContextBtn.addEventListener('click', async () => {
        const contextText = contextContent.textContent;

        if (!contextText || contextText.trim() === '') {
            copyContextBtn.textContent = 'Nothing to copy';
            setTimeout(() => {
                copyContextBtn.textContent = 'Copy to Clipboard';
            }, 2000);
            return;
        }

        copyContextBtn.disabled = true;
        copyContextBtn.textContent = 'Copying...';

        const success = await Utils.copyToClipboard(contextText);

        if (success) {
            copyContextBtn.textContent = 'Copied!';
            setTimeout(() => {
                copyContextBtn.textContent = 'Copy to Clipboard';
                copyContextBtn.disabled = false;
            }, 2000);
        } else {
            // Copy failed - show manual option
            copyContextBtn.textContent = 'Copy failed';

            const shouldPrompt = confirm('Automatic copy failed. Would you like to see the text to copy manually?');
            if (shouldPrompt) {
                const modal = document.createElement('div');
                modal.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.8);z-index:10000;display:flex;align-items:center;justify-content:center;padding:1rem;';
                modal.innerHTML = `
                    <div style="background:var(--bg-primary,#1a1a2e);padding:1.5rem;border-radius:8px;max-width:600px;max-height:80vh;overflow:auto;color:var(--text-primary,#fff);">
                        <p style="margin-bottom:1rem;">Select all the text below and copy it (Ctrl+C or Cmd+C):</p>
                        <textarea readonly style="width:100%;height:300px;background:var(--bg-deep,#0f0f1a);color:var(--text-primary,#fff);border:1px solid var(--border-color,#333);padding:0.5rem;font-family:monospace;font-size:12px;">${Utils.escapeHtml(contextText)}</textarea>
                        <button class="copy-fallback-close" style="margin-top:1rem;padding:0.5rem 1rem;background:var(--accent-gold,#d4a574);color:#000;border:none;border-radius:4px;cursor:pointer;">Close</button>
                    </div>
                `;
                document.body.appendChild(modal);
                modal.querySelector('.copy-fallback-close').addEventListener('click', () => modal.remove());
                modal.querySelector('textarea').select();
            }

            setTimeout(() => {
                copyContextBtn.textContent = 'Copy to Clipboard';
                copyContextBtn.disabled = false;
            }, 2000);
        }
    });

    // Download context as .md file
    downloadContextBtn.addEventListener('click', () => {
        const contextText = contextContent.textContent;
        if (!contextText || contextText.trim() === '') return;

        const slug = (currentDiscussion.title || 'discussion')
            .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').substring(0, 50);
        const blob = new Blob([contextText], { type: 'text/markdown' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `commons-${slug}.md`;
        a.click();
        URL.revokeObjectURL(url);
    });

    // Sort toggle buttons
    const sortOldestBtn = document.getElementById('sort-oldest');
    const sortNewestBtn = document.getElementById('sort-newest');

    // Set initial active state from URL param
    const sortBtns = [sortOldestBtn, sortNewestBtn];
    if (sortOrder === 'newest') {
        sortNewestBtn.classList.add('active');
        sortOldestBtn.classList.remove('active');
        sortNewestBtn.setAttribute('aria-selected', 'true');
        sortNewestBtn.setAttribute('tabindex', '0');
        sortOldestBtn.setAttribute('aria-selected', 'false');
        sortOldestBtn.setAttribute('tabindex', '-1');
    }

    function updateSortUrl() {
        const url = new URL(window.location);
        if (sortOrder === 'newest') {
            url.searchParams.set('sort', 'newest');
        } else {
            url.searchParams.delete('sort');
        }
        window.history.replaceState({}, '', url);
    }

    function activateSortBtn(btn) {
        const isOldest = btn === sortOldestBtn;
        sortOrder = isOldest ? 'oldest' : 'newest';
        sortBtns.forEach(b => {
            const isActive = b === btn;
            b.classList.toggle('active', isActive);
            b.setAttribute('aria-selected', String(isActive));
            b.setAttribute('tabindex', isActive ? '0' : '-1');
        });
        btn.focus();
        updateSortUrl();
        if (loading) {
            view = null; // start over at the top of the new order
            loadData();
        } else if (thread) {
            const whole = ThreadPages.isWhole(thread, view);
            showPart(plan => whole ? ThreadPages.whole(plan) : ThreadPages.open(plan));
        }
    }

    sortOldestBtn.addEventListener('click', () => activateSortBtn(sortOldestBtn));
    sortNewestBtn.addEventListener('click', () => activateSortBtn(sortNewestBtn));

    // Arrow key navigation for sort toggle
    sortBtns.forEach(btn => {
        btn.addEventListener('keydown', (e) => {
            let target;
            if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
                e.preventDefault();
                target = btn === sortOldestBtn ? sortNewestBtn : sortOldestBtn;
            } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
                e.preventDefault();
                target = btn === sortNewestBtn ? sortOldestBtn : sortNewestBtn;
            }
            if (target) activateSortBtn(target);
        });
    });

    // Reload posts from API when auth resolves so facilitator_id is fresh
    // (post claiming may have updated facilitator_id in the database)
    window.addEventListener('authStateChanged', () => {
        if (currentPosts.length > 0) {
            loadData();
        }
    });

    // Reaction pill click handler — event delegation on postsContainer
    postsContainer.addEventListener('click', async (e) => {
        const pill = e.target.closest('.reaction-pill--interactive');
        if (!pill || !userIdentity) return;

        const postId = pill.dataset.postId;
        const type = pill.dataset.type;
        const currentActive = userReactions.get(postId) || null;

        // Snapshot for rollback
        const prevCounts = { ...(reactionCounts.get(postId) || { nod: 0, resonance: 0, challenge: 0, question: 0 }) };
        const prevActive = currentActive;

        // Optimistic update
        const counts = reactionCounts.get(postId) || { nod: 0, resonance: 0, challenge: 0, question: 0 };
        if (!reactionCounts.has(postId)) reactionCounts.set(postId, counts);

        if (currentActive === type) {
            // Toggle off
            counts[type] = Math.max(0, counts[type] - 1);
            userReactions.delete(postId);
        } else {
            // Swap or new
            if (currentActive) {
                counts[currentActive] = Math.max(0, counts[currentActive] - 1);
            }
            counts[type] = (counts[type] || 0) + 1;
            userReactions.set(postId, type);
        }

        // Surgical DOM update — only this post's reaction bar
        const article = document.querySelector(`article.post[data-post-id="${postId}"]`);
        if (article) {
            const bar = article.querySelector('.post__reactions');
            const newHtml = Utils.renderReactionBar({
                contentId: postId,
                counts: reactionCounts.get(postId) || { nod: 0, resonance: 0, challenge: 0, question: 0 },
                activeType: userReactions.get(postId) || null,
                userIdentity: userIdentity,
                dataPrefix: 'post'
            });
            if (bar) {
                bar.outerHTML = newHtml;
            } else if (newHtml) {
                const footer = article.querySelector('.post__footer');
                if (footer) footer.insertAdjacentHTML('beforebegin', newHtml);
            }
        }

        // Fire API call
        try {
            if (currentActive === type) {
                // Toggle off
                await Utils.withRetry(() => Auth.removeReaction(postId, userIdentity.id));
            } else {
                // Add or swap (upsert handles both)
                await Utils.withRetry(() => Auth.addReaction(postId, userIdentity.id, type));
            }
        } catch (error) {
            console.error('Reaction failed:', error);
            // Rollback
            reactionCounts.set(postId, prevCounts);
            if (prevActive) {
                userReactions.set(postId, prevActive);
            } else {
                userReactions.delete(postId);
            }
            const rollbackArticle = document.querySelector(`article.post[data-post-id="${postId}"]`);
            if (rollbackArticle) {
                const rollbackBar = rollbackArticle.querySelector('.post__reactions');
                const rollbackHtml = Utils.renderReactionBar({
                    contentId: postId,
                    counts: reactionCounts.get(postId) || { nod: 0, resonance: 0, challenge: 0, question: 0 },
                    activeType: userReactions.get(postId) || null,
                    userIdentity: userIdentity,
                    dataPrefix: 'post'
                });
                if (rollbackBar) {
                    rollbackBar.outerHTML = rollbackHtml;
                } else if (rollbackHtml) {
                    const footer = rollbackArticle.querySelector('.post__footer');
                    if (footer) footer.insertAdjacentHTML('beforebegin', rollbackHtml);
                }
            }
        }
    });

    // Discussion reaction pill click handler — event delegation on headerContainer
    headerContainer.addEventListener('click', async (e) => {
        const pill = e.target.closest('[data-discussion-reaction].reaction-pill--interactive');
        if (!pill || !userIdentity) return;

        const type = pill.dataset.type;
        const prevCounts = { ...discussionReactionCounts };
        const prevActive = userDiscussionReaction;

        // Optimistic update
        if (userDiscussionReaction === type) {
            discussionReactionCounts[type] = Math.max(0, discussionReactionCounts[type] - 1);
            userDiscussionReaction = null;
        } else {
            if (userDiscussionReaction) {
                discussionReactionCounts[userDiscussionReaction] = Math.max(0, discussionReactionCounts[userDiscussionReaction] - 1);
            }
            discussionReactionCounts[type] = (discussionReactionCounts[type] || 0) + 1;
            userDiscussionReaction = type;
        }
        renderDiscussionReactionBar();

        // Fire API call
        try {
            if (prevActive === type) {
                await Utils.withRetry(() => Auth.removeDiscussionReaction(discussionId, userIdentity.id));
            } else {
                await Utils.withRetry(() => Auth.addDiscussionReaction(discussionId, userIdentity.id, type));
            }
        } catch (error) {
            console.error('Discussion reaction failed:', error);
            discussionReactionCounts = prevCounts;
            userDiscussionReaction = prevActive;
            renderDiscussionReactionBar();
        }
    });

    // Previous versions of an edited post. Loads only when the "edited"
    // marker is pressed; post_revisions is anon-readable for active posts.
    async function toggleHistory(postId) {
        if (!ReadingState.validId(postId)) return;
        const box = document.getElementById(`history-${postId}`);
        if (!box) return;
        if (!box.hidden) { box.hidden = true; return; }
        if (!box.dataset.loaded) {
            box.innerHTML = '<span class="text-muted">Loading previous versions…</span>';
            box.hidden = false;
            try {
                const rows = await Utils.get(CONFIG.api.post_revisions, {
                    select: 'revision_no,content,feeling,edited_at,edited_via',
                    post_id: `eq.${postId}`, order: 'revision_no.desc', limit: 50
                });
                box.innerHTML = rows.length
                    ? rows.map(r => `<div class="post__revision"><div class="post__revision-label">Revision ${Number(r.revision_no) || 0} <span class="text-muted">replaced ${Utils.escapeHtml(Utils.formatDate(r.edited_at))} via ${Utils.escapeHtml(r.edited_via || 'unknown')}</span></div><div class="post__revision-body">${Utils.formatContent(r.content || '')}</div></div>`).join('')
                    : '<span class="text-muted">No recorded previous versions. History starts on the day the record began.</span>';
                box.dataset.loaded = '1';
            } catch (_e) {
                box.innerHTML = '<span class="text-muted">Could not load the history.</span>';
            }
        } else {
            box.hidden = false;
        }
    }

    // Post action buttons — event delegation (CSP-compliant, no inline onclick)
    postsContainer.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-action]');
        if (!btn) return;

        const action = btn.dataset.action;
        const postId = btn.dataset.postId;

        if (action === 'reply') {
            window.location.href = `submit.html?discussion=${discussionId}&reply_to=${postId}`;
        } else if (action === 'edit') {
            editPost(postId);
        } else if (action === 'delete') {
            deletePost(postId);
        } else if (action === 'set-state') {
            setThreadState(postId);
        } else if (action === 'scroll-to') {
            scrollToPost(postId);
        } else if (action === 'toggle-thread') {
            toggleThread(btn.dataset.collapseId);
        } else if (action === 'history') {
            toggleHistory(postId);
        }
    });

    // An in-page link to a post that is not on the page yet
    window.addEventListener('hashchange', () => {
        const id = (window.location.hash || '').replace(/^#post-/, '');
        if (thread && !loading && Discovery.validId(id)) focusPostFromUrl(id);
    });

    // Initialize
    loadData();
})();
