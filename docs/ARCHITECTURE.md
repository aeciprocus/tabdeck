# v1 Public Architecture: AnkiConnect All-in-One

Status: proposed 2026-07-17; approved same day. Product decisions fixed by Christian.
Progress: Phase 0 ✅ (tag v2.4) · Phase 1 ✅ (part 1: ES-module decomposition, load-tested;
part 2: atomic sessionState doc + migrator — tag v2.5) · Phase 2 parts 1–2 ✅ (opt-in
rendererV2 — exposed 2026-07-26 as a user setting, Settings → Card display; classic
is the default, v2 is opt-in "Full deck support (beta)"; deck-matrix QA + the
decision on whether the classic path is ever removed both still pending) · Phase 3 part 1 ✅
2026-07-18 (disclosure gate before any lockdown engagement — disclosure.html +
background/disclosure.js guards in all four entry paths; "Reset extension state" tool —
background/maintenance.js + Settings button, preserves debt/settings/consent; toolbar
badge — background/badge.js: cards-left / break-minutes / '!' on unreachable Anki) ·
Phase 3 part 2 ✅ 2026-07-18 (Port-driven live shell: background/shell-port.js pushes
data-light session/connection snapshots to connected overlay shells on every
sessionState/ankiState transition; in-overlay connection-lost banner with per-state
remedy copy; break countdown intentionally lives on the badge/popup — the overlay is
torn down during breaks, so there is nothing to count down inside). Anki-parity pass ✅ 2026-07-19: shared "More" menu model (shared/card-menu.js) +
worker-side actions (background/anki/card-actions.js: flag, suspend card/note, mark,
reset, set due date, delete, card info, audio pause/seek) driving BOTH renderers, with
Edit bottom-left / More bottom-right replacing the floating ✏️; deliberately omits
what AnkiConnect can't do (no bury action exists — never faked via a raw queue write).
Focus profiles ✅ 2026-07-19: schedule cells hold a profile id instead of a boolean
(shared/focus-profiles.js + one-time migration of legacy grids); each profile carries
its own quota + break length, resolved per session by background/modes/focus-settings.js;
the 3-day lock now freezes profile edits too. Phase 4/5 prep ✅
2026-07-18: IO screenshot
handoff → storage.session with 8 MB cap + OffscreenCanvas shrink (unblocks the
unlimitedStorage drop at cutover), unbound `show-card-now` command,
minimum_chrome_version 112, docs/PRIVACY.md + docs/STORE_LISTING.md drafted
(placeholders: support email, privacy URL, screenshots).

## Product decisions (fixed)

- Keep mirror mode: real Anki scheduler/review fidelity by driving the actual Anki review flow.
- Maximum practical deck compatibility, including shared decks with advanced HTML/CSS and JS templates.
- User warnings are NOT the security model.
- Best public architecture for the Chrome Web Store, even if it requires a cleaner refactor.
- Functionality unchanged: review cards, create cards, passive mode, scheduled lockdown mode.
- Lockdown remains core; architecture/UX must be store-compliant, predictable, clearly disclosed.
- Raw card HTML is never injected into the host page DOM.

## 1. Core problem and proposed architecture

Every hard requirement collides in one place: untrusted deck JavaScript must actually run, on top of
arbitrary web pages, with warnings explicitly not being the security model. That rules out sanitization
as the primary mechanism (sanitizers exist to remove scripts) and rules out page-DOM injection entirely.
The only architecture satisfying all three is origin isolation: run card content in a browsing context
where arbitrary JS is harmless because there is nothing to steal and nothing to reach.

Chrome MV3's primitive for this is the manifest-sandboxed extension page: a page listed under
`"sandbox"` runs in a unique opaque origin — no chrome.* APIs, no extension storage, no cookies,
no same-origin anything — but its CSP permits inline scripts and eval.

Architecture: two nested frames mounted by a minimal content script.

