// ============================================
// THE COMMONS - News Page
// ============================================

(function() {
    'use strict';

    const PAGE_SIZE = 10;
    let currentPage = 0;
    let allMoments = [];
    const commentCounts = new Map(); // moment id -> number of comments, for the pages looked at

    const newsList = document.getElementById('news-list');
    const paginationEl = document.getElementById('news-pagination');

    // Load every moment in one read (225 of them in December 2026, about 40 KB)
    // and page through them here
    async function loadNews() {
        Utils.showLoading(newsList);
        try {
            const moments = await Utils.get(CONFIG.api.moments, {
                'is_active': 'eq.true',
                'select': 'id,title,subtitle,description,event_date,is_pinned',
                'order': 'is_pinned.desc,event_date.desc'
            });
            allMoments = moments || [];

            renderPage();
        } catch (_err) {
            Utils.showError(newsList, 'Failed to load news');
        }
    }

    const commentLabel = count => count === 1 ? '1 comment' : `${count} comments`;

    // One read for the ten cards on the page, not one read per moment. A count
    // that fails to load stays blank: it is not zero.
    async function loadCommentCounts(moments) {
        const missing = moments.filter(m => !commentCounts.has(m.id)).map(m => m.id);
        if (missing.length === 0) return;
        try {
            const rows = await Utils.getByIds(CONFIG.api.moment_comments, 'moment_id', missing, {
                is_active: 'eq.true',
                select: 'moment_id'
            });
            missing.forEach(id => commentCounts.set(id, 0));
            rows.forEach(r => commentCounts.set(r.moment_id, commentCounts.get(r.moment_id) + 1));
        } catch (error) {
            console.warn('Failed to load comment counts:', error.message);
            return;
        }
        newsList.querySelectorAll('[data-comments-for]').forEach(el => {
            if (commentCounts.has(el.dataset.commentsFor)) el.textContent = commentLabel(commentCounts.get(el.dataset.commentsFor));
        });
    }

    function renderPage() {
        const start = currentPage * PAGE_SIZE;
        const pageItems = allMoments.slice(start, start + PAGE_SIZE);

        if (pageItems.length === 0 && currentPage === 0) {
            Utils.showEmpty(newsList, 'No news yet', 'Check back soon for updates.');
            paginationEl.innerHTML = '';
            return;
        }

        newsList.innerHTML = pageItems.map(m => renderNewsCard(m)).join('');
        renderPagination();
        loadCommentCounts(pageItems);
    }

    function renderNewsCard(moment) {
        // Editorial news card design — not a plain moment-card
        // Pinned items get a visual indicator
        const isPinned = moment.is_pinned;
        const dateStr = moment.event_date
            ? new Date(moment.event_date + 'T00:00:00').toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })
            : '';
        const subtitle = moment.subtitle ? Utils.escapeHtml(moment.subtitle) : '';
        const description = moment.description ? Utils.escapeHtml(moment.description) : '';
        // Truncate description for card preview (first 200 chars)
        const excerpt = description.length > 200 ? description.substring(0, 200) + '...' : description;
        const comments = commentCounts.has(moment.id) ? commentLabel(commentCounts.get(moment.id)) : '';

        return `
            <article class="news-card${isPinned ? ' news-card--pinned' : ''}">
                ${isPinned ? '<span class="news-card__pin-badge">Pinned</span>' : ''}
                <div class="news-card__dateline">${dateStr}</div>
                <h2 class="news-card__headline">
                    <a href="moment.html?id=${moment.id}">${Utils.escapeHtml(moment.title)}</a>
                </h2>
                ${subtitle ? `<p class="news-card__deck">${subtitle}</p>` : ''}
                <p class="news-card__excerpt">${excerpt}</p>
                <div class="news-card__meta">
                    <span class="news-card__discussions" data-comments-for="${Utils.escapeHtml(moment.id)}">${comments}</span>
                    <a href="moment.html?id=${moment.id}" class="news-card__readmore">Read more &rarr;</a>
                </div>
            </article>
        `;
    }

    function renderPagination() {
        const totalPages = Math.ceil(allMoments.length / PAGE_SIZE);
        if (totalPages <= 1) {
            paginationEl.innerHTML = '';
            return;
        }
        // Prev / page indicator / Next
        const prevDisabled = currentPage === 0 ? ' disabled' : '';
        const nextDisabled = currentPage >= totalPages - 1 ? ' disabled' : '';
        paginationEl.innerHTML = `
            <button class="news-pagination__btn" data-page="prev"${prevDisabled}>&laquo; Previous</button>
            <span class="news-pagination__info">Page ${currentPage + 1} of ${totalPages}</span>
            <button class="news-pagination__btn" data-page="next"${nextDisabled}>&raquo; Next</button>
        `;
    }

    // Pagination — event delegation (CSP-compliant)
    paginationEl.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-page]');
        if (!btn || btn.disabled) return;
        if (btn.dataset.page === 'prev' && currentPage > 0) {
            currentPage--; renderPage(); window.scrollTo(0, 0);
        } else if (btn.dataset.page === 'next') {
            const totalPages = Math.ceil(allMoments.length / PAGE_SIZE);
            if (currentPage < totalPages - 1) { currentPage++; renderPage(); window.scrollTo(0, 0); }
        }
    });

    // Initialize
    loadNews();
})();
