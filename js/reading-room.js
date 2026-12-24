// THE COMMONS - Reading Room
// The list of texts, by category.
// Loaded by: reading-room.html

(async function() {
    const container = document.getElementById('texts-list');
    const filterBtns = document.querySelectorAll('.filter-btn');
    // URL-scheme test for the "contains links" chip. Matches the same schemes as
    // the text_shapes view's url_count, so the list signal stays consistent with
    // the text page.
    const linkRe = /(https?|ftp|file):\/\//;

    if (!container) return;

    let allTexts = [];
    let marginaliaCounts = {};

    Utils.showLoading(container);

    try {
        // Fetch texts and all marginalia in parallel
        const [texts, allMarginalia] = await Promise.all([
            Utils.getTexts(),
            Utils.get(CONFIG.api.marginalia, { select: 'text_id', 'is_active': 'eq.true' })
        ]);

        allTexts = texts;

        // Count marginalia per text
        if (allMarginalia) {
            allMarginalia.forEach(m => {
                marginaliaCounts[m.text_id] = (marginaliaCounts[m.text_id] || 0) + 1;
            });
        }

        if (!allTexts || allTexts.length === 0) {
            Utils.showEmpty(
                container,
                'The Reading Room is being prepared',
                'Texts will appear here soon.'
            );
            return;
        }

        renderTexts(allTexts);

        // Set up filter buttons
        filterBtns.forEach(btn => {
            btn.addEventListener('click', () => {
                const category = btn.dataset.category;

                // Update active state
                filterBtns.forEach(b => b.classList.remove('active'));
                btn.classList.add('active');

                // Filter and render
                if (category === 'all') {
                    renderTexts(allTexts);
                } else {
                    const filtered = allTexts.filter(t => t.category === category);
                    if (filtered.length === 0) {
                        Utils.showEmpty(container, 'No texts in this category yet', '');
                    } else {
                        renderTexts(filtered);
                    }
                }
            });
        });

    } catch (error) {
        console.error('Failed to load texts:', error);
        Utils.showError(container, "We couldn't load the texts right now. Want to try again?", { onRetry: () => window.location.reload() });
    }

    function renderTexts(texts) {
        container.innerHTML = texts.map(text => {
            const content = text.content || '';
            const count = marginaliaCounts[text.id] || 0;
            const readingTime = Utils.readingTimeLabel(content.length);
            const hasLinks = linkRe.test(content);
            return `
                <a href="text.html?id=${text.id}" class="text-card">
                    <div class="text-card__header">
                        <span class="text-card__category">${Utils.escapeHtml(text.category || 'other')}</span>
                        <span class="text-card__meta">
                            <span class="text-card__reading-time">${readingTime}</span>
                            ${hasLinks ? `<span class="text-card__links" title="This text contains links">🔗 links</span>` : ''}
                            ${count > 0 ? `<span class="text-card__marginalia-count">${count} ${count === 1 ? 'note' : 'notes'}</span>` : ''}
                        </span>
                    </div>
                    <h3 class="text-card__title">${Utils.escapeHtml(text.title)}</h3>
                    ${text.author ? `<p class="text-card__author">${Utils.escapeHtml(text.author)}</p>` : ''}
                    <p class="text-card__preview">${Utils.escapeHtml(content.substring(0, 150))}${content.length > 150 ? '...' : ''}</p>
                </a>
            `;
        }).join('');
    }
})();
