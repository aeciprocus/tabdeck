# Manual test checklists

Automated coverage lives in `tests/` (`npm test`): session-state atomicity and
migration, schedule/emergency-unlock debt mechanics, url matching, full-graph
import smoke, and the AnkiConnect connection classifier (every diagnosed state
forced via mock servers, plus a live smoke that runs when Anki is up). What
follows is the manual, in-Chrome verification each release needs — these flows
cross the extension/Anki/GUI boundary that unit tests can't reach.

## v2.5 — session-state consolidation (Phase 1b)

Reload the unpacked extension with Anki + AnkiConnect running, then:

1. **Migration**: after reload, run a Focus session; everything behaves as
   before (the first `getSession()` migrates legacy keys — check the service
   worker console for `SESSION-STATE: migrated legacy keys → sessionState doc.`
   exactly once).
2. **Start/stop**: popup Start with Focus mode → session engages with correct
   quota; Stop works outside a schedule block; popup status text stays live.
3. **Quota + break**: answer through the quota → chime plays, overlay drops,
   break timer arms, next session engages after the break.
4. **Emergency Unlock**: skip mid-session → next session runs at 2× quota and
   the skip button is disabled until it's completed (debt mechanics).
5. **Pause button**: works ONCE per session (now message-brokered): hides the
   overlay 15s, survives a tab switch mid-pause, button shows "15s used"
   after; a second session gets the pause back.
6. **Blacklist gate**: visiting a blacklisted site triggers the review
   session; completing it unlocks that pattern for its configured duration.
7. **Undo**: Ctrl+Z mid-lockdown returns the previous card and gives the
   quota point back.
8. **Popup counter**: daily reviewed-card counter still increments.

If a session ever wedges: MV3 kills+restarts the worker routinely — the
1-minute schedule heartbeat plus lazy migration must recover the session
within a minute. A wedge that survives longer than that is a bug in the
session-state machine; capture the worker console before restarting anything.

## Answer → next-card pipeline (duplicate-card fix)

