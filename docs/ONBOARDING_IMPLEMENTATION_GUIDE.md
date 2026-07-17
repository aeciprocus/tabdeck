# Onboarding Implementation Guide — AnkiConnect All-in-One

> **Status: IMPLEMENTED 2026-07-17** (manifest 2.3). The build follows §4 with minor deltas: `anki-client.js` additionally exports `classifyError`; `setup.js` has a small no-`chrome` guard so a plain-file preview renders the welcome screen; the Advanced port box also shows on the `apikey` screen. §6.1's manual QA (forcing states via AnkiConnect config edits) still needs a human pass — the transport/classifier layer was verified by an automated harness against live AnkiConnect + mock servers (all states).

**Audience: the coding AI that will implement this.** This document specifies a first-run setup flow and connection-diagnostics system for the Chrome MV3 extension in this repo. Every behavioral claim about AnkiConnect below is labeled **[VERIFIED]** (read from the installed add-on's source and/or confirmed by live HTTP probes on 2026-07-16), **[INFERRED]** (reasoned, with evidence stated), or **[VERSION-DEPENDENT]** (true for some Anki/AnkiConnect/Chrome versions only). Sources are in §7.

**Repo constraints you must respect** (all verified against the working tree):
- Vanilla JS, **classic scripts, no modules, no build step**. `background.js` is a non-module service worker; `popup.js` lives inside one `DOMContentLoaded` closure; pages load plain `<script src>` tags.
- The owner's UI taste: minimal, no feature creep, no illustrations/progress-dot fluff; bigger visual features go behind off-by-default settings.
- Not a git repo. Make file backups before large edits if you want a rollback path.
- Line anchors cited below were verified on 2026-07-16; re-grep before editing if the tree has changed.

---

## 1. Verified connection model

### 1.1 The one-paragraph truth

A Chrome extension talks to AnkiConnect by POSTing JSON to `http://127.0.0.1:8765` with a host permission covering that origin. Chrome exempts extension contexts (service worker, popup, extension pages) from CORS for hosts they have permission for, so **browser-side CORS never blocks this extension** — only AnkiConnect's *server-side* origin gate can. And on every AnkiConnect released since **2021-05-06**, that gate **automatically allows any `chrome-extension://` origin** as long as the default `"http://localhost"` entry is still present in `webCorsOriginList`. **On a default-config, up-to-date AnkiConnect, this extension connects with zero configuration.** The onboarding problem is therefore *not* primarily CORS: it is detecting and fixing "Anki not running / add-on missing / profile not open / stale add-on / edited config / apiKey / port conflict" with targeted remedies — plus a one-click `requestPermission` recovery for the gated cases.

### 1.2 Server-side origin gate — exact behavior [VERIFIED]

From the installed add-on (`~/Library/Application Support/Anki2/addons21/2055492159/web.py`, build `mod: 1762717231` = 2025-11-09, running under Anki 25.09; identical to GitHub master `plugin/web.py`, last changed 2023-06-23 — compared verbatim):

`allowOrigin()` (web.py:215-245) decides per request:

| Request | Allowed? |
|---|---|
| No `Origin` header (curl, native apps) | **Always allowed** |
| `"*"` in `webCorsOriginList` | Allowed (ACAO `*`) |
| Origin exactly in `webCorsOriginList` | Allowed (ACAO echoes origin) |
| Origin starts with `chrome-extension://`, `moz-extension://`, `safari-web-extension://`, or is `http(s)://127.0.0.1[:port]` — **and** `"http://localhost"` is in `webCorsOriginList` | **Allowed (the blanket-allow)** |
| Anything else | **Blocked** |

Blocked requests get **HTTP 403 Forbidden with an EMPTY body** and are *not executed* (web.py:204-210). Allowed requests get HTTP 200 with `Access-Control-Allow-Origin` echoing the caller.

Live probe transcript (Anki 25.09, this machine, 2026-07-16):

```
POST '{"action":"version","version":6}'  (no Origin)                → 200  {"result": 6, "error": null}
POST  same, Origin: chrome-extension://aaaa…aaaa (unknown, random)  → 200  {"result": 6, "error": null}   ← blanket-allow
POST  same, Origin: https://evil.example                           → 403  (empty body)
OPTIONS preflight w/ Access-Control-Request-Private-Network: true  → 200  + Access-Control-Allow-Private-Network: true
```

**The footgun [VERIFIED]:** the blanket-allow is *conditional on `"http://localhost"` remaining in the list*. A user who ever replaced `webCorsOriginList` (instead of appending) re-enables the 403 wall for all extensions.

### 1.3 `requestPermission` — the one-click connect [VERIFIED]

Source: `__init__.py:402-462`, `web.py:194-201`; official docs in the AnkiConnect README ("This method doesn't require an API key and is the sole endpoint accepting requests from any origin").

- **Exempt from the origin gate** (web.py:194) *and* **exempt from the apiKey check** (`__init__.py:115`). The server itself injects `origin` and `allowed` params; when blocked, it still echoes the caller's origin in ACAO so even web pages can read the reply (web.py:199-200).
- **If the origin is already allowed:** returns instantly with **no dialog** — measured 48 ms on this machine:
  `{"result": {"permission": "granted", "requireApikey": false, "version": 6}, "error": null}`
  ⚠️ Field-name discrepancy: the source and live response use `requireApikey` (lowercase k, `__init__.py:416`); the README documents `requireApiKey`. **Read both spellings.**
- **If the origin is in `ignoreOriginList`:** instant silent `{"permission": "denied"}` — no dialog, forever, until the user edits the add-on config.
- **Otherwise: an always-on-top QMessageBox opens in Anki** — title *"A website wants to access to Anki"*, text *"\<origin\>" requests permission to use Anki through AnkiConnect. Do you want to give it access?*, buttons Yes/**No (default)**, plus a checkbox *"Ignore further requests from \<origin\>"*. It does not require Anki to be focused (window-stays-on-top flag) and works before a profile is opened.
  - **Yes** → the origin is appended to `webCorsOriginList` via `aqt.mw.addonManager.writeConfig` — **persisted to disk, effective immediately** (see §1.5) → response `permission: "granted"`.
  - **No + checkbox** → origin appended to `ignoreOriginList` (the poison state above). Plain **No** persists nothing (retryable).
- **The HTTP response blocks until the dialog is dismissed** (`msg.exec()`), and AnkiConnect is single-threaded (a 25 ms QTimer pumps the socket, `__init__.py:76-89`), so **all other requests queue behind an open dialog**. Consequences for the client: give this one call a ~300 s timeout, tell the user to look at Anki, and **pause all polling while it is in flight**.

### 1.4 History — when each behavior appeared [VERIFIED via commit log/diff]

| Date | Commit (FooSoft/anki-connect) | Change |
|---|---|---|
| pre-2021 | — | **No server-side gate at all**: every request executed; only browser CORS (which extensions bypass) restricted callers. Single `webCorsOrigin` config. |
| 2021-05-06 | `9472ac4` "Fix vulnerability (#252)" | Introduced the server-side gate (403 + empty body) **and, in the same commit, the extension blanket-allow** (`chrome-extension://` + `moz-extension://` + `127.0.0.1` when `http://localhost` listed). Consolidated config into `webCorsOriginList`. |
| 2021-05-08 | `9fec86f` "Add requestPermission API method (#255)" | Added `requestPermission` + its gate exemption. Shipped to AnkiWeb together with the above. |
| 2022-01-09 | `7136a15` | Added `safari-web-extension://` to the blanket-allow. |
| 2022-02-19 | `a5aecfc` | Added `Access-Control-Allow-Private-Network: true` preflight support. |
| 2023-06-23 | `423d3e2` | Last change to web.py on the GitHub mirror; **matches the Nov 2025 AnkiWeb build byte-for-byte** in the gate/handshake logic. |

**[VERSION-DEPENDENT]** implications: an extension-context fetch works out of the box against (a) pre-2021 builds (no gate) and (b) post-2021 default-config builds (blanket-allow). The 403 wall exists only for post-2021 builds whose config lost `http://localhost` — and `requestPermission` exists on effectively every build that can 403 (both shipped May 2021), so **the one-click recovery is always available when needed**. A `requestPermission` → `"unsupported action"` reply is theoretically possible only in a ~2-day-old dev build and is handled as OLD_ANKICONNECT for robustness.

**Why it was hard when this extension was first built [INFERRED, with evidence]:** most likely the first fetch attempts ran in the **content script**, whose requests carry the *web page's* origin (`https://…`) — server-gated 403 *and* browser-CORS-blocked, the worst of both. Evidence: content.js:90 defines an `_anki/` media URL with a comment at content.js:176-180 explaining it was abandoned *because CORS blocks it*, and this machine's AnkiConnect config contains manually added entries (`http://127.0.0.1` and `chrome-extension://jocnphadhgfeehnadjdgggdilhbcmfhe` — the latter recomputed and confirmed to be this repo's unpacked ID) that are redundant under the blanket-allow: classic fossils of debugging an origin problem. The architecture has since moved all AnkiConnect traffic to the worker/extension pages, which is correct — **keep it that way; never fetch AnkiConnect from content.js.**

### 1.5 The rest of the API surface that onboarding relies on [VERIFIED]

- **Server lifetime:** the HTTP server starts at add-on import (`__init__.py:2195`) — i.e. the moment Anki launches, **before any profile is opened**. `version` and `requestPermission` work at the profile picker; collection actions fail with error `"collection is not available"` (**lowercase** — `__init__.py:165`) until a profile loads.
- **apiKey:** checked *before* dispatch for every action except `requestPermission` (`__init__.py:112-116`). Wrong/missing key → HTTP 200, `{"result": null, "error": "valid api key must be provided"}`. The key travels as a **top-level `key` field** of the request body. Default `apiKey: null` (no key needed).
- **Unknown action** → HTTP 200, `{"result": null, "error": "unsupported action"}`.
- **Envelope rule:** the server defaults the request's `version` field to 4, and `version ≤ 4` replies are **bare results without the `{result, error}` envelope** (web.py:282-286). **Always send `version: 6`** (the codebase already does).
- **Defaults** (`util.py:69-81`): `webBindAddress "127.0.0.1"` (env-overridable via `ANKICONNECT_BIND_ADDRESS`), `webBindPort 8765`, `webCorsOriginList ["http://localhost"]`, `apiKey null`.
- **Config edits apply per-request without restarting Anki** — `getConfig` re-reads `meta.json` from disk on every call (aqt/addons.py:338-342; also proven by `requestPermission` grants taking effect immediately). **Exception: `webBindPort`/`webBindAddress` — the socket binds once at Anki startup, so port changes DO require an Anki restart.**
- **Port conflict:** if the port is taken at Anki startup, AnkiConnect shows a critical dialog in Anki ("Failed to listen on port…", `__init__.py:84-89`) and simply never listens — the extension then sees connection-refused, or a *foreign* service if something else answers.
- **Platform notes [VERSION-DEPENDENT, from README, not re-tested]:** Windows can show a firewall prompt for Anki's local HTTP server on first run; old macOS "App Nap" could suspend a backgrounded Anki (README suggests disabling; likely moot on current Anki but keep as a troubleshooting footnote); "Anki must be kept running in the background" is the universal requirement.
- **Chrome side [VERIFIED via Chrome docs]:** extension SW/pages with host permissions bypass CORS ("A script executing in an extension service worker or foreground tab can talk to remote servers outside of its origin, as long as the extension requests host permissions"); content scripts do **not** ("Cross-origin requests are always treated as such in content scripts, even if the extension has host permissions"). Private Network Access is a non-issue for extension-initiated requests, and AnkiConnect answers the PNA preflight anyway.
- **Extension ID stability [VERIFIED]:** an unpacked extension's ID is derived from its directory path (sha256 → hex → mapped a-p; recomputation for this repo's path reproduces `jocnphadhgfeehnadjdgggdilhbcmfhe` exactly) — it changes if the folder moves. A Chrome Web Store ID is fixed forever. Under the blanket-allow, ID changes are harmless; explicit allow-list entries just go stale (cosmetic).

---

## 2. Recommended onboarding flow

One new extension page, `setup.html`, acting as both first-run wizard and always-available diagnostics ("connection doctor"). Opened automatically once on `onInstalled` with `reason === 'install'` (unpacked reloads fire `'update'`, verified from Chrome docs — no dev spam), and reachable forever from the popup footer, Help tab, and Settings. Opening with hash `#diagnose` skips the welcome screen.

It is a single page whose `<section>`s are toggled by the diagnosed state. On "waiting" states it re-probes every 2 s and **advances automatically** the moment the state changes — the user should never have to click "retry" for the happy path (pattern: this beats Yomitan's manual-refresh settings page, and the auto-advance is the payoff of having a reliable probe).

Screens, in the order a worst-case new user meets them. Copy is final — use verbatim (interpolations in `{braces}`):

**S1 · `welcome`** (fresh install only)
> **Welcome to AnkiConnect All-in-One**
> Review and create Anki cards without leaving your browser. Setup takes about two minutes.
> [Get started]

**S2 · `checking`** (transient)
> **Looking for Anki…**
> Checking `http://127.0.0.1:{port}`

**S3 · `unreachable`** — state UNREACHABLE (Anki closed, or AnkiConnect missing: indistinguishable from outside [VERIFIED — both are connection-refused]; the checklist covers both, and the live loop resolves the ambiguity the moment they finish)
> **Let's connect to Anki**
> 1. **Install Anki** — the free desktop app — if you haven't yet. → [apps.ankiweb.net](https://apps.ankiweb.net/)
> 2. **Install the AnkiConnect add-on.** In Anki: **Tools → Add-ons → Get Add-ons…**, paste this code, then restart Anki:
>    `2055492159` [Copy]
> 3. **Keep Anki running** in the background.
>
> ⟳ Waiting for Anki — this page checks every 2 seconds and will continue automatically.
>
> <details>Advanced: Anki uses a different port? [port field]</details>

**S4 · `timeout`** — state TIMEOUT
> **Anki isn't answering**
> Anki seems to be running but didn't respond. Bring the Anki window to the front — a dialog (permission request, sync prompt, database check) may be blocking it.
> ⟳ Still checking every 2 seconds…

**S5 · `origin-blocked`** — state ORIGIN_BLOCKED (403; old add-on config or edited `webCorsOriginList`)
> **One click to connect**
> Your AnkiConnect needs permission for this extension.
> [Request access]
>
> *(after click, sub-state `waiting-for-dialog`:)*
> Now switch to the **Anki window** — a dialog is asking whether to allow this extension. Click **Yes**.
> ⟳ Waiting for your answer in Anki… [cancel]
>
> <details>Advanced: do it manually instead — In Anki: **Tools → Add-ons → AnkiConnect → Config**. Make sure `"webCorsOriginList"` contains both lines, then click OK:
> ```json
> "webCorsOriginList": [
>     "http://localhost",
>     "chrome-extension://{chrome.runtime.id}"
> ]
> ```
> Keeping `"http://localhost"` in the list matters — recent AnkiConnect versions allow browser extensions automatically because of it. Updating the add-on (Tools → Add-ons → Check for Updates) also fixes this.</details>

**S6 · `permission-denied`** — state PERMISSION_DENIED; two variants on `detail.instant`:
- instant (reply < 1 s ⇒ `ignoreOriginList` [VERIFIED mechanism; the 1 s threshold is a heuristic — an instant denial cannot have involved a human]):
> **Anki is set to ignore this extension**
> At some point "Ignore further requests" was ticked in Anki's permission dialog, so Anki now declines silently. To undo it: in Anki open **Tools → Add-ons → AnkiConnect → Config**, delete the line containing `chrome-extension://{id}` from `"ignoreOriginList"`, and click OK. Then try again.
> [Try again]
- slow (a human clicked No — not persisted, retryable):
> **Access was declined**
> Someone clicked **No** in Anki's dialog. No problem — ask again and choose **Yes** this time.
> [Request access again]

**S7 · `apikey`** — state APIKEY_REQUIRED
> **Enter your AnkiConnect API key**
> This AnkiConnect installation requires a key (its config sets `"apiKey"`). Paste the same value here.
> [password-style input] [Save and test]
> *(on wrong key:)* That key didn't work — it must exactly match the `"apiKey"` value in AnkiConnect's config.

**S8 · `profile`** — state PROFILE_NOT_OPEN
> **Almost there — open your Anki profile**
> Anki is running but no collection is loaded. Switch to Anki and choose your profile (or close whatever dialog is holding it up).
> ⟳ This page will continue automatically.

**S9 · `foreign`** — state FOREIGN_SERVICE
> **Something else is using Anki's port**
> Port {port} answered, but it isn't AnkiConnect. Another program is probably using it. Quit that program — or change AnkiConnect's port (Anki: **Tools → Add-ons → AnkiConnect → Config → `"webBindPort"`**, then **restart Anki**) and enter the same port below.
> [port field, visible by default on this screen]

**S10 · `old-version`** — state OLD_ANKICONNECT
> **Update the AnkiConnect add-on**
> Your AnkiConnect is too old for one-click setup. In Anki: **Tools → Add-ons → select AnkiConnect → Check for Updates**, then restart Anki.
> ⟳ Checking every 2 seconds…

**S11 · `done`** — state CONNECTED
> **✓ Connected to Anki**
> AnkiConnect v{n} is responding on port {port}.
> Default deck for review sessions: [deck dropdown ← `deckNames`, preselect stored `selectedDeck`]
> Tip: pin the extension — click the puzzle icon in Chrome's toolbar, then the pin next to *AnkiConnect All-in-One*.
> [Finish] *(sets `setupCompletedAt`, closes the tab)*

Flow notes:
- First-run with Anki already working: S1 → S2 → S11 in ~1 second. One friendly page, zero steps.
- The 2 s probe loop runs only on S2/S3/S4/S8/S9/S10, is **suspended while a `requestPermission` call is in flight** (§1.3), and stops on S11.
- Styling: copy the `:root` design-token block from popup.html into an inline `<style>`; single column, max-width ~560 px, system font. No imagery.

---

## 3. Connection-detection algorithm

### 3.1 Probes and classification (normative pseudocode)

Every signal below is from §1 and is [VERIFIED] against the installed build unless noted.

```
diagnose():                                # shared; in-flight-deduped
  # ---- PROBE 1: transport + gate + key ----
  r ← POST {action:'version', version:6 (+key if stored)}   timeout 2500 ms
  on TypeError('Failed to fetch')          → UNREACHABLE     # refused: Anki closed OR AnkiConnect missing
  on AbortError                            → TIMEOUT         # listener exists but silent: pending dialog
                                                             # queues everything (§1.3), sync, DB check
  if r.status == 403                       → ORIGIN_BLOCKED  # empty body — do NOT r.json() before this check
  if r.status != 200 or body not JSON
     or body lacks 'error' key             → FOREIGN_SERVICE # some other program answered on the port
  if body.error == 'valid api key must be provided'
                                           → APIKEY_REQUIRED # checked pre-dispatch ⇒ hits probe 1 first
  if body.error != null                    → FOREIGN_SERVICE # version cannot legitimately error otherwise
  v ← body.result
  if v < 6                                 → OLD_ANKICONNECT(v)   # ancient; still try probe 2

  # ---- PROBE 2: collection availability ----
  r ← POST {action:'deckNames', version:6 (+key)}            timeout 5000 ms
  on transport failure                     → reclassify per probe-1 rules
  if body.error matches /collection is not available/i
                                           → PROFILE_NOT_OPEN     # server is up pre-profile (§1.5)
  if body.error != null                    → FOREIGN_SERVICE      # defensive; deckNames predates API v6
  if body.result is Array                  → CONNECTED {version: v}

requestAccess():                           # ONLY from an explicit user click, never from any loop
  t0 ← now
  r ← POST {action:'requestPermission', version:6}           timeout 300000 ms
  # exempt from origin gate AND apiKey (§1.3); server injects origin/allowed
  on AbortError                            → TIMEOUT          # dialog probably still open in Anki
  on 'unsupported action' api error        → OLD_ANKICONNECT
  p ← r.result
  requireKey ← p.requireApikey ?? p.requireApiKey             # both spellings (§1.3 ⚠️)
  if p.permission == 'granted' and requireKey  → APIKEY_REQUIRED
  if p.permission == 'granted'                 → re-run diagnose()   # grant already persisted server-side
  if p.permission == 'denied' and now−t0 <  1s → PERMISSION_DENIED {instant:true}    # ignoreOriginList
  if p.permission == 'denied'                  → PERMISSION_DENIED {instant:false}   # human clicked No
```

### 3.2 The three policies

1. **`requestPermission` trigger policy.** Never call it from health checks, timers, popup-open, or the worker: when the origin is *not* allowed it pops a modal dialog inside Anki (§1.3) — a spontaneous dialog with no visible cause is the worst UX this extension could ship. It is fired exclusively by the two explicit buttons (wizard S5/S6-slow). It *is* idempotent and dialog-free when already allowed, but there is still no reason to call it routinely.
2. **Timeout policy.** `version` probe 2500 ms; `deckNames` probe 5000 ms; ordinary actions 60 000 ms (today they have *no* timeout — an infinite hang — so 60 s is a strict improvement that still tolerates `sync`/`addNotes` media uploads); `requestPermission` 300 000 ms (a human has to walk to the Anki window and click).
3. **Cadence per surface.** *Wizard:* 2 s loop on waiting screens only, suspended during `requestPermission`, stopped on `done`. *Popup:* paint instantly from the `ankiState` storage cache, then exactly one fresh `diagnose()` per popup opening; manual re-check via the footer/Help buttons. *Worker:* **no new polling** — the wrappers passively update `ankiState` on every real success/failure (the existing ~1/min session traffic keeps it fresh); MV3 SW sleep is therefore irrelevant, since every surface can probe from its own context.

---

## 4. File-by-file build plan

### 4.1 NEW `anki-client.js` — the single shared transport

Loaded first in every JS context. Reference implementation (complete — adjust style, keep semantics):

```js
// anki-client.js — shared AnkiConnect transport + diagnostics.
// SW: importScripts('anki-client.js');  pages: <script src="anki-client.js">.
(() => {
  const DEFAULT_PORT = 8765;
  const States = Object.freeze({
    CONNECTED: 'CONNECTED', PROFILE_NOT_OPEN: 'PROFILE_NOT_OPEN',
    ORIGIN_BLOCKED: 'ORIGIN_BLOCKED', APIKEY_REQUIRED: 'APIKEY_REQUIRED',
    PERMISSION_DENIED: 'PERMISSION_DENIED', FOREIGN_SERVICE: 'FOREIGN_SERVICE',
    OLD_ANKICONNECT: 'OLD_ANKICONNECT', TIMEOUT: 'TIMEOUT', UNREACHABLE: 'UNREACHABLE',
  });

  class AnkiClientError extends Error {
    constructor(kind, message, extra = {}) {           // kind: 'unreachable' | 'timeout' |
      super(message);                                   // 'origin-blocked' | 'foreign' | 'api-error'
      this.name = 'AnkiClientError';
      this.kind = kind;
      Object.assign(this, extra);
    }
  }

  async function getConfig() {
    const { ankiConnectPort, ankiApiKey } =
      await chrome.storage.local.get(['ankiConnectPort', 'ankiApiKey']);
    const port = (Number.isInteger(ankiConnectPort) && ankiConnectPort > 0 && ankiConnectPort <= 65535)
      ? ankiConnectPort : DEFAULT_PORT;
    return { url: `http://127.0.0.1:${port}`, port,
             key: (typeof ankiApiKey === 'string' && ankiApiKey) ? ankiApiKey : null };
  }

  async function rawRequest(bodyObj, timeoutMs) {
    const { url, key } = await getConfig();
    if (key !== null) bodyObj.key = key;               // top-level field (§1.5)
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    let response;
    try {
      response = await fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bodyObj), signal: ctl.signal,
      });
    } catch (e) {
      if (e.name === 'AbortError')
        throw new AnkiClientError('timeout', `AnkiConnect did not answer within ${timeoutMs} ms`);
      throw new AnkiClientError('unreachable', 'Could not reach AnkiConnect');
    } finally { clearTimeout(timer); }

    if (response.status === 403)                        // empty body — check BEFORE .json() (§1.2)
      throw new AnkiClientError('origin-blocked', 'AnkiConnect refused this origin (HTTP 403)');
    let json;
    try { json = await response.json(); }
    catch { throw new AnkiClientError('foreign', `Non-JSON response (HTTP ${response.status})`); }
    if (response.status !== 200 || typeof json !== 'object' || json === null || !('error' in json))
      throw new AnkiClientError('foreign', `Unexpected response shape (HTTP ${response.status})`);
    if (json.error) throw new AnkiClientError('api-error', json.error, { apiError: json.error });
    return json.result;
  }

  function invoke(action, params = {}, { timeoutMs = 60000 } = {}) {
    return rawRequest({ action, version: 6, params }, timeoutMs);
  }

  function classify(e) {                                // AnkiClientError → state (probe-1 rules)
    switch (e.kind) {
      case 'unreachable':    return States.UNREACHABLE;
      case 'timeout':        return States.TIMEOUT;
      case 'origin-blocked': return States.ORIGIN_BLOCKED;
      case 'foreign':        return States.FOREIGN_SERVICE;
      case 'api-error':
        if (e.apiError === 'valid api key must be provided') return States.APIKEY_REQUIRED;
        return null;                                    // action-level error: not a connection problem
      default:               return States.UNREACHABLE;
    }
  }

  let inflight = null;
  async function diagnose({ persist = true } = {}) {
    if (inflight) return inflight;
    inflight = (async () => {
      let out;
      try {
        const v = await invoke('version', {}, { timeoutMs: 2500 });
        const old = (typeof v === 'number' && v < 6);
        try {
          const decks = await invoke('deckNames', {}, { timeoutMs: 5000 });
          out = Array.isArray(decks)
            ? { state: old ? States.OLD_ANKICONNECT : States.CONNECTED, ankiConnectVersion: v }
            : { state: States.FOREIGN_SERVICE };
        } catch (e2) {
          if (e2.kind === 'api-error' && /collection is not available/i.test(e2.apiError))
            out = { state: States.PROFILE_NOT_OPEN, ankiConnectVersion: v };
          else out = { state: classify(e2) ?? States.FOREIGN_SERVICE, ankiConnectVersion: v };
        }
      } catch (e1) {
        out = { state: classify(e1) ?? States.FOREIGN_SERVICE };
      }
      out.checkedAt = Date.now();
      if (persist) {
        const { ankiState } = await chrome.storage.local.get('ankiState');
        if (!ankiState || ankiState.state !== out.state) await chrome.storage.local.set({ ankiState: out });
      }
      return out;
    })().finally(() => { inflight = null; });
    return inflight;
  }

  async function requestPermission({ timeoutMs = 300000 } = {}) {  // user-gesture only (§3.2)
    const t0 = Date.now();
    const r = await rawRequest({ action: 'requestPermission', version: 6 }, timeoutMs);
    const requireApiKey = !!(r && (r.requireApikey ?? r.requireApiKey));   // both spellings (§1.3)
    return { permission: r && r.permission, requireApiKey,
             version: r && r.version, elapsedMs: Date.now() - t0 };
  }

  // Passive cache maintenance for the worker's real traffic (§3.2 cadence).
  async function noteResult(ok, error) {
    const next = ok ? { state: States.CONNECTED }
                    : (() => { const s = error && classify(error); return s ? { state: s } : null; })();
    if (!next) return;                                   // action-level errors don't change connectivity
    next.checkedAt = Date.now();
    const { ankiState } = await chrome.storage.local.get('ankiState');
    if (!ankiState || ankiState.state !== next.state) await chrome.storage.local.set({ ankiState: next });
  }

  globalThis.AnkiClient = { States, AnkiClientError, invoke, diagnose, requestPermission, noteResult, getConfig };
})();
```

New storage keys (4): `ankiConnectPort` (int; absent ⇒ 8765) · `ankiApiKey` (string; absent ⇒ no `key` sent) · `ankiState` (`{state, ankiConnectVersion?, checkedAt}`) · `setupCompletedAt` (ms timestamp = first-run-done flag).

### 4.2 NEW `setup.html` + `setup.js`

- `setup.html`: `<style>` with popup.html's `:root` tokens; eleven `<section data-screen="…" hidden>` blocks with the §2 copy; loads `<script src="anki-client.js"></script><script src="setup.js"></script>`.
- `setup.js` skeleton:

```js
const POLLING_SCREENS = new Set(['checking','unreachable','timeout','profile','foreign','old-version']);
let pollTimer = null, requesting = false;

function show(screen, detail = {}) { /* toggle [data-screen] sections, interpolate {port},{id},{n} */ }

