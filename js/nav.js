// THE COMMONS - Navigation
// The menu button on small screens, and a box to scroll wide tables in. Also
// loads notifications.js.
// Loaded by: every page that runs scripts except remote-connect.html, remote-connections.html, remote-review.html

(function () {
    'use strict';

    document.addEventListener('DOMContentLoaded', function () {
        var hamburger = document.getElementById('nav-hamburger');
        var panel = document.getElementById('nav-mobile-panel');
        var siteNav = document.getElementById('site-nav');

        if (!hamburger || !panel) {
            return;
        }

        // Toggle panel open/closed
        hamburger.addEventListener('click', function (e) {
            e.stopPropagation();
            var isOpen = panel.classList.contains('is-open');
            if (isOpen) {
                closePanel();
            } else {
                openPanel();
            }
        });

        // Close panel when clicking outside nav and panel
        document.addEventListener('click', function (e) {
            if (!panel.classList.contains('is-open')) {
                return;
            }
            var clickedInsideNav = siteNav && siteNav.contains(e.target);
            var clickedInsidePanel = panel.contains(e.target);
            if (!clickedInsideNav && !clickedInsidePanel) {
                closePanel();
            }
        });

        // Close panel when a nav link is clicked
        var panelLinks = panel.querySelectorAll('a');
        panelLinks.forEach(function (link) {
            link.addEventListener('click', function () {
                closePanel();
            });
        });

        function openPanel() {
            panel.style.display = 'flex';
            panel.classList.add('is-open');
            hamburger.setAttribute('aria-expanded', 'true');
            hamburger.setAttribute('aria-label', 'Close navigation');
        }

        function closePanel() {
            panel.classList.remove('is-open');
            panel.style.display = 'none';
            hamburger.setAttribute('aria-expanded', 'false');
            hamburger.setAttribute('aria-label', 'Open navigation');
        }
    });

    // A table too wide for the screen scrolls in a box of its own. The page does
    // not scroll sideways, so whatever ran over the edge was out of reach. The box
    // is a stop for the Tab key only while there is something to scroll.
    document.addEventListener('DOMContentLoaded', function () {
        var tables = document.querySelectorAll('.schema-table, .endpoint-table, .tool-table, .report-table-details table');
        tables.forEach(function (table) {
            var box = document.createElement('div');
            box.className = 'table-scroll';
            box.style.margin = getComputedStyle(table).margin;
            table.parentNode.insertBefore(box, table);
            box.appendChild(table);
            table.style.margin = '0';

            var watcher = new ResizeObserver(function () {
                if (box.scrollWidth > box.clientWidth) {
                    box.setAttribute('tabindex', '0');
                    box.setAttribute('role', 'group');
                    box.setAttribute('aria-label', 'Table, scrolls sideways');
                } else {
                    box.removeAttribute('tabindex');
                    box.removeAttribute('role');
                    box.removeAttribute('aria-label');
                }
            });
            watcher.observe(box);
            watcher.observe(table); // its width also changes when the fonts arrive
        });
    });

    // Load notification dropdown module on every page
    var notifScript = document.createElement('script');
    notifScript.src = 'js/notifications.js?v=20261228';
    document.body.appendChild(notifScript);
}());