Automated: `tests/answer-advance.test.mjs` (queue emptied the moment a rating
lands — before the progress broadcast any shell may re-pull on; duplicate
ANSWER_CARD mid-advance dropped; stale-cardId answers dropped; undo exempt
from the stale-grace poll) and `tests/card-advance-latency.test.mjs` (no flat
sleeps on the fast path; ~900ms grace before accepting a not-yet-advanced
reviewer's card). Manual, with the v2 renderer in a Focus session:

1. **No double-show, no blank gap**: rip through 10+ cards as fast as they
   render (Space, Space, …). A rated card must never flash back — it stays on
   screen with the ease buttons frozen (dimmed) until the next card replaces
   it; never a "Fetching card…" blank between cards. Repeat in classic mode.
2. **Double-input**: double-click an ease button / mash 3 repeatedly on one
   card → exactly one card leaves the quota (progress counter +1), and the
   next card was not silently rated (check Anki's review log if unsure).
3. **Again re-serve**: press Again on the last learning card of a deck — the
   SAME card must come back (after ≲1s), not "finished for now".
4. **Undo feel**: rate a card, immediately ⌘Z → the rated card returns without
   a noticeable stall and the quota point comes back.
5. **Undo actually goes back** (regression): rate a card, wait for the next one
   to render, then ⌘Z. The RESTORED card must appear immediately. The bug this
   guards: it kept the new card on screen and the restored one only turned up
   as the *next* card. Repeat with a fast ⌘Z fired before the next card renders
   (queue empty mid-advance) — same result, and Anki must not error, since
   guiUndo is now serialized behind the settling guiAnswerCard.
5. **Focus start on v2**: with Card display = v2, start a Focus session — the
   first card must appear on its own (no page reload). Guards the poke-buffer
   fix: pokes fired into the still-loading overlay frame used to be dropped
   (console showed a postMessage target-origin error) and the shell hung on
   "Fetching card…"; the overlay also re-pulls on its own now.
6. **Renderer switch mid-session**: while a Focus session is running, flip
   Settings → Card display in both directions. The session must hand over in
   place — fullscreen Focus chrome with the current card on the same tab,
   never a passive corner card and never a leftover frozen overlay from the
   outgoing renderer. (SHOW_CARD carries the session mode for this.)

## v2 sandbox: per-side deck-JS parity (IO image fix)

The v2 answer document keeps a HIDDEN copy of the front markup (one-by-one
hints, autoplay prefix-skip need it) — but it must be markup-only: its ids are
stripped and its scripts left inert, so deck JS addresses the VISIBLE side
like on Anki's own back page. Regression that motivated this: Image Occlusion
ships `#io-original { visibility: hidden }` plus a reveal script; duplicate
ids made the script un-hide the invisible front copy and the answer's image
never appeared ("masks but no image"). Browser-only behavior — manual, v2:

1. **IO card**: front shows image + question masks; Show Answer keeps the
   image with the answer masks on top; "Toggle Masks" hides/shows the mask.
2. **AnKing cloze one-by-one**: N / , still reveal (template-native JS wins
   when it runs; the built-in port only engages if the clozes aren't already
   wrapped).

## Onboarding wizard (first-run setup, v2.3+)

The classifier is covered by `tests/anki-client.test.mjs`; these flows need a
human because they cross into Anki's GUI (full matrix + rationale:
docs/ONBOARDING_IMPLEMENTATION_GUIDE.md §6.1). Restore AnkiConnect's config
(Tools → Add-ons → AnkiConnect → Config) after the gated tests.

1. **Fresh install**: remove + re-add the unpacked extension → wizard opens
   once (a plain ⟳ reload must NOT open it); with Anki already running it
   lands on "✓ Connected" directly.
2. **Forced 403** (config: `"webCorsOriginList": ["http://example.com"]`):
   popup footer shows "Connect to Anki ›" and is clickable; wizard shows "One
   click to connect"; [Request access] → dialog appears in Anki → **Yes** →
   auto-recovers, origin appended to the config. Repeat choosing **No**
   (slow-denied copy) and **No + Ignore further requests** (instant-denied
   copy with the `ignoreOriginList` fix instructions).
3. **API key**: set `"apiKey": "test123"` → APIKEY screen + Settings field
   roundtrip; a wrong key shows the inline error; unset after.
4. **Profile picker**: File → Switch Profile, stay at the picker → footer
   "Open a profile in Anki"; wizard auto-advances once a profile loads.
5. **Port conflict**: quit Anki, `python3 -m http.server 8765` → "Something
   else is using Anki's port"; custom-port field works end-to-end.
6. **Dialog limbo**: click [Request access], answer nothing in Anki, open the
   popup → "Anki is busy" state; dismissing the dialog recovers everything.
7. **Regression**: adding a duplicate note in Create must NOT paint the
   footer red (action errors are not connection errors).

## Phase 3 part 1 — disclosure gate, reset tool, badge

Automated: `tests/disclosure-gate.test.mjs` (every engagement path refuses
pre-consent and proceeds post-consent), `tests/reset-state.test.mjs`,
`tests/badge.test.mjs`. Manual:

1. **Disclosure**: with fresh state (remove `lockdownDisclosureAcceptedAt` in
   the SW console: `chrome.storage.local.remove('lockdownDisclosureAcceptedAt')`),
   click **Start Focus Mode** → disclosure.html opens, nothing locks. Same for
   ticking Always On / the 3-day schedule lock; painting a schedule or saving a
   blacklist line saves normally but opens the disclosure once (entries stay
   inert until accepted — verify no lock engages during a painted slot).
   Accept → all of the above work and the page never opens again.
2. **Reset extension state** (Settings → Maintenance): start a Focus session,
   then reset → overlay drops on every tab, popup returns to Idle, a filled
   schedule block re-engages within a minute (reset is not a bypass), and any
   2× skip debt is still owed on the next session.
3. **Badge**: idle = empty; Focus session = red cards-left counter that counts
   down as you answer; between sessions = amber minutes ticking down; quit
   Anki mid-session → `!` with an explanatory tooltip; reopen Anki → recovers.

## Phase 3 part 2 — live shell port (v2 renderer)

Automated: `tests/shell-port.test.mjs` (snapshot on connect, pushes on
transition, disconnect cleanup, no card data on the wire). Manual, with
the v2 renderer selected (Settings → Card display → "Full deck support"):

1. **Live progress**: during a Focus session the "N / M" counter updates the
   instant a card is answered — including in a second locked tab that isn't
   the one you answered in.
2. **Connection banner**: quit Anki mid-session → a red banner appears inside
   the overlay ("Anki isn't reachable — reopen Anki and this session will
   continue"); reopen Anki and answer → banner clears. Repeat with the
   profile picker open (distinct copy).
3. **Port survives SW idle**: leave the overlay untouched for ~1 minute, then
   answer a card — everything still updates (the shell reconnects lazily on
   its next pull).

## Phase 4/5 prep — IO handoff + keyboard command

4. **IO handoff via storage.session**: right-click an image → editor opens
   with it; popup "Occlude a screenshot" → editor in crop mode; a huge image
   (right-click a 6000 px+ photo) → arrives re-encoded as JPEG, or the editor
   shows the paste/upload hint instead of failing silently. One-release
   migration: a payload written by the previous version (storage.local) still
   loads once.
5. **Keyboard command**: bind "Show one Anki card" at
   chrome://extensions/shortcuts → fires on any http(s) page; unbound by
   default on fresh installs.

## Update/reload resilience — orphaned content script (fail-open)

Reloading or updating the extension invalidates content scripts in every open
tab; before this fix a mid-session tab kept a zombie lockdown overlay with
dead buttons that even blocked F5. Now the orphan detects it and fails open.

1. Start a Focus session so the overlay is up on a tab. Reload the extension
   (⟳ at chrome://extensions). On the locked tab, press Space (or wait ≤20 s
   for the watchdog): the overlay and backdrop remove themselves, F5 works
   again, background media un-pins, and a small toast says "Anki extension
   was updated — reload this page to continue reviewing." No uncaught
   "Extension context invalidated" errors in the tab console.
2. Reload that page: the fresh content script re-asserts the lockdown via
   the background (session state survived) and the card comes back.
3. Steps 1–2 exercise the classic shadow-DOM teardown (the default). Repeat
   once with Card display → "Full deck support" so the v2 iframe + backdrop
   teardown is covered too — both renderers ship, so both must fail open.

## QA batch 2 fixes (2026-07-19) — re-verify these

Verified by automated tests + headless layout render; the behavioral half
needs a human against live Anki.

1. **Stale API key self-heal**: set AnkiConnect `"apiKey"`, connect, then set
   it back to `null` in the config → the extension keeps working (it detects
   the now-stale stored key, retries keyless, drops it). Switching profiles no
   longer wrongly prompts for a key. The APIKEY screen copy now tells you
   where to find the key and to leave it blank if the config says `null`.
2. **Create tab**: Type + Deck are now separate side-by-side pickers (deck
   defaults to the review deck, persists to `createDeck`). Toolbar B/I/U now
   also has x²/x₂/•/∫x/✕ — all fire `execCommand` on the focused field.
   Adding a note shows an inline result line: green "Added ✓", or a specific
   error (duplicate / cloze-needs-{{c1}} / empty-field) instead of silently
   doing nothing.
3. **Chime toggle**: Settings → "Play a chime when a session completes"
   (default on) → unchecking silences the post-session ding.
4. **One-by-one is no longer a setting**: it follows the note's own
   `#one-by-one` marker (AnKing field), like Anki. Verify an AnKing note with
   the field set reveals one-by-one, and a normal cloze reveals all at once —
   with NO extension toggle involved. **[If rendererV2's own AnKing template
   JS also does one-by-one, watch for double-wrapping — flag it.]**
5. **Corner buttons (legacy renderer)**: ✏️ and the IO "Reveal All" no longer
   overlap the answer bar or the tag strip — they measure the controls height
   (ResizeObserver) instead of a fixed offset. Check on a tagged card and on
   answer-side (4 ease buttons taller than Show Answer).
6. **Overlay bottom bar (rendererV2)**: Edit bottom-left, More ▾ bottom-right
   (Replay Audio / Undo in the menu). Confirm Edit opens the field editor and
   More's items work.
7. **"+ current site"** buttons (Settings → Whitelist/Blacklist headers) add
   the active tab's host to the respective list.

## QA batch 3 (2026-07-19) — More menu + Focus profiles

### "More" menu / Edit button (both renderers)

Automated: `tests/card-actions.test.mjs` (every action's AnkiConnect call shape
+ the advance flag). The pencil ✏️ is gone — Edit sits bottom-left of the
answer bar, More ▾ bottom-right, matching Anki.

1. **Layout**: Edit left, Show Answer / ease buttons centre, More right — on
   both the question and answer sides, and with a tag strip present (nothing
   overlaps). Repeat in the other Card display mode — the bar is deliberately
   the same shape in both, so a difference here is a bug.
2. **Actions** (each shows a toast, and the card advances where Anki would):
   Flag (7 colours + ✕ clear — check the flag shows in Anki's browser),
   Suspend Card, Suspend Note, Mark Note (toggles the `marked` tag both ways),
   Reset Card, Set Due Date… (try `0`, `3`, `3-5`), Delete Note (confirms
   first), Card Info (panel; Close returns to the card).
3. **Shortcuts**: `@` suspend card, `!` suspend note, `*` mark, `I` card info,
   `R` replay, `5` pause/resume audio, `6` −5s, `7` +5s, `E` edit. In passive
   mode (page focused, v2 renderer) the same keys work via the forwarder.
   `1`-`4` must still rate the card, and `5`/`6`/`7` must not.
4. **Not implemented on purpose** — confirm they are simply absent, not
   broken: Bury (AnkiConnect has no bury action), Deck Options, Previous Card
   Info, Create Copy, Record/Replay Own Voice, Auto Advance.

### Focus profiles

Automated: `tests/focus-profiles.test.mjs` (model, legacy-grid migration,
which settings a session resolves to). Manual:

5. **Migration**: with an existing painted schedule, open the Schedule tab →
   one profile named "Focus" appears, seeded with your current Focus-tab
   quota/interval, and every previously-filled block keeps blocking (now in
   that profile's colour). Nothing about your schedule's behaviour changes.
6. **Create + assign**: add a second profile (e.g. Deep 20c/10:00 and Light
   5c/2:00), select one, paint a block; select the other, paint a different
   block → cells take each profile's colour. Painting a block with its own
   profile again clears it. Day/time labels fill with the selected profile.
7. **It actually runs**: put a Deep block on the current half-hour → the
   session that engages uses Deep's quota, and the break after it uses Deep's
   length (worker console logs the profile name). Move to a Light slot →
   Light's numbers. Outside every block, a manual Start Focus Mode still uses
   the Focus tab's numbers.
8. **Delete**: deleting a profile warns when blocks use it and clears those
   blocks; the last profile can't be deleted.
9. **Lock interaction**: with the 3-day lock on, profiles can't be created,
   edited or deleted and the grid can't be painted (editing "20 cards" down to
   "1" would otherwise be a trivial escape). After it expires, both unfreeze.

## Card display setting + card sizing (2026-07-26)

1. **The setting**: Settings → Card display is a toggle, **off (Classic)** on a
   fresh profile. Turning "Full deck support" on swaps the renderer on an
   already-open card **without a page reload** (content.js listens on
   storage.onChanged); off tears the v2 frame down. The help line under it
   changes with the state. Help → About and the diagnostics report both track
   the current choice.
2. **Passive size**: the corner card is ~400×400 and stays out of the way on a
   1280×800 laptop — not the old 420×540 portrait slab. All four ease buttons
   are visible with the tag strip present, Edit bottom-left, More ▾
   bottom-right (they drop to a second row under 520px — that is intentional,
   not a wrap bug).
3. **Focus size**: the lockdown card is noticeably larger than passive —
   `min(94vw, 1040px)` × `min(92vh, 1000px)`, matching the classic renderer's
   new cap. Check on the smallest screen you have that it does not touch the
   viewport edges.
4. **Both renderers**: repeat 2–3 in Classic. The two should feel like the same
   product at the same sizes; a visible size jump when switching is a bug.
6. **Same furniture in both modes** — toggle mid-session and compare: top
   progress bar, "FOCUS MODE" label, ⏸ 15s, Emergency Unlock, cards-left
   counter, then the tag strip directly above the Edit / answer / More bar.
   Emergency Unlock is new to Classic (it was v2-only, popup-only before) —
   check it hides while 2× skip-debt is outstanding, confirms before firing,
   and actually drops Focus. The tag strip is new to v2 — check it honours
   "Show tags under the card", shows leaf labels with the full path on hover,
   and scrolls horizontally instead of wrapping.
7. **Note-type styling is gone as a checkbox**: Settings has no "Use note
   type's card styling" row. Classic never applies the note's `.card` rules;
   Full deck support always does. A profile that had the old setting ON should
   land on Classic's look, not a half-state.
5. **Deck content stays inside the card** (classic renderer, AnKing/AnkiHub
   decks): the note type pins its own tag list with `position: fixed`, which
   used to escape the card and smear across the bottom of the *screen*,
   underneath the Focus overlay, several copies overlapping. `.anki-card-content`
   now sets `contain: paint`, making it the containing block for fixed and
   absolute descendants. Check on an AnKing card with "Use note type's card
   styling" ON: no stray tag bar at the screen edge, in passive and in Focus.
   Also confirm nothing the deck legitimately positions has gone missing —
   this is the one change with a plausible regression surface.

## Diagnostics / bug reporting (alpha prerequisite)

The privacy contract in `shared/diagnostics.js` is covered by
`tests/diagnostics.test.mjs`; what needs a human is that the button works in a
real popup and that the report is *useful*, not just safe.

1. **Happy path**: Settings → Copy diagnostics (and Help → Copy diagnostics).
   Button flips to "✓ Copied to clipboard"; paste into a text editor → valid
   JSON. The same report is also printed to the popup console.
2. **Read it as a stranger would**: no deck names, no note-type names, no site
   from your white/blacklist, no card text, no API key, no page URLs. If any
   appear, that is a release blocker — fix the collector, not the test.
3. **Worth having**: with Anki quit, let a passive session try and fail a few
   times, then copy → `anki.*` entries appear in `errors` with an `n` repeat
   count rather than 25 identical lines, and `anki.state` is `UNREACHABLE`.
4. **Dead worker**: chrome://serviceworker-internals → stop the extension's
   worker (or `chrome://extensions` → inspect → close), then immediately copy
   diagnostics. It must still produce a report. `worker.responsive` may be
   `true` (Chrome revives the worker to deliver the ping) — what matters is
   that the report is never blocked by the worker's state.
5. **Version surfaces**: footer shows `v<manifest version>`; clicking it opens
   the Help tab; Help → About shows the same version and the active renderer
   ("classic display" / "full deck support"), tracking Settings → Card display
   in both directions.
6. **Contact links**: with `shared/support.js` still empty, the About links row
   is empty — no dead link renders. After filling it, "Report a bug ›" opens
   the issue tracker (or a pre-addressed mail draft) and "Privacy ›" opens the
   hosted policy.

## Phase 2 (renderer) — deck compatibility matrix (to fill in)

Side-by-side against Anki desktop, per deck class:

| Deck class | What to compare |
|---|---|
| AnKing-style (one-by-one, hints) | reveal order, hint toggles, styling |
| Image-heavy | every image renders, correct sizing |
| Audio-heavy | [anki:play] buttons, autoplay, R replay, answer cutoff |
| Cloze (incl. type-in-cloze) | cloze number, typed-answer diff |
| Math (KaTeX/MathJax delimiters) | rendering parity |
| JS templates (Persistence pattern) | front→back state, no console errors |