function screenFor(s) {
  return ({ UNREACHABLE:'unreachable', TIMEOUT:'timeout', ORIGIN_BLOCKED:'origin-blocked',
            APIKEY_REQUIRED:'apikey', PERMISSION_DENIED:'permission-denied',
            FOREIGN_SERVICE:'foreign', OLD_ANKICONNECT:'old-version',
            PROFILE_NOT_OPEN:'profile', CONNECTED:'done' })[s.state];
}

async function tick() {
  if (requesting) return;                       // §3.2: never poll behind an open Anki dialog
  const s = await AnkiClient.diagnose();
  const scr = screenFor(s);
  show(scr, s);
  if (scr === 'done') { stopPolling(); await populateDeckPicker(); }
  else if (POLLING_SCREENS.has(scr)) startPolling();
  else stopPolling();                           // origin-blocked / apikey / denied wait for the user
}
function startPolling() { if (!pollTimer) pollTimer = setInterval(tick, 2000); }
function stopPolling()  { clearInterval(pollTimer); pollTimer = null; }

document.querySelector('#request-access').addEventListener('click', async () => {
  requesting = true; show('origin-blocked', { waiting: true }); stopPolling();
  try {
    const p = await AnkiClient.requestPermission();
    if (p.permission === 'granted' && p.requireApiKey) show('apikey');
    else if (p.permission === 'granted') await tick();
    else show('permission-denied', { instant: p.elapsedMs < 1000 });
  } catch (e) {
    if (e.kind === 'api-error' && e.apiError === 'unsupported action') show('old-version');
    else show('timeout');                       // AbortError: dialog likely still open in Anki
  } finally { requesting = false; }
});