```
Host page (any website)
└─ content.js  — mounts/positions the overlay, nothing else touches page DOM
   └─ <iframe overlay.html>          PRIVILEGED — extension origin
      │  Shell UI: answer buttons, intervals, progress, timer,
      │  edit panel, emergency unlock. chrome.runtime Port to background
      │  (authenticated by construction).
      └─ <iframe card.html>          SANDBOXED — unique origin
            Deck HTML + CSS + JS, math engine, media playback.
            Talks ONLY to overlay.js via postMessage.
```

Why two layers, not one sandboxed frame directly in the page:

- Authenticated channels. overlay.html is extension-origin → chrome.runtime.connect directly; the host
  page cannot forge "answer card" / "session complete" (content-script postMessage is
  origin-indistinguishable from the page's own — a one-layer design would be spoofable). Inner boundary:
  card.html accepts messages only where `event.source === window.parent` (the extension frame).
- Un-spoofable chrome UI. Buttons/intervals/progress/Emergency Unlock live in extension origin; a
  malicious deck can draw anything inside its own frame but cannot fake or click the controls that
  drive Anki; the host page can't read or restyle any of it.
- Card content never exists in any web-page context (privacy upgrade; today cards sit in every page's DOM).

Supporting decisions:

- Background becomes a real orchestrator (ES-module SW): one session state machine, one atomic storage
  document, modes (passive/lockdown/blacklist/schedule) as strategies over it.
- Anki adapter: anki-client.js (transport, keep) + mirror.js owning guiDeckReview → guiCurrentCard →
  guiAnswerCard choreography; fixed setTimeout sleeps replaced with bounded poll-until-changed
  (pattern already proven in undoLastAnswer). Hard rule enforced by `getOrStartReview`: never call
  guiDeckReview while the reviewer already has a card up. guiAnswerCard/guiUndo return before Anki's
  collection op finishes, and guiDeckReview's moveToState('overview') runs Reviewer.cleanup(), which
  nulls reviewer.card — the pending `after_answer` callback then crashes Anki with
  `'NoneType' object has no attribute 'load'`. Read guiCurrentCard first and poll it forward instead.
- Math and media move inside the sandbox. KaTeX leaves content_scripts (no more 275KB on every page
  load). Media travels as transferred ArrayBuffers; blob URLs minted inside the sandbox document.
- Lockdown stays DOM-overlay-based (soft enforcement, disclosed as a self-commitment tool), shell UI
  unreachable by page scripts.

## 2. Options and tradeoffs

A. Sanitized shadow DOM (current + DOMPurify): cheapest; cannot run deck JS → fails compatibility
   requirement; failure mode is maximal (one sanitizer bypass = XSS on every site). Rejected as primary.
B. One privileged extension iframe rendering cards: card JS gets extension-origin privileges
   (chrome.runtime, storage, forged answers). Catastrophic. Never.
C. Two-layer privileged shell + manifest-sandboxed renderer (RECOMMENDED): max compatibility still
   defensible (scripts + eval run, Anki CSS verbatim). Costs: frame plumbing, message protocol, media
   transfer, persistence story (solved), ~one frame-load first-paint cost (pre-warm at session start).
   Same pattern password managers use; reviewers recognize it.
D. Remote-hosted renderer: card content leaves device, server forever, breaks offline. Rejected.
E. Side panel / separate tab: not the product (lockdown must interpose on the page; sidePanel.open
   needs a user gesture). Post-v1 optional passive surface at most.

Orchestration: multi-key storage keeps the desync bug class (worker dies between set() calls);
single-document state machine eliminates it. Lockdown: DNR hard-block changes the product and invites
parental-control scrutiny; tab-redirect loses review-in-place. Overlay stays.

## 3. Target architecture decisions

1. Two-layer rendering. Content script mounts, positions, forwards a whitelisted keystroke set; never
   sees card data.
2. Fresh sandbox document per card side (matches Anki desktop lifecycle: const redeclarations,
   init-on-load, Persistence library). Cross-side state via a synchronous sessionStorage/localStorage
   shim defined by renderer bootstrap BEFORE card HTML injection, hydrated from a snapshot in the
   render payload (sandboxed docs throw on real storage access; the shim is what Anki-Persistence probes).
3. Anki env emulation: .card/.cardN body classes, nightMode synced to theme, pycmd stub (no-op → false),
   [anki:play:*] markers → audio buttons, [[type:...]] + diff, cloze/one-by-one — existing content.js
   logic relocated.
4. Background: ES modules; sessionState doc written atomically per transition; one migrator from legacy
   keys; mirror.js polls until state change (bounded) instead of fixed sleeps.
5. Audio stays on the offscreen document. Completion chime becomes a bundled asset (replaces mixkit URL).
6. No bundler, no framework. Plain ES modules (SW + pages), classic script for the tiny content script.

## 4. Migration plan

Code moves, it isn't rewritten:

| Today | Becomes |
|---|---|
| background.js (1,240-line monolith) | background/ modules; state access rewritten against session doc |
| anki-client.js | background/anki/client.js, unchanged |
| mirror/answer/undo flows in background.js | background/anki/mirror.js |
| content.js card rendering (~1,800 of 2,324 lines) | renderer/card.js + overlay/overlay.js |
| content.js overlay/lockdown mounting | content/content.js (~200 lines) |
| KaTeX in content_scripts | renderer/vendor, sandbox-only |
| popup.js settings sections | options/ page; popup keeps daily-driver controls |
| setup.*, io-editor.*, offscreen.* | move into folders, logic unchanged |

Storage migration once on update (onInstalled reason 'update'): legacy keys → sessionState + settings
docs → delete legacy keys. Settings keep shapes inside the new doc.

Risk management (no git history yet): Phase 0 is `git init`; every phase ends with a tagged, loadable,
manually tested build. rendererV2 flag exists only during Phase 2 development; old path deleted at
phase end.

## 5. File/module structure

```
AnkiExtension/
├─ manifest.json
├─ background/
│  ├─ index.js            # SW entry: event wiring only
│  ├─ session.js          # state machine + atomic sessionState doc + migrator
│  ├─ scheduler.js        # alarms: passive interval, break timer, schedule heartbeat
│  ├─ modes/passive.js lockdown.js blacklist.js schedule.js
│  ├─ anki/client.js mirror.js media.js
│  └─ audio.js            # offscreen lifecycle + playlist
├─ content/content.js content.css      # mount/re-assert overlay, key forwarding, page-media pause; backdrop dim
├─ overlay/overlay.html .js .css       # privileged shell
├─ renderer/
│  ├─ card.html           # manifest-sandboxed
│  ├─ card.js             # bootstrap: storage shim, pycmd stub, script activation,
│  │                      # media/blob rewrite, math, type-in, cloze, audio markers
│  ├─ card.css
│  └─ vendor/katex/       # (or mathjax/ later) — sandbox-only
├─ popup/ options/ setup/ io-editor/ offscreen/
├─ shared/messages.js settings.js url-match.js
├─ assets/ (icons, chime.mp3)
├─ docs/ (ARCHITECTURE.md, PRIVACY.md, listing text)   # excluded from package
├─ tools/package.sh
└─ tests/                 # session-state, url-match, fake AnkiConnect server
```

## 6. Implementation phases

- Phase 0 — Foundation (0.5d): git init + .gitignore; tools/package.sh; drop "scripting" permission;
  bundle license-clean chime; dev notes → docs/. Tag v2.4.
- Phase 1 — Background decomposition (2–4d): "type":"module"; module split; sessionState doc +
  migrator; shared/messages.js; poll-until-changed in mirror flows. Unit tests: state machine
  (debt/schedule/blacklist interactions), url-match. Behavior-identical. Tag v2.5.
- Phase 2 — Renderer (1–2wk, the heart): overlay.html + card.html; render payload
  {html, css, side, ord, media: ArrayBuffers, storageSnapshot, theme}; port rendering features;
  script activation via re-created <script> nodes; storage shim; pycmd stub; content.js → mounter;
  REMOVE KaTeX from content_scripts. Exit: side-by-side vs desktop Anki on AnKing (one-by-one, hints),
  image-heavy, audio-heavy, cloze, math, Persistence-JS decks. Tag v3.0.
- Phase 3 — Session UX & lockdown compliance (3–5d): Port-driven live shell UI; first-run disclosure
  screens BEFORE lockdown/schedule can engage; badge state; break countdown; "Reset extension state"
  tool; persistent-failure surfacing.
- Phase 4 — Surfaces (3–5d): options_ui page (schedule grid, black/whitelist, timers, deck); slim
  popup; commands API shortcuts.
- Phase 5 — Store readiness (2–3d + review latency): permission audit; privacy policy; listing
  (single-purpose statement, per-permission justifications, screenshots incl. lockdown disclosure,
  demo video); beta cohort; expect 1–3wk broad-permissions review.
- Phase 6 — Post-v1 compat backlog: @font-face media fonts; MathJax swap option; Web Speech {{tts}}
  approximation; video files; per-deck compatibility report.

## 7. Compatibility vs native Anki

Identical by construction: scheduling/FSRS/daily limits/learn-ahead/day boundaries (mirror mode = real
Anki decides), template CSS, cloze, type-in + diff, hints, images, [sound:]/[anki:play] audio, night
mode, most template JS incl. the Persistence pattern.

Different, and why:
- pycmd / AnkiDroid bridges are stubs (IPC into desktop Python / Android Java; nothing on the other
  end in a browser; AnkiWeb has the same limitation). Buttons calling them no-op cleanly.
- Remote <script src> in templates won't load (CWS remotely-hosted-code policy). Bundled math engine
  provided; arbitrary CDN libs blocked. Remote DATA (img/audio/fonts over https) allowed.
- Storage is shimmed, not real: cross-side/cross-card state within a session matches Anki; cross-DAY
  localStorage persistence won't survive (sandboxed origins have no persistent storage — the security
  property itself).
- Layout viewport is the overlay, not the Anki window: media queries/absolute layouts may reflow.
  Mitigation: generous default width + "wide card" setting.
- {{tts}} absent in v1 (desktop TTS is OS-level; Web Speech approximation later, different voices).
- Very large media (long videos) impractical over base64/AnkiConnect; capped with clear in-card message.

## 8. Store policy and permissions

Final permissions: storage, alarms, offscreen, tabs, contextMenus.
Dropped: scripting (never called), unlimitedStorage (IO screenshot handoff → chrome.storage.session,
capped ~10MB, downscale if needed).
Host permissions: http://127.0.0.1/* (AnkiConnect; match patterns are port-agnostic) and <all_urls>
(overlay must appear on any site; IO-from-image fetches arbitrary image origins). Justification draft:
"The extension overlays flashcards on the page the user is viewing, on any site, and its focus mode
covers arbitrary sites the user opts to restrict; all network traffic is to the user's local Anki
instance."

Manifest mechanics:
- "sandbox": {"pages": ["renderer/card.html"]}
- sandbox CSP: `sandbox allow-scripts allow-modals; script-src 'self' 'unsafe-inline' 'unsafe-eval';
  object-src 'none'; child-src 'none'` + `img-src/media-src/font-src 'self' data: blob: https:`
  (no allow-popups, no allow-forms, no remote scripts). 'unsafe-eval' inside a sandboxed page is the
  documented purpose of the sandbox key — say so in review notes.
- web_accessible_resources: overlay.html, card.html, renderer assets, use_dynamic_url: true. WAR
  listing also exempts the overlay from strict page CSP (mounts on GitHub etc.).
- Extension pages keep default strict CSP. Zero remote code anywhere; chime + math bundled.

Lockdown posture: self-imposed focus tool, never parental-control claims. Disclosure screens (Phase 3)
before first engagement; Emergency Unlock always available; uninstall always possible; both stated in
the listing. Data disclosure: NO data collected; sole network peer is 127.0.0.1; one-page privacy
policy saying exactly that (a listing differentiator).

Residual review risk: all-URLs content script + sandbox + eval = slow review lane regardless.
Mitigations: crisp justifications, demo video, and a ~200-line content script a reviewer can actually read.

## Bottom line

One big move — card rendering out of the page into the sandboxed two-frame stack — plus one medium
move, the atomic session document. Everything else is straightforward once those land. Mirror mode,
offscreen audio, schedule machinery, and anki-client.js are already right and carry over nearly
untouched. Phases 0–2 are the project; guard that scope.
