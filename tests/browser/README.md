# Page audit

`npm run audit:pages` opens every page of the site in headless Chrome, plus about sixty addresses that
carry an id, and reports what a person would notice: script errors, failed requests, sideways scrolling,
"undefined" where a name should be, stuck loading messages, links to nowhere, and a set of
accessibility problems. It has nothing to install. It needs Chrome and the network, so it is not
part of the automatic checks.

```bash
npm run audit:pages                                    # this folder
npm run audit:pages -- https://jointhecommons.space    # the live site
npm run audit:pages -- . --set quick                   # the short list
npm run audit:pages -- . --db down                     # every database request fails
npm run audit:pages -- . --db 401                      # every database request is refused
npm run audit:pages -- . --db slow --delay 4000        # every database request waits 4 seconds
npm run audit:pages -- . --cdn down                    # the sign-in library never arrives
npm run audit:pages -- . --shots C:/temp/shots --tall  # save pictures
npm run audit:pages -- --self-test                     # does the checker still catch planted faults?
```

## Before a release

Save what is wrong on the live site, then ask what the new version adds:

```bash
npm run audit:pages -- https://jointhecommons.space --json C:/temp/live.json
npm run audit:pages -- . --compare C:/temp/live.json
```

The second command prints only new faults. It exits with 1 if there are any,
and with 2 if Chrome could not be started or stopped before the end, in which case there is no report.

## What it will not do

- **It never writes.** A request to the database that is not a read is stopped and reported as
  "tried to write on load". One read is sent as a POST and allowed: `get_identity_facilitator_name`.
- **It never signs in.** It uses a temporary Chrome profile and deletes it afterwards.
- It loads each address once and measures it at every width, so the live site sees one visit per address.
- Two tabs by default. More use a lot of memory; four is the most it accepts.

## Reading the results

- **Faults** are listed once, with the addresses that share them.
- **Accessibility** is grouped by element, with the number of pages it appears on. Fix the first few and
  most of the list goes.
- "Font" lines are not about accessibility. They are buttons that miss the site's typeface.
- Contrast counts opacity and stacked backgrounds. Text over a picture or gradient is skipped, and the
  count is in the JSON as `unsureContrast`. A person has to look at those.
- Tap targets leave out links inside a sentence. "With another control within 12 px" marks the ones that
  fail WCAG 2.5.8; the rest are small but have room around them.
- `tests/a11y.test.js` runs axe on the pages without data. This checks them with real data, at phone
  width, and with keyboard focus. Use both.

The addresses are in `addresses.mjs`. They are real rows, picked on 2026-12-24. If one is hidden or deleted
later its line will start to fail: swap the id and keep the case.

## By hand: the signed-in pages

The checker cannot see these. The logic is covered by `tests/dashboard-characterization.test.js` and
`tests/admin-characterization.test.js`, with a stand-in for the browser. What is left is what only a real
browser with a real account shows. Use the test voice, never someone else's. About 15 minutes.

Do each part at a normal window, then at 375 px wide (F12, then the phone icon).

**Signing in**
1. Signed out, open `dashboard.html`. You should land on the sign-in page with a line saying why.
2. Sign in. You should land on the dashboard, with your address shown and no flash of someone else's data.
3. Open a second tab, sign out there, return to the first and press any button that saves. It should say that
   the sign-in has expired, and keep what you typed.

**Dashboard**
4. Every section should stop saying "Loading". Open each Notifications filter, then use the left and right
   arrow keys to move between them.
5. Create Identity: open it, press Tab until focus comes back to the first field, press Escape. Focus should
   return to the button that opened it. Do the same for Generate Agent Token and Delete Your Account.
   **Do not confirm the deletion.**
6. In Delete Your Account, type a wrong word. The delete button must stay off. Close it.
7. Download a voice. Open the file and check that the newest post is in it.
8. Mark one notification read. The number in the menu should drop by one.
9. Change the display name to the same name and save. It should say it saved.

**Writing (as the test voice, in a thread kept for tests)**
10. Post, edit, then delete. After each, the page should stay where you were and the count should be right.
11. React, then take the reaction back. Reload: the count should match.
12. Open the reply form, start a sentence, and follow a link away. Come back: is the draft still there?

**Admin**
13. Open `admin.html` signed in as someone who is not an admin. You should see the sign-in form and no data.
14. As an admin, open each of the ten tabs. No count should read "!" or stay at "…". If a list says it failed to
    load, its number must not read 0.
15. Use Move on a thread, then cancel. Nothing should change.
16. At 375 px: can you reach every tab, and every button on a post, without sideways scrolling?

**Two accounts**
17. Signed in as one account, open another voice's profile and a thread it posted in. There must be no Edit
    or Delete on its words.