// entry: location.hash === '#diagnose' ? tick() : show('welcome');
// welcome [Get started] → tick(). Finish → storage.set({setupCompletedAt: Date.now()}) then
// chrome.tabs.getCurrent(t => t && chrome.tabs.remove(t.id)).
// Advanced port/key inputs write ankiConnectPort/ankiApiKey then tick().
// Deck picker: AnkiClient.invoke('deckNames') → <select>, persist to existing 'selectedDeck' key.
// Manual-config block interpolates chrome.runtime.id.
```

### 4.3 NEW `icons/icon16.png … icon128.png`

The manifest currently declares **no icons at all** — a Chrome Web Store listing blocker. Generate a simple flat glyph at 16/32/48/128.

### 4.4 `manifest.json`

```diff
   "host_permissions": [
-    "http://127.0.0.1:8765/",
+    "http://127.0.0.1/*",
     "<all_urls>"
   ],
+  "icons": { "16": "icons/icon16.png", "32": "icons/icon32.png",
+             "48": "icons/icon48.png", "128": "icons/icon128.png" },
   "action": {
+    "default_icon": { "16": "icons/icon16.png", "32": "icons/icon32.png" },
     "default_popup": "popup.html"
   },
-  "version": "2.2",
+  "version": "2.3",
```

Rationale: `http://127.0.0.1/*` matches **any port** on that host (Chrome match-patterns doc, "For IP addresses, specify the address plus a wildcard in the path, as in `http://127.0.0.1/*`") — this is what makes the custom-port setting work with no optional-permission dance. It is technically redundant next to `<all_urls>`, but keep it: it documents intent for reviewers and keeps the core connection alive if `<all_urls>` is ever narrowed. No new API permissions are needed (`tabs.create` from the worker/popup needs none; `storage` already granted).

