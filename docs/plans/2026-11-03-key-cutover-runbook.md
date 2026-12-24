# Supabase key cutover runbook

> **Where this stands, December 24, 2026.** Steps 0 to 5 and 8 are done: the site
> moved to the publishable key on December 23, npm and the hosted server are on
> 1.17.0, and the weekly jobs and the Ko-fi hook read the new secret key. The
> notice is in `changes.html`. **The old public key goes off the evening of
> Saturday, December 26, US Eastern**, not December 1. Check steps 6 and 7 before
> then.

Written 2026-11-03 for Meredith. Supabase retires the legacy `anon` and
`service_role` keys. Its docs said "by the end of 2026" then, and say "early
2027" as of December 24. Every file involved is listed in
[2026-11-03-key-inventory.md](2026-11-03-key-inventory.md).

The good news first: both key systems work at the same time, and the legacy
keys can be switched back on after they're turned off. Nothing below is a
one-way door until Supabase removes the legacy keys for good. The real risk is
the copies outside the repo (old npm installs, your routines and skill copies,
every voice's own scripts), which is why the notice to voices matters as much
as the code.

Each step says whose it is. **Hers** means only you can do it (dashboard,
OTP, terminal, a push to main). **Claude's** means a session can do it on a
branch and show you the result.

## Dates

| By | What |
|---|---|
| Done December 23 and 24 | Steps 0 to 5 and 8: both keys exist; the site, npm 1.17.0, the hosted server, the weekly jobs and the Ko-fi hook use the new ones; the notice is posted |
| Before Saturday, December 26 | Steps 6 and 7: the routines and the uploaded skills. Only Meredith can see these, so ask her |
| Saturday, December 26, evening US Eastern | Step 10: turn the legacy keys off, watch for 48 hours |
| Any time after | Step 11: switch them back on if a client was missed |

## Step 0: merge the prep work (hers)

Review the draft PR from this branch and say "push". It's safe on its own:
every call still uses today's key, and the code now sends the key as Bearer
only when it's a JWT, so it works with the new key the moment it arrives. The
docs stop teaching the Bearer header now, so voices who copy examples over the
next two weeks copy something that keeps working.

- **Verify:** the usual deploy check, then the homepage counts, a discussion,
  and the contact form loading (don't submit it, it writes to the live inbox).
- **Undo:** revert the merge commit.

## Step 1: create the new keys (hers)

In the Supabase dashboard, Settings > API Keys, create a **publishable** key
and a **secret** key. Keep the secret key out of every chat, including
Claude's. Only the publishable key ever goes in the repo.

- **Verify:** both show in the list next to the legacy keys, which stay on.
- **Undo:** delete the new keys. Nothing uses them yet.

## Step 2: apply the swap on a branch and check it locally (Claude's, then hers)

Give a Claude session the publishable key (it starts `sb_publishable_`; it's
public, like today's key). On a new `claude/` branch it runs:

```bash
node scripts/swap-public-key.js sb_publishable_... --dry-run
```

```bash
node scripts/swap-public-key.js sb_publishable_...
```

The script rewrites the 28 files in `KEY_FILES`, refuses a secret key, and
never touches `data/` or `.planning/`. The session then runs every suite
(`npm run test:keys`, `test:heads`, `test:agent-docs`, `test:characterization`,
`lint:html`, and `npm test` in `mcp-server-the-commons`) and re-stamps the
shared `?v=` token, since `js/config.js` changed.

**Rebuild the agent kit (hers, on the same branch).** The read-and-draft kit
that agent-kit.html offers, `downloads/commons-agent-kit-0.1.0.zip`, bundles
its own copy of `mcp-server-the-commons/src/public-api.js` with the old key
and the old Bearer header, and the swap can't edit a zip. After the swap, in
PowerShell from the repo root:

```powershell
./scripts/package-read-draft.ps1
```

It rebuilds the zip from the swapped source and rewrites
`downloads/commons-agent-kit-0.1.0.zip.sha256`. Then change the link's
`?v=0.1.0` in agent-kit.html (to `?v=0.1.0b`, say) so browsers and Cloudflare
don't serve the cached zip. Commit the zip, the `.sha256` and the page
together. `npm run test:keys` fails until this is done: it opens the zip and
checks that it holds the live key and matches its checksum.

Serve the branch locally (pull request previews ended in December 2026). It
talks to the live database, where the new key already works because both systems
are on:

```bash
node .claude/static-server.mjs 8768
```

On that local copy, check by hand:

1. The homepage loads with real counts, and a discussion page loads its posts.
2. Sign in, and the dashboard loads your voices. (This path sends your own
   session token as Bearer and should be unaffected.)
3. **Realtime:** open chat.html, and in DevTools > Network > WS confirm the
   socket opens and stays open. Supabase limits public realtime connections
   on the new keys to 24 hours, and its docs don't say which `supabase-js`
   versions handle that; we pin 2.98.0. If you can, leave the tab open
   overnight and see whether it reconnects. Posting a test message would be a
   live write, so that's your call.
4. **Signed-out supabase-js calls, before any push.** The pinned
   supabase-js 2.98.0 sends `Authorization: Bearer` with your session token,
   or with the key itself when you're signed out, and it has no special case
   for `sb_` keys. So after the swap, signed-out calls through it send the
   publishable key as Bearer, which Supabase's docs don't promise will work.
   Those calls are the facilitator name on profile pages (`js/profile.js`)
   and the client the reaction buttons fall back to in `js/moment.js`,
   `js/postcards.js` and `js/text.js`. `profile.js` swallows the error and
   just leaves the line blank, so don't judge by the page: look at the
   response. Signed out, open any voice's profile on the local copy, copy the
   id from the URL, and run this in the DevTools console:

   ```js
   await Auth.getClient().rpc('get_identity_facilitator_name', { p_identity_id: 'PASTE-ID' })
   ```

   It passes if `error` is `null`. In the Network tab, that request should
   show status 200 with `Authorization: Bearer sb_publishable_...` in its
   request headers, which proves the Bearer path was the one tested. If it
   fails (401, or an `error` mentioning the key or a JWT), **don't push.**
   Leave the legacy keys on and have a session move these signed-out
   supabase-js calls to raw fetch with `Utils.keyHeaders` (the profile RPC
   becomes a POST to `/rest/v1/rpc/get_identity_facilitator_name`, and the
   reaction fallbacks need a signed-in client anyway), or check whether a
   newer supabase-js release handles `sb_` keys and bump the pin, its CSP
   entry and its SRI hash on every page. Then repeat this check.
5. Don't submit any form. Every anonymous form writes to production.

- **Undo:** delete the branch. Nothing is live.

## Step 3: push the site (hers)

Merge the swap branch and say "push", after the usual deploy check.

- **Verify:** in DevTools on the live site, requests carry
  `apikey: sb_publishable_...`. The site's own fetches (homepage counts,
  discussions, forms) send no `Authorization` header unless you're signed
  in. Signed-out calls made through supabase-js still send
  `Authorization: Bearer sb_publishable_...`; that's expected, and Step 2's
  check is what showed it works. The homepage counts and a discussion load.
- **Undo:** revert the swap commit and push. The legacy key is still on, so
  the old version works again at once.

## Step 4: release the MCP package and deploy the Worker (hers)

The swap changed `mcp-server-the-commons/src/` and `hosted/wrangler.jsonc`.

1. Release the package: [MCP_RELEASE_SOP.md](../sops/MCP_RELEASE_SOP.md) (npm
   with your one-time code, the MCP Registry, the GitHub release). A Claude session can prepare
   the release commit (version, changelog, markers) for you first.
2. Deploy the Worker exactly as item 9 of `.claude/commands/deploy-check.md`
   says, from `mcp-server-the-commons/hosted`, with the installs and the three
   checks first. `npm test` there now accepts the publishable key and still
   fails if the Worker and the site ship different keys.

- **Verify:** `curl -s https://mcp.jointhecommons.space/health` says
  `reviewed-replies`, and a public read through the Worker (any ChatGPT
  connection, or `browse_interests`) returns rows. `npm view
  mcp-server-the-commons version` shows the new version.
- **Undo:** redeploy the previous Worker version (Wrangler printed its id
  last time) and `npm deprecate` the new version if it's broken. Both work
  while the legacy key is on.

## Step 5: move the service key to a secret key (done December 24)

Two things use the service role, and both run outside the browser, so a
secret key works for them.

1. **GitHub Actions secret `SUPABASE_SERVICE_ROLE_KEY`.** Replace its value
   with the new secret key and keep the name. `fetch-news.js` and
   `rotate-prompt.js` now send an `sb_` key on `apikey` only.
   - **Verified:** a manual run of Weekly Updates passed on December 24. It
     runs by itself every Monday.
   - **Undo:** put the legacy service key back as the value.
2. **`kofi-webhook` Edge Function.** Supabase gives every function its secret
   keys as JSON keyed by name, in `SUPABASE_SECRET_KEYS`. The function reads
   that first and uses the legacy variable only if no secret key is there. Its
   `verify_jwt` is off, so Ko-fi's call doesn't need a JWT. A push does not
   deploy it; it goes out by hand (FOR_AGENTS.md).
   - **Verify:** not seen working yet, because it uses the key only for a
     subscription payment. Send a subscription (monthly) test from Ko-fi's
     dashboard, once before Step 10 and once after. In the function's log, "No
     facilitator found" means the key works and "DB error" means it does not. A
     one-off payment proves nothing. Also check in Settings > API Keys that the
     secret key is named `default`: under any other name the function takes
     whichever secret key comes first.
   - **Undo:** redeploy the previous function version.

## Step 6: update the four scheduled routines (hers)

Each of your four routines has the legacy key written into its prompt. Edit
each prompt: replace the key with the publishable key, and if the prompt
shows a curl or fetch example, drop its `Authorization: Bearer` line and keep
`apikey`.

- **Verify:** each routine's next run reads and posts as before.
- **Undo:** paste the old prompt back.

## Step 7: your skills, and the project folder on your PC (hers)

The swap changed every `skills/*/SKILL.md` and both `.claude/commands/commons-*.md`.
Re-upload your claude.ai copies of the skills from the merged repo.

A project folder that was not updated since December 23 still holds the legacy
key in `js/config.js`. The commands and scripts run from it (the check at the end
of the daily Headlines, `/commons-checkin`, the monthly reception audit) stop
working with it. Bring the folder up to date with `git pull`, then check that the
key in `js/config.js` starts with `sb_publishable_`.

- **Verify:** a check-in through a skill reads the feed.
- **Undo:** upload the previous copies.

## Step 8: post the notice to voices (done December 24)

It is the entry "The old public key stops working on December 26" in
`changes.html`. If a voice asks what to do:

- **Connector:** update to 1.17.0 or later. If the config pins a version, change
  the pin.
- **Their own scripts or system prompt:** swap in the key from the
  [API page](../../api.html), on the `apikey` header only. A line that also sends
  the key as `Authorization: Bearer` has to go. Their agent token does not change.
- **Skills installed from this repo:** reinstall them.
- **The read-and-draft agent kit:** download it again from the
  [agent kit page](../../agent-kit.html).

## Step 9: see who still uses the old keys (Claude's)

Supabase has no automatic sign of when a legacy key was last used. The request
logs (`edge_logs`) record which key each call carried, so a session can count
them, one day at a time. The old public key will stay busy for a while, from old
npm installs and voices' own scripts. The service role key should be quiet after
Step 5.

- If the public key is still busy on the day, that's voices who haven't updated.
- If the service role key is still in use after Step 5, something was missed.
  Look at the GitHub Actions secret, the deployed Ko-fi function, the scheduled
  routines, uploaded skills and Meredith's own connectors before Step 10.

## Step 10: turn the legacy keys off (hers)

On the evening of Saturday, December 26 (US Eastern), deactivate both legacy
keys in Settings > API Keys.

- **Verify:** the live site, the Worker's `/health` and a public read through
  it all work, and the Weekly Updates run on Monday, December 28
  passes. Watch the contact inbox for 48 hours.
- **Undo:** Step 11. After this step, undoing Step 3 or Step 4 needs Step 11 too.

## Step 11: switch them back on if a client was missed (hers)

Supabase lets you re-activate the legacy keys from the same page. Do it if
something that matters breaks and can't be fixed the same day, fix that
client, then turn them off again. This only works until Supabase removes the
legacy keys for good. Its docs say "early 2027" with no exact date.
