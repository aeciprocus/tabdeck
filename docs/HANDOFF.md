# Handoff — TabDeck (as of 2026-07-26)

> **Name settled 2026-07-26: TabDeck.** Store name is "TabDeck for Anki"
> (`manifest.name`) — the "for Anki" suffix keeps store search without implying
> a first-party Anki product; `short_name` and every UI surface say plain
> "TabDeck". Don't reintroduce "AnkiConnect" or "Chrome" into the name: the
> first is Alex Yatskov's add-on, the second is against Google brand policy.

For a fresh session picking this up. Read this, then `docs/ARCHITECTURE.md`
(the plan of record), `docs/TESTING.md` (what still needs a human), and
`docs/ALPHA.md` (the alpha support channel + pre-post checklist).

---

## 1. State in one paragraph

MV3 Chrome extension that reviews/creates Anki cards through the AnkiConnect
add-on. Mid-way through a planned refactor ("v1 public architecture",
ARCHITECTURE.md): Phases 0–1 are committed; Phase 2 (sandboxed two-frame
renderer) is code-complete but **still unverified by a human, and is now an
opt-in user setting rather than the default** (§3); Phase 3, Phase 4/5 prep,
and alpha prep are built on top.
Everything through alpha prep is **committed** as of 2026-07-26 (branch
`phase3-alpha-prep`, on top of `a2ba716`). manifest version `2.5`.
`npm test` → **141 pass / 1 skipped** (the skip is the live-Anki smoke, which
runs only when Anki is up) across 20 test files.
`bash tools/package.sh` → `dist/tabdeck-v2.5.zip`.

Current goal is an **alpha**: hand the unpacked zip to strangers via a Reddit
post and collect reports (`docs/ALPHA.md`). Renderer QA no longer gates the
post — classic is the default again and v2 is opt-in (§3), so testers land on
the path with mileage. What remains is the user's: the three ☐ support
constants, and running the manual checklists in `docs/TESTING.md`, none of
which a human has run yet.

---

## 2. Ground truths — do NOT re-derive these

Verified 2026-07-16..19 by reading the installed add-on source
(`~/Library/Application Support/Anki2/addons21/2055492159/`, Nov-2025 build,
Anki 25.09) and live probes. Full detail + citations in
`docs/ONBOARDING_IMPLEMENTATION_GUIDE.md` §1/§7.

- **CORS is mostly a non-issue.** Since 2021-05-06 AnkiConnect blanket-allows
  any `chrome-extension://` origin *as long as the default `"http://localhost"`
  entry remains in `webCorsOriginList`*. Extension contexts with host
  permission bypass browser CORS. So a default install needs **zero** config.
  Blocked origins get **HTTP 403 with an empty body** — check `status` before
  `.json()`.
- **`requestPermission`** is exempt from the origin gate AND the apiKey check;
  idempotent (instant "granted", no dialog, when already allowed). "Yes"
  persists the origin. Its HTTP response **blocks until the Anki dialog is
  dismissed**, and the server is single-threaded → never call it from a
  passive health check; pause polling while it's in flight; ~300 s timeout.
- Source field is **`requireApikey`** (lowercase k); the README says
  `requireApiKey`. Read both.
- `version` works **before a profile is open**; collection actions then error
  `"collection is not available"` (**lowercase**).
- apiKey travels as a **top-level `key`** field, checked before dispatch.
  Sending a key to a server whose apiKey is `null` **fails** — hence the
  stale-key self-heal in `client.js`.
- Config (`webCorsOriginList`/`apiKey`/`ignoreOriginList`) is re-read per
  request → **no Anki restart needed**. **`webBindPort` is the exception**
  (socket binds once at startup).