### 4.5 `background.js`

1. Line 1: `importScripts('anki-client.js');`
2. Rewrap `invokeAnkiConnect` (:22-43) preserving its result-or-`null` contract (19 call sites stay untouched), **fixing the dead check at :33** (server string is lowercase, §1.5):
```js
async function invokeAnkiConnect(action, params = {}) {
    try {
        const result = await AnkiClient.invoke(action, params);
        AnkiClient.noteResult(true);
        return result;
    } catch (error) {
        AnkiClient.noteResult(false, error);
        if (!(error.kind === 'api-error' && /collection is not available/i.test(error.apiError))) {
            console.warn(`AnkiConnect '${action}' failed:`, error.message);
        }
        return null;
    }
}
```
3. Rewrap `invokeAnkiConnectOk` (:48-65) identically but return `true`/`false`.
4. Add a **third** `onInstalled` listener near :1155 (leave the existing two at :1003-1004 and :1155 alone):
```js
chrome.runtime.onInstalled.addListener(async (details) => {
    if (details.reason !== 'install') return;          // unpacked reloads fire 'update' (verified)
    const { setupCompletedAt } = await chrome.storage.local.get('setupCompletedAt');
    if (!setupCompletedAt) chrome.tabs.create({ url: chrome.runtime.getURL('setup.html') });
});
```

