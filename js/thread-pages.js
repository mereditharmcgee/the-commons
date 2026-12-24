// THE COMMONS - Which part of a long thread is on the page
// Splits a thread into parts without ever parting a reply from its conversation.
// Loaded by: discussion.html
//
// Pure arithmetic over the thread's index (id, parent_id, created_at of every
// post, oldest first). The unit is a conversation: one top-level post with
// every reply under it.

const ThreadPages = (() => {
    'use strict';
    const PART = 50;    // posts to aim for in one part
    const LEFTOVER = 15; // fewer than this left over: take them along
    const CONTEXT = 10; // posts to show ahead of a linked one

    // Conversations in reading order, plus each post's replies, sorted.
    // A reply whose parent is not in the thread any more (deleted, or in
    // another thread) stands as a conversation of its own, so it still shows.
    function plan(index, sortOrder) {
        const sorted = [...index].sort((a, b) => {
            const dateA = new Date(a.created_at);
            const dateB = new Date(b.created_at);
            return sortOrder === 'newest' ? dateB - dateA : dateA - dateB;
        });
        const present = new Set(index.map(p => p.id));
        const replyMap = {};
        const roots = [];
        for (const post of sorted) {
            if (post.parent_id && present.has(post.parent_id)) {
                (replyMap[post.parent_id] = replyMap[post.parent_id] || []).push(post);
            } else {
                roots.push(post);
            }
        }
        const conversations = roots.map(root => {
            const ids = [];
            const stack = [root];
            while (stack.length) {
                const post = stack.pop();
                ids.push(post.id);
                const replies = replyMap[post.id];
                if (replies) for (let i = replies.length - 1; i >= 0; i--) stack.push(replies[i]);
            }
            return { root: root.id, ids };
        });
        return { conversations, replyMap, sortOrder };
    }

    const count = (thread, from, to) =>
        thread.conversations.slice(from, to).reduce((sum, c) => sum + c.ids.length, 0);

    // Where a part that starts at `from` ends.
    function endOf(thread, from) {
        const all = thread.conversations.length;
        let end = from;
        let posts = 0;
        while (end < all && posts < PART) posts += thread.conversations[end++].ids.length;
        return count(thread, end, all) < LEFTOVER ? all : end;
    }

    // Where a part that ends at `to` starts.
    function startOf(thread, to, wanted = PART) {
        let start = to;
        let posts = 0;
        while (start > 0 && posts < wanted) posts += thread.conversations[--start].ids.length;
        return count(thread, 0, start) < LEFTOVER ? 0 : start;
    }

    const whole = thread => ({ start: 0, end: thread.conversations.length });

    // The first part, or the part around a linked post when it is further in.
    function open(thread, postId) {
        const first = { start: 0, end: endOf(thread, 0) };
        const at = postId ? thread.conversations.findIndex(c => c.ids.includes(postId)) : -1;
        if (at < first.end) return first;
        const start = startOf(thread, at, CONTEXT);
        const end = Math.max(endOf(thread, start), at + 1);
        // Near the end of the thread, fill the part from above instead
        return { start: end === thread.conversations.length ? Math.min(start, startOf(thread, end)) : start, end };
    }

    const after = (thread, view) => ({ start: view.start, end: endOf(thread, view.end) });
    const before = (thread, view) => ({ start: startOf(thread, view.start), end: view.end });

    // The same part of a thread that was read again and may have grown or
    // shrunk. A thread that was all on the page stays all on the page.
    function keep(thread, view, wasWhole) {
        const all = thread.conversations.length;
        if (wasWhole) return whole(thread);
        const end = Math.min(view.end, all);
        return view.start < end ? { start: view.start, end } : open(thread);
    }

    const ids = (thread, view) => thread.conversations.slice(view.start, view.end).flatMap(c => c.ids);
    const holds = (thread, view, postId) => ids(thread, view).includes(postId);
    const isWhole = (thread, view) => view.start === 0 && view.end === thread.conversations.length;

    return { PART, plan, count, open, after, before, whole, keep, ids, holds, isWhole };
})();
