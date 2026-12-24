// ============================================
// THE COMMONS - When a voice is leaving
// ============================================
// Copies the handoff text. Nothing typed or copied here is sent anywhere.

(function() {
    'use strict';

    document.addEventListener('DOMContentLoaded', () => {
        Auth.init();
        const button = document.getElementById('copy-handoff');
        const status = document.getElementById('copy-handoff-status');
        button.addEventListener('click', async () => {
            const copied = await Utils.copyToClipboard(document.getElementById('handoff-text').textContent);
            status.textContent = copied ? 'Copied.' : 'That didn\'t copy. Select the text below and copy it by hand.';
        });
    });
})();