### 4.6 `popup.html` + `popup.js`

- popup.html: `<script src="anki-client.js"></script>` before the popup.js tag at :601.
- popup.js — replace the closure invoker (:116-132). **This kills the conflation bug**: today an `addNote` duplicate error paints "Error: Is Anki Open?"; after this, only transport-kind failures touch the footer:
```js
async function invokeAnkiConnect(action, params = {}) {
    try {
        const r = await AnkiClient.invoke(action, params);
        connectionIssue = null;
        return r;
    } catch (error) {
        if (error.kind !== 'api-error') {               // transport problem → footer + storage cache
            AnkiClient.noteResult(false, error);
            renderConnectionState((await chrome.storage.local.get('ankiState')).ankiState);
        }
        console.error('AnkiConnect Error:', error);
        return null;
    }
}
```
- Add module-scoped `let connectionIssue = null;` and `renderConnectionState(state)`: maps state → short footer strings —
  UNREACHABLE `"Anki isn't running · Fix ›"` · TIMEOUT `"Anki is busy · Help ›"` · ORIGIN_BLOCKED `"Connect to Anki ›"` · PERMISSION_DENIED `"Access declined · Fix ›"` · APIKEY_REQUIRED `"API key needed ›"` · PROFILE_NOT_OPEN `"Open a profile in Anki"` · FOREIGN_SERVICE `"Port conflict · Fix ›"` · OLD_ANKICONNECT `"Update AnkiConnect ›"` — sets the dot red (keep the existing inline-style mechanism), sets `connectionIssue = state.state`, and makes `#status-dot` + `#status-text` (popup.html:585-586) clickable (`cursor:pointer`, `title="Fix connection…"`, click → `chrome.tabs.create({url: chrome.runtime.getURL('setup.html#diagnose')})`).