- **There is no `bury` action.** Burying would mean writing `card.queue`
  directly (needs the API's danger flag, skips sibling-burying). Deliberately
  not implemented — don't "add bury" without re-checking this.
- `setSpecificValueOfCard` permits `flags` without the danger flag → that's
  how card flagging works.
- Unpacked extension ID = sha256(abs folder path) → a-p mapping. Moving the
  folder changes it (harmless under blanket-allow).

---

## 3. Conventions / gotchas

- **No build step, no bundler, no framework.** Plain files.
- **Dual-context files** (classic script that attaches to `globalThis`, so the
  ES-module worker *and* classic pages can both use it — must not use
  `export`): `background/anki/client.js`, `shared/card-menu.js`,
  `shared/focus-profiles.js`, `shared/diagnostics.js`, `shared/support.js`.
  The worker side-effect-imports them; pages load them via `<script src>`;
  `card-menu.js` is also a content script.
- Background is `"type": "module"` under `background/`; `content.js`,
  `popup.js`, `overlay/overlay.js`, `setup.js`, `disclosure.js`,
  `io-editor.js` are classic.
- **`background/session-state.js` is the ONE writer** of volatile session
  state — every transition is a single atomic `set()`. UI surfaces request
  changes via messages; they never write session keys.
- **Mirror mode**: the extension drives Anki's real reviewer
  (`guiDeckReview` → `guiCurrentCard` → `guiAnswerCard`), so Anki does all
  scheduling. After a mutating card action the router re-runs the fetch to
  re-sync the GUI.
- **Never fetch AnkiConnect from `content.js`** — page-origin requests are
  both 403'd and CORS-blocked. All Anki traffic goes through the worker or an
  extension page. (This was the original "connecting was hard" bug.)
- `tests/chrome-stub.mjs` fakes `chrome.*` for node:test; extend it when you
  touch a new API.
- Two renderers exist, and as of 2026-07-26 **which one runs is a user
  setting** (popup → Settings → Card display, key `rendererV2`): **"Classic"**
  (`content.js`, shadow DOM) is the **default** — the user prefers its look —
  and **"Full deck support (beta)"** is v2 (`overlay/` + sandboxed
  `renderer/`). **Absent flag means classic**; all three readers test
  `=== true` (content.js, popup.js Settings+About, shared/diagnostics.js).
  content.js swaps live on the storage change, no page reload. Feature work
  lands in **both**; the planned deletion of the classic path is now a product
  decision, not a foregone one (§6.3).

---

## 4. What was built (all uncommitted)

Chronological. Each has automated tests unless noted.

1. **Onboarding + connection diagnostics** — `background/anki/client.js`
   (single transport: timeouts, typed errors, custom port/apiKey, 9-state
   `diagnose()`, `ankiState` cache), `setup.html`/`setup.js` (11-screen wizard,
   auto-advancing, one-click `requestPermission`), state-aware clickable popup
   footer, Settings→Connection, live Help row, `icons/`. Spec:
   `docs/ONBOARDING_IMPLEMENTATION_GUIDE.md`.
2. **Phase 3 pt 1** — `background/disclosure.js` + `disclosure.html`/`.js`
   (consent gate; **all four** lockdown entry paths refuse pre-consent),
   `background/maintenance.js` ("Reset extension state"; preserves skip-debt,
   settings, consent, and the schedule heartbeat — recovery, not a bypass),
   `background/badge.js` (cards-left / break-minutes / `!` when Anki is down).
3. **Phase 3 pt 2** — `background/shell-port.js`: pushes data-light session +
   connection snapshots to open v2 overlays; in-overlay connection-lost banner.
   Card data never rides the port.
4. **Phase 4/5 prep** — IO screenshot handoff moved to `chrome.storage.session`
   with an 8 MB cap + OffscreenCanvas downscale (unblocks dropping
   `unlimitedStorage` at cutover), unbound `show-card-now` command,
   `docs/PRIVACY.md`, `docs/STORE_LISTING.md` (paste-ready permission
   justifications; ☐ items need the user).
5. **Orphan fail-open** — reloading/updating the extension used to leave a
   zombie lockdown overlay that even blocked F5. `content.js` now detects the
   invalidated context, tears its UI out, releases keys/media, and shows a
   "reload this page" toast. (No unit test — legacy file, slated for deletion.)
6. **QA batch 2 fixes** — stale-apiKey self-heal (fixed the bogus
   profile-switch key prompt), Create tab Type+Deck pickers, working
   x²/x₂/•/∫x/✕ toolbar buttons, inline add-note result/errors (duplicate,
   cloze-needs-c1, empty), chime toggle, corner buttons measure real clearance
   (ResizeObserver), one-by-one now follows the note's `#one-by-one` marker
   instead of a setting, "+ current site" white/blacklist buttons.
7. **QA batch 3 — Anki-parity More menu** — `shared/card-menu.js` (model,
   shared by both renderers) + `background/anki/card-actions.js` (flag,
   suspend card/note, mark, reset, set due date, delete, card info) + audio
   pause/seek in `offscreen.js`. Edit bottom-left, More ▾ bottom-right; the
   floating ✏️ is gone. Omissions are deliberate (§2 bury note).
8. **QA batch 3 — Focus profiles** — `shared/focus-profiles.js` (schedule
   cells hold a profile id, not a boolean; one-time migration of legacy
   grids), `background/modes/focus-settings.js` (resolves quota + break length
   per session: profile inside a block, Focus-tab numbers outside), popup
   profile chips/editor/colored grid. The 3-day lock now freezes profile edits
   too (else editing "20 cards" → "1" is a free escape).

---

9. **Alpha prep — bug-report path** (2026-07-26). `shared/diagnostics.js`
   (dual-context): rolling 25-entry error log in `storage.local` (`errorLog`,
   repeats collapse into a counted entry), worker `error`/`unhandledrejection`
   capture, and `collect()` → the "Copy diagnostics" JSON. Every AnkiConnect
   failure tees in via `background/anki/invoke.js` (the one place both
   swallowing wrappers pass through). Popup: `v<version>` in the footer (opens
   Help), Help → "About & bug reports", Copy-diagnostics buttons in Help and
   Settings → Maintenance. `shared/support.js` holds the ☐ contact constants;
   links render only when filled. Privacy contract (report carries no deck
   names, card content, list entries, URLs, or API key) is enforced by
   `tests/diagnostics.test.mjs` and documented in `docs/PRIVACY.md`.

## 5. Design decisions worth not re-litigating

- **Disclosure gate blocks engagement, not saving.** Painting a schedule or
  saving a blacklist line works pre-consent but stays inert, and surfaces the
  disclosure once.
- **Reset tool preserves skip-debt and the schedule heartbeat** on purpose.
- **Break countdown lives on the badge/popup, not in the overlay** — during a
  break the overlay is torn down, so there's nothing to count down inside.
- **The More menu shows only what genuinely works.** No dead entries.
- **Profiles seed from existing manual settings** so migration is
  behavior-preserving.
- **The two renderers must look like one product.** Same furniture in both:
  top progress bar, FOCUS MODE label, pause, Emergency Unlock, counter, tag
  strip above the answer bar. A feature landing in one renderer only is a bug,
  not a phase. (2026-07-26: Emergency Unlock was v2-only, the tag strip was
  classic-only — both now exist in both.)
- **"Use note type's card styling" is not a setting.** It collapsed into the
  Card display toggle: classic = the extension's look, full deck support = the
  deck's own `.card` rules. Don't reintroduce a third state.
- **The popup builds the diagnostics report itself** (from storage + alarms)
  instead of asking the worker for it. A wedged worker is precisely when a
  tester needs to file a report, so the report must not depend on one; the
  worker is only pinged, to record whether it answered.

---

## 6. What's left (in order)

0. **Settle the product name** — blocks the support email, the Google Form
   title, the store listing, and every screenshot. Two constraints, both
   learned the hard way by others: don't imply an official Anki product
   (r/Anki is primed against that by the unrelated "AnkiApp"), and don't lead
   with "AnkiConnect", which is Alex Yatskov's add-on, not this. The
   `<name> for Anki` pattern satisfies both — it reads third-party while
   keeping "Anki" for store search. Avoid "Chrome" in the name (Google brand
   guidelines). Rename touches: `manifest.json` name, popup `<title>`,
   `docs/STORE_LISTING.md`, `docs/PRIVACY.md`, setup/disclosure page titles.
1. **Commit the 56 files.** Suggested split: (a) onboarding+connection,
   (b) Phase 3, (c) Phase 4/5 prep + orphan fix, (d) QA batches 2–3,
   (e) alpha prep (diagnostics, renderer setting, card sizing).
2. **★ Phase 2 deck-matrix QA.** No longer blocks the alpha (classic is the
   default again, so testers land on the path with mileage), but it decides
   whether v2 can ever become the default — and testers who hit a JS-template
   deck will be pointed at the setting, so v2 still gets real exposure.
   Compare side-by-side against desktop Anki on: AnKing (one-by-one, hints),
   image-heavy, audio-heavy, cloze + type-in, math, Persistence-JS decks.
   **Specifically re-check the user's open reports** — pixorize buttons,
   AnKing tag colors, the flashing "!" indicator. These are *template
   JavaScript*, which the legacy renderer cannot run at all (`innerHTML`);
   they should work in v2. If they don't, that's a real v2 bug. Also watch
   for **double one-by-one wrapping** if AnKing's own script runs in the
   sandbox alongside `setupAnkingOneByOne`.
3. **Cutover — now a product decision, not a scheduled step.** The user likes
   the classic display, so "delete the classic path" is no longer automatic:
   either v2 wins on QA and classic is retired, or both stay and the setting is
   permanent (which keeps the double-maintenance cost forever — say so out loud
   before defaulting to it). Only when classic is actually deleted: delete the
   legacy `content.js` render path, pull KaTeX out of `content_scripts`, drop
   `unlimitedStorage` + `activeTab`, remove the `rendererV2` flag entirely,
   bump version.
4. **Run the manual checklists** in `docs/TESTING.md` (none have been run by a
   human yet: onboarding, disclosure/reset/badge, shell port, orphan
   teardown, QA batches 2–3).
5. **Alpha launch** (`docs/ALPHA.md`): fill the three ☐ constants in
   `shared/support.js` (support email, Google Form URL, hosted privacy URL —
   decided 2026-07-26: Form primary + email fallback, no issue tracker), run
   the pre-post checklist, then post. Reply channel and known-issues comment
   are the user's to run.
6. **Phase 4 surfaces — needs a product decision from the user**:
   `options_ui` page vs. keeping everything in the popup (what graduates,
   what stays daily-driver).
7. **Store submission**: ☐ items in `docs/STORE_LISTING.md` (support email,
   hosted privacy-policy URL, 3–5 screenshots, demo video), then submit and
   expect the slow review lane (all-URLs + sandbox + eval).
8. Phase 6 backlog (post-v1): MathJax swap, `{{tts}}`, video, `@font-face`.

---

## 7. Working agreements with the user

- He tests in real Chrome + real Anki and reports batches of findings; expect
  to triage "is this a legacy-renderer limitation or a real bug" (§6.2). Once
  the alpha is live, the same triage applies to stranger reports — the
  diagnostics blob names the renderer, so ask for it before guessing.
- Prefers open design discussion in prose over multiple-choice menus.
- Taste: minimal UI, no feature creep; bigger visual features go behind
  off-by-default settings.
- Don't invent work when the remaining items are genuinely his — say so.
- Reload caveat: after any extension reload, `onInstalled` fires with reason
  `'update'`, so the setup wizard won't reopen (by design). To see first-run
  flows, remove + re-add the extension, or clear the relevant storage key.

---

## 8. Commands

```bash
npm test                 # 131 pass / 1 skipped, node:test, no deps
bash tools/package.sh    # → dist/…v2.5.zip from an explicit allowlist
node --check <file>      # classic scripts aren't covered by npm test
```
Headless visual checks (used throughout): copy the page + its scripts to a
temp dir, inject a `chrome.*` stub before the script tags, render with
`Google Chrome --headless --screenshot`. Examples of this pattern are in the
session history; it caught two real CSS specificity bugs.