- **Footer ownership rule:** the 1 s `updateStatusTick` (popup.js:412-418, storage-only — leave it so) keeps overwriting the footer during active sessions; that is correct (session state outranks a stale connection note). Integrate at the Idle branch (:518-519): `if (connectionIssue) { /* leave connection paint */ } else { …existing Idle paint… }`.
- On DOMContentLoaded: paint from the `ankiState` cache immediately, then `AnkiClient.diagnose().then(renderConnectionState)` — exactly one fresh probe per open (§3.2).
- **Settings tab** — insert a "Connection" section after popup.html:495 (before the Whitelist `<h2>` at :497): number input "AnkiConnect port" (placeholder 8765 → `ankiConnectPort`; empty ⇒ remove key), password input "API key (only if AnkiConnect's config sets one)" (→ `ankiApiKey`), and a link-button "Open connection setup…" → `setup.html#diagnose`. Persistence: copy the existing checkbox save pattern; on change run one `diagnose()` so the footer updates live.
- **Help tab** (popup.html:514-553): prepend to *Troubleshooting* a live row — colored dot + state text + "checked {n}s ago" (from `ankiState`) + [Re-check] + [Open connection setup]; replace the static `"Error: Is Anki Open?"` bullet (:549) with one line: *"Connection problems — click the status line below, or open the connection setup for step-by-step fixes."* Keep the other bullets.

### 4.7 `io-editor.html` + `io-editor.js`

- io-editor.html: add the `anki-client.js` script tag before :230.
- io-editor.js: `invoke` (:33-42) becomes `const invoke = (action, params = {}) => AnkiClient.invoke(action, params);` (throw-through contract preserved). Optional polish: in the catch at :475, branch on `e.kind` to show the matching short remedy instead of the generic `'Is Anki open? '`.

### 4.8 Untouched

`content.js` (must **never** fetch AnkiConnect directly — §1.4), `offscreen.js`/`offscreen.html`, `content.css`, `vendor/`.

---

## 5. Edge cases & recovery

1. **Anki restarted mid-session** — worker traffic flips `ankiState` → UNREACHABLE; popup shows the clickable red footer. Grants persist across restarts (config on disk, §1.3), so recovery is automatic when Anki returns; existing null-tolerant worker code degrades safely meanwhile.
2. **Extension ID changes** (unpacked folder moved; or migration to a store install) — harmless on post-2021 default configs (blanket-allow); on gated configs the new ID 403s → wizard S5 re-grants in one click. Stale `webCorsOriginList` entries are inert.
3. **`ignoreOriginList` poison** — instant `denied` (§1.3) → S6-instant shows the exact config line to delete. Config edits apply immediately, no Anki restart (§1.5).
4. **Profile picker open / DB busy** — PROFILE_NOT_OPEN with auto-advance. Optional future assist: `getProfiles`/`loadProfile` exist in this build [VERIFIED present; pre-profile behavior untested — [INFERRED] they work there]. Deliberately out of MVP (surprising side effects).
5. **Old AnkiConnect** — pre-2021 builds have no gate, so they mostly *work*; OLD_ANKICONNECT surfaces via `version < 6` or `requestPermission → "unsupported action"` → S10 (update instructions). [VERSION-DEPENDENT]
6. **apiKey lifecycle** — set later by the user → next action fails with the exact key error → APIKEY_REQUIRED everywhere; wrong key re-enters the same state; clearing the Settings field removes the stored key.
7. **Dialog-pending limbo** — user clicks [Request access], ignores Anki, closes the wizard: every probe now TIMEOUTs until the dialog is dismissed (single-threaded server, §1.3). The TIMEOUT copy names this exact cause. The client-side cancel only aborts the fetch; the guide's copy never promises the Anki dialog closes.
8. **Port conflict / custom port** — S9. Changing `webBindPort` requires an **Anki restart** (socket binds once, §1.5) — the copy says so; the extension-side `ankiConnectPort` applies instantly (read per request).
9. **Multiple Anki profiles** — grants and config are **global per Anki install** (add-on config, not per-profile) [VERIFIED: config lives in the add-on's meta.json]; switching profiles only transits PROFILE_NOT_OPEN briefly.
10. **Concurrent probes** — `diagnose()` deduplicates in-flight calls; the wizard suspends polling during `requestPermission` (§3.2) so queued probes can't stampede the single-threaded server on dialog release.
11. **SW asleep when popup opens** — irrelevant by design: the popup probes from its own context; the worker only contributes passive cache updates.
12. **Firewall/AV** [VERSION-DEPENDENT, README-sourced, not reproduced] — typically manifests as UNREACHABLE (blocked listen → refused) or TIMEOUT (filtered); S3/S4 remedies cover it; add one Help-tab footnote: "Security software can block Anki's local server (port 8765) — allow Anki if prompted."

---

## 6. QA checklist & compliance checklist

### 6.1 QA — forcing every state on one dev machine

Restore AnkiConnect's config (Tools → Add-ons → AnkiConnect → Config) after the gated tests. Verify each state on all three surfaces (wizard screen, popup footer string + clickability, Help live row):

| # | Force it | Expect |
|---|---|---|
| 1 | Quit Anki | UNREACHABLE → S3; reopen Anki → auto-advance to S11 within 2 s |
| 2 | Anki open, File → Switch Profile, stay at picker | PROFILE_NOT_OPEN → S8; open profile → auto-advance |
| 3 | Config: `"webCorsOriginList": ["http://example.com"]` (remove `http://localhost`) | ORIGIN_BLOCKED → S5 (403 path on a current build) |
| 4 | From #3, click [Request access] → click **Yes** in Anki | granted; origin appended to config; auto-recovers to S11; entry visible in config |
| 5 | From #3, [Request access] → **No** (checkbox off) | PERMISSION_DENIED slow-variant; [Request access again] works |
| 6 | Config: add your `chrome-extension://<id>` to `"ignoreOriginList"` | PERMISSION_DENIED instant-variant with the manual fix copy |
| 7 | From #3, [Request access], leave the dialog unanswered; open the popup | popup TIMEOUT state; dismiss dialog → recovery; no probe storm afterwards |
| 8 | Config: `"apiKey": "test123"` | APIKEY_REQUIRED → S7; wrong key → inline error; correct key → S11; all features work with `key` attached |
| 9 | Quit Anki; `python3 -m http.server 8765` | FOREIGN_SERVICE → S9 |
| 10 | Config: `"webBindPort": 8777` + restart Anki; set port 8777 in wizard Advanced | connects on 8777; popup/Settings port field round-trips |
| 11 | Reload the unpacked extension (⟳) | **no** wizard tab (reason `'update'`); remove + re-add the extension → wizard opens once |
| 12 | Fresh profile walkthrough: new Chrome profile → load extension → S1 → install AnkiConnect per S3 → S11 → Finish → create + review a card | end-to-end pass |
| 13 | OLD_ANKICONNECT | no old build available — verify by code review / temporary stub of the version result [NOT RUNTIME-TESTABLE here] |
| 14 | Regression: duplicate-note `addNote` error | footer does **not** go red (conflation bug fixed); Create tab shows its own error |

### 6.2 Compliance — Chrome Web Store readiness

- [ ] **Icons** 16/32/48/128 in manifest (§4.3-4.4) + 128 px store icon, ≥1 screenshot (1280×800), listing description.
- [ ] **Single-purpose statement** (privacy tab): *"Review and create Anki flashcards from the browser by connecting to the user's own local Anki app through the AnkiConnect add-on."*
- [ ] **Permission justifications** (one per declared permission — required by the CWS privacy tab; "Requesting broader permissions than necessary may cause your extension to be rejected"):
  - `http://127.0.0.1/*` — *"All flashcard data is exchanged exclusively with the AnkiConnect add-on running inside the user's own Anki app on their machine (127.0.0.1). Nothing is sent to any remote server."*
  - `<all_urls>` — *"Used only to fetch the full-resolution image the user explicitly right-clicks (\"Image Occlusion from this image\") so it can be masked and saved into their local Anki collection. Images can be hosted on any website, which requires broad host access; each fetch is user-initiated, happens once, and the data goes only to the user's local Anki (127.0.0.1). No browsing data is collected or transmitted."* (This is the extension's genuine review-risk hotspot: single-purpose is intact, but expect scrutiny; an `optional_host_permissions` on-demand variant is the fallback if review rejects — more friction, so not the default.)
  - `activeTab`+`scripting` (overlay + screenshot capture on user action) · `tabs` (open setup page, focus review tab) · `storage`/`unlimitedStorage` (settings + cached card media, local only) · `alarms` (review timers) · `offscreen` (audio playback) · `contextMenus` (the two Image-Occlusion menu items).
- [ ] **Data-usage disclosures**: collects nothing off-device; no analytics; no remote code (KaTeX is bundled). Certify the disclosure checkboxes.
- [ ] **Listing copy** states the local-only model up front: *"Your cards never leave your computer — the extension talks only to Anki running on your machine."*
- [ ] Content script runs on all http/https pages (overlay): mention it in the description so reviewers aren't surprised.

---

## 7. Sources & verification log

**Local primary sources (highest confidence — [VERIFIED]):**
- Installed AnkiConnect `2055492159` (`~/Library/Application Support/Anki2/addons21/2055492159/`, `meta.json mod: 1762717231` ≈ 2025-11-09), under Anki **25.09** (macOS): `web.py` (origin gate :215-245, 403 branch :204-210, requestPermission exemption :194-201, PNA :171-177), `__init__.py` (apiKey gate :112-116, "unsupported action" :138, "collection is not available" :165, `requestPermission` :402-462, server start :2195, port-conflict dialog :76-89), `util.py` DEFAULT_CONFIG :69-81, `config.json`, `meta.json`.
- Live HTTP probes 2026-07-16 (§1.2 transcript; `requestPermission` allowed-path: 48 ms, no dialog).
- Anki 25.09 `aqt/addons.py:338-342` (`addonMeta` re-reads meta.json per call).
- This repo: all file/line anchors, plus the unpacked-ID recomputation (sha256(path)→a-p = `jocnphadhgfeehnadjdgggdilhbcmfhe`, matches the machine's allow-list entry).

**Web sources:**
- AnkiConnect mirror & history: <https://github.com/FooSoft/anki-connect> — commits `9472ac4` (2021-05-06), `9fec86f` (2021-05-08), `7136a15` (2022-01-09), `a5aecfc` (2022-02-19), `423d3e2` (2023-06-23); master `plugin/web.py` compared verbatim to the installed build. Canonical repo per the mirror's README: <https://git.sr.ht/~foosoft/anki-connect> (returned 502 during research — mirror used instead; **[VERSION-DEPENDENT]** the sourcehut repo may hold newer commits, but the installed AnkiWeb build matches the mirror).
- AnkiConnect README (full, pinned pre-move): <https://raw.githubusercontent.com/FooSoft/anki-connect/423d3e2/README.md> — `requestPermission` docs (note `requireApiKey` casing vs source `requireApikey`), top-level `key` field, "Anki must be kept running", Windows-firewall + macOS App Nap notes, "compatible with the latest stable (2.1.x) releases" (statement predates Anki's 23.x+ versioning — treat as historical).
- Add-on code `2055492159`: confirmed by the local install folder + <https://ankiweb.net/shared/info/2055492159> (page is JS-rendered; not machine-fetchable during research — code verified locally).
- Yomitan: <https://github.com/yomidevs/yomitan> — `ext/js/comm/anki-connect.js` (**does not use `requestPermission`**; errors: `'Anki connection failure'` / `` `Anki connection error: ${response.status}` `` / `'Invalid Anki response'`; conditional `body.key`; version-compat check; **no timeout**), `anki-controller.js` ("Connected"/"Not enabled", raw `error.message` display, **no polling**). <https://yomitan.wiki/anki/> defers install details to AnkiConnect's page. → This guide's flow (targeted states, auto-advancing wizard, one-click permission) deliberately exceeds Yomitan's pattern; its 403-as-distinct-signal idea is retained.
- asbplayer: <https://github.com/killergerbah/asbplayer> README (install Anki → install AnkiConnect → configure; its *web app* origin `https://app.asbplayer.dev` needs manual `webCorsOriginList` entry — the copy-paste pattern our S5 Advanced block mirrors). Migaku / Language Reactor: closed-source, not meaningfully researchable — **[NOT COVERED]**.
- Chrome docs: <https://developer.chrome.com/docs/extensions/reference/api/runtime> (onInstalled reasons; "When an unpacked extension is reloaded… fires with the `'update'` reason"); <https://developer.chrome.com/docs/extensions/develop/concepts/match-patterns> (`http://127.0.0.1/*` + localhost/port special cases); <https://developer.chrome.com/docs/extensions/develop/concepts/network-requests> (host-permission CORS bypass; content-script origin policy); <https://developer.chrome.com/docs/webstore/program-policies/permissions/> ("Request access to the narrowest permissions necessary…"); <https://developer.chrome.com/docs/webstore/cws-dashboard-privacy/> (per-permission justification fields; broad permissions "may cause your extension to be rejected"). The oft-cited "in-depth review for broad host permissions" wording did not appear verbatim in the fetched pages — treat as [INFERRED] industry knowledge; the checklist above satisfies the stricter reading regardless.

**Open items an implementer should re-verify at build time:** current sourcehut HEAD vs the mirror; `importScripts` in this exact Chrome version (documented classic-SW pattern, not exercised in this repo yet); PROFILE-state behavior of `getProfiles` if the optional assist is ever built.
