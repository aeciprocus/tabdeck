# All user-facing text in TabDeck

Every string a user sees, organized by screen, with a `file:line` pointer so
you can jump straight to it in your editor. Internal code comments, console
logs, and dev-only docs are not included; this is only what actually renders
on screen.

**Out of date:** the popup, setup and overlay wording changed on 2026-12-17 and this file has not been regenerated.

Updated 2026-07-27 with your copy pass. The Emergency Unlock confirmation
dialog (§16) is now standardized to the same wording across all three
surfaces (popup, classic overlay, v2 overlay).

## 0. Manifest / Chrome Web Store

`manifest.json`
- Name: `TabDeck`
- Short name: `TabDeck`
- Description: "Review your Anki cards in the tabs where you procrastinate. Requires desktop Anki with the AnkiConnect add-on."
- Keyboard command description: "Show one Anki card on the current page"

## 1. Popup: nav tabs & header (`popup.html`)

- Tab labels (line 418-423): `Passive` · `Focus` · `Schedule` · `Create` · `Settings` · `Help`
- Dark-mode toggle button title (424): "Toggle Dark Mode"

## 2. Popup: Passive tab (427-449)

- "Deck"
- "Interval" / "MINUTES" / "SECONDS"
- Buttons: "Start Session" / "Stop Session" / "Show One Card"

## 3. Popup: Focus tab (451-487)

- "Quota & Timing"
- Help line: "Focus Mode locks your browser until you answer a set number of Anki Cards. Scheduled blocks use their own **Study mode** (Schedule tab)."
- "CARDS TO DO" / "INTERVAL (MIN)" / "INTERVAL (SEC)"
- Buttons: "Start Focus Mode" / "Stop Focus Mode" / "Emergency Unlock"

## 4. Popup: Schedule tab (489-546)

- "Focus Schedule"
- "Paint when Focus mode runs: **filled = study block**, empty = free. Click-drag to paint; click a day or time label to fill a whole column or row."
- "Study Modes"
- "Each mode has a quota + break length. Pick one, then paint the times it should run. Painting a block with its own mode again clears it."
- Buttons: "+ New mode" / "Edit selected"
- Mode editor: placeholder "Mode name"; "CARDS" / "BREAK (MIN)" / "BREAK (SEC)"; buttons "Save" / "Cancel" / "Delete"
- "When it runs"
- Buttons: "Weekdays 9–5" / "Clear"
- Button: "Save Schedule"
- Checkbox: "🔒 Lock schedule: Must follow schedule (cannot change schedule for 3 days)"
- (popup.js dynamic) chip tooltip (1390): `${mode name}: ${cards} cards per session, ${mm}:${ss} break`
- (popup.js dynamic) legend fallback (1405): "painting: -" when nothing selected
- (popup.js dynamic) lock status text (1347-1351):
  - Frozen: `` Locked until ${date}: grid and modes are frozen; you can't edit blocks away, change a mode's quota, or unlock early. ``
  - Locked, editable: "Active. Untick to deactivate or you can edit and save to re-lock for 3 days."
  - Unlocked: "Off: filled blocks still hold Focus (Emergency Unlock to bail). Lock to also freeze the grid for 3 days."
- (popup.js) delete-mode confirm (1469): `Delete the "${name}" mode?` (+ "\n\nThe blocks using it will be cleared from the schedule." if in use)

## 5. Popup: Settings tab (548-629)

- "Card display" / switch label: "Full deck support (beta)"
- (popup.js dynamic) renderer help text (665-668):
  - Off: "Classic display. Deck templates that rely on JavaScript (AnKing one-by-one, Persistence, pixorize buttons) may not run (correctly)."
  - On: "Cards render in an isolated sandbox, so deck JavaScript should work. Switch back and report any time if a card looks wrong."
- "Review"
  - Checkbox: "Auto-play card audio"
  - Checkbox: "Show tags under the card"
- "Focus Mode"
  - Checkbox: "Auto-start with browser"
  - Checkbox: "Auto-resume after a session"
  - "RESUME DELAY (MIN)"
  - Checkbox: "Play a chime when a session completes"
- "Connection"
  - "ANKICONNECT PORT"
  - Placeholder: "API key (only if AnkiConnect's config sets one)"
  - Button: "Open connection setup…"
- "Whitelist (Focus exemptions)" / button "+ current site"
  - Help: "Hosts that bypass Focus lockdown. One per line."
  - Placeholder: "github.com\nstackoverflow.com"
- "Blacklist (Gate behind cards)" / button "+ current site"
  - Help: "Sites you must earn with cards. Format: `hostname quota minutes` per line."
  - Placeholder: "youtube.com 5 30\ntwitter.com 3 15"
- "Maintenance"
  - Button: "Reset extension state…"
  - Help: "Clears a stuck session and removes the overlay everywhere. Settings and skip debt are kept."
  - (Copy diagnostics button removed from here per your request; it now lives only in Help, §6.)

## 6. Popup: Help tab (631-690)

- "Quick Start"
  - "Anki must be running with the **AnkiConnect** add-on installed (default = port 8765)."
  - "1. Pick a deck on the **Passive** or **Focus** tab."
  - "2. Set an interval or quota, then start the session."
  - "3. Cards float over the page until you answer them."
- "Keyboard Shortcuts" table:
  - Space / ↵ → "Show Answer → then Good (3)"
  - 1 2 3 4 → "Again / Hard / Good / Easy"
  - N → "Reveal next cloze"
  - ⇧N → "Reveal next word"
  - , → "Hide / un-hide all clozes"
  - R → "Replay card audio"
  - E → "Edit this card's fields"
  - ⌘/Ctrl Z → "Undo last answer (gives the quota point back)"
- "Modes"
  - "**Passive:** Cards pop up on a timer. Close to dismiss; resume any time."
  - "**Focus:** Fullscreen lockdown until you finish the card quota. One 15-second break per session (⏸ button)."
  - "**Create:** Add a new note (or an Image Occlusion card) without leaving the page."
- "What's Supported"
  - "LaTeX (...), card audio (auto-play + buttons), type-in-the-answer cards with Anki-style diff, image occlusion review (Reveal Answer / Reveal All) and creation (right-click an image), in-session field editing (Edit, bottom-left of the card), and an optional tag strip (see Settings). Decks whose templates run JavaScript need **Card display → Full deck support**."
- "Troubleshooting"
  - Buttons: "Re-check" / "Open connection setup"
  - "**Connection problems:** click the status line at the bottom of this popup, or open the connection setup for step-by-step fixes."
  - "**No cards appear:** press *Show One Card* on Passive, or pick a deck that has dues."
  - "**Equations not rendering:** math is rendered with bundled KaTeX. Reload the extension if you just updated."
  - "**Security software** can block Anki's local server. Allow Anki if your firewall asks."
- "About & bug reports"
  - "Version - · -" (placeholders, filled at runtime)
  - Button: "Report a bug" (opens Google Form, only shown once `Support.BUG_REPORT_URL`/`EMAIL` is set)
  - Button: "Copy diagnostics only"
  - `"Report a bug" copies a technical summary to your clipboard and opens the report form; paste it in. It describes the extension's state (versions, connection, session, recent errors) and contains no card content, deck names, or browsing history. Nothing is sent automatically; you choose what to paste.`
  - Links (only rendered once filled): "Report a bug ›" / "Privacy policy ›"

## 7. Popup: Create tab (692-730)

- "TYPE" / "DECK" selectors
- Toolbar buttons: B / I / U / x² / x₂ / • / ∫x / ✕ (with titles "Superscript" / "Subscript")
- Placeholder: "Select a Note Type" (before a model is chosen)
- Placeholder: "Tags..."
- Button: "Add Card"
- "Image Occlusion"
  - Button: "📷 Occlude a screenshot of this page"
  - Button: "🖼 Open Image Occlusion editor"
  - `Tip: you can also right-click any image on a page → "Anki: Image Occlusion from this image".`
- (popup.js) add-note result messages (1113-1127):
  - Success: `Added to "${deck}" ✓`
  - Duplicate: "Duplicate: an identical note already exists."
  - Cloze error: "This note type is cloze-based, so the first field needs a {{c1::…}} deletion."
  - Empty field: "The first field can't be empty."
  - Connection error: "Connection problem, see the status bar below."

## 8. Popup: status footer (732-751) and connection text (popup.js)

- Default: "Idle"
- Deck count pills tooltip: "New · Learning · Review"
- Footer version button title: "Version: click for bug reporting"
- Sync button title: "Sync Anki"
- Daily stats tooltip: "Cards finished today (resets 4AM)"
- (popup.js) connection/status states you'll see in the status line and Help tab (lines 146-155, 190-192, 414, 530-604):
  - "Not checked yet"
  - `Connected: AnkiConnect v${version}`
  - "Anki isn't running (or AnkiConnect isn't installed)"
  - "Anki is busy or showing a dialog"
  - "AnkiConnect hasn't allowed this extension yet"
  - "Access was declined in Anki"
  - "AnkiConnect requires an API key (see Settings)"
  - "Anki is open, but no profile is loaded"
  - "Something else is using AnkiConnect's port (check AnkiConnect's Configuration)"
  - "The AnkiConnect add-on needs an update"
  - "⚠️ Card on screen" / tooltip "A session is active. Finish the cards on screen."
  - "Focus Mode: starting…"
  - `Resumes in ${mm}:${ss}` / tooltip "Sessions are paused; auto-resume will restart Focus."
  - "Resuming now…"
  - Tooltip: "Click to open the connection setup."
  - "Checking…"
  - "Time until the next passive card appears." (tooltip)
  - "Focus is on break. Time until the next card session, which runs at 2× cards (Emergency Unlock debt)." / "Focus is on break. Time until the next card session starts." (tooltips)
  - Schedule-block tooltip: "Schedule block active. Use Emergency Unlock to bail"
  - Locked-debt tooltip: "Locked: finish your 2× penalty session to earn back the skip"
  - No-skip message: "No skip available. Finish your penalty session first."
  - Emergency Unlock confirm (1041, see §16): "Skip this Focus session?\n\nThe next session will be 2× the cards, and skipping is disabled until you complete it."
  - Deck switch: `Switching to ${deck}...`
  - Sync: "Syncing..."
  - Save confirmations: "Saved ✓" (used in a few places)
  - Diagnostics button states: "Collecting…" / "✓ Copied, paste it in" / "Opened, see console for details" / "✓ Copied to clipboard" / "Copy blocked, logged to console" / "Could not collect, see console" / "Report a bug" (reset label after 3s)

## 9. Setup wizard (`setup.html`, screens shown one at a time)

- Title: "TabDeck setup"
- **Welcome:** "Welcome to TabDeck" / "Review and create Anki cards without leaving your browser. Setup takes about two minutes." / button "Get started"
- **Checking:** "Looking for Anki…" / `Checking http://127.0.0.1:${port}`
- **Unreachable:** "Let's connect to Anki"
  1. "**Install Anki** (the free desktop app) if you haven't yet." (link: apps.ankiweb.net)
  2. "**Install the AnkiConnect add-on.** In Anki: **Tools → Add-ons → Get Add-ons…**, paste this code, then restart Anki:" + code `2055492159` + button "Copy"
  3. "**Keep Anki running** in the background."
  - "Waiting for Anki. This page checks every 2 seconds and will continue automatically."
- **Timeout:** "Anki isn't answering" / "Anki seems to be running but didn't respond. Bring the Anki window to the front. A dialog (permission request, sync prompt, database check) may be blocking it." / "Still checking every 2 seconds…"
- **Origin blocked:** "One click to connect"
  - "Your AnkiConnect needs permission for this extension." / button "Request access"
  - Waiting: "Now switch to the **Anki window**. A dialog is asking whether to allow this extension. Click **Yes**." / "Waiting for your answer in Anki… cancel"
  - Manual fallback: "Prefer to do it manually instead?" / "In Anki: **Tools → Add-ons → AnkiConnect → Config**. Make sure `"webCorsOriginList"` contains both lines, then click OK:" / "Keeping `"http://localhost"` in the list matters: recent AnkiConnect versions allow browser extensions automatically because of it. Updating the add-on (Tools → Add-ons → Check for Updates) also fixes this."
- **Permission denied:**
  - Instant: "Anki is set to ignore this extension" / explanation text / button "Try again"
  - Slow: "Access was declined" / "Someone clicked **No** in Anki's dialog. No problem: ask again and choose **Yes** this time." / button "Request access again"
- **API key:** "Enter your AnkiConnect API key" / "AnkiConnect rejected the key this extension is sending. The two have to match exactly." / help text about finding the key / placeholder "API key" / error "That key didn't work: it must exactly match the `"apiKey"` value in AnkiConnect's config." / button "Save and test"
- **Profile:** "Almost there: open your Anki profile" / "Anki is running but no collection is loaded. Switch to Anki and choose your profile (or close whatever dialog is holding it up)." / "This page will continue automatically."
- **Foreign service:** "Something else is using Anki's port" / explanation with port-change instructions / "Checking every 2 seconds…"
- **Old version:** "Update the AnkiConnect add-on" / instructions / "Checking every 2 seconds…"
- **Done:** "✓ Connected to Anki" / "Default deck for review sessions" / "Tip: pin the extension. Click the puzzle icon in Chrome's toolbar, then the pin next to TabDeck." / button "Finish"
- **Advanced (collapsed):** "Advanced: Is AnkiConnect using a different port?" / placeholder "8765" / help text

## 10. Disclosure / consent page (`disclosure.html`)

- Title: "TabDeck Focus features"
- "How Focus features work"
- "Focus mode, the schedule, and site gates can cover the page you're on with your Anki cards until you finish a quota you chose. Before any of them can lock anything, read this once:"
  - "**You set every rule.** This is a self-commitment tool you configure yourself: quotas, schedule, gated sites. It is not parental-control or monitoring software." (unchanged; your edit looked cut off mid-sentence right at "yourself", so I left the rest in place, see note below)
  - "**Emergency Unlock.** If you need, one click in the popup drops any lock immediately. The cost is that your next session runs at 2× cards."
  - "**It's an overlay.** Disabling the extension (`chrome://extensions`) or uninstalling it always ends everything instantly."
  - "**Nothing is collected.** The extension talks only to Anki on your own computer (`127.0.0.1`). There are no accounts, no analytics, and no remote servers."
- Buttons: "I understand, enable Focus features" / "Not now"
- Accepted screen: "✓ Focus features are enabled" / "You can now start Focus mode, paint a schedule, or gate sites behind cards. Emergency Unlock stays one click away in the popup." / button "Close"

## 11. Classic card overlay (`content.js`)

- Close button title: "Close"
- Focus header label: "Focus Mode"
- Pause button: "⏸ 15s" (title "Give yourself a 15-second break (one-time use)")
- Unlock button: "Emergency Unlock" (title "Skip this session, the next one costs 2× cards")
- Counter placeholder: "-- / --"
- Hide-all clozes button: "↺ Hide All" (title "Re-hide all revealed clozes")
- IO buttons: "👁 Reveal Answer" (title "Reveal only the mask this card is testing") / "👁 Reveal All" (title "Reveal every mask on the image")
- Edit button: "Edit" (title "Edit this card's fields (E)")
- "Show Answer (Space)"
- Ease buttons: "Again (1)" / "Hard (2)" / "Good (3)" / "Easy (4)"
- More button: "More ▾" (title "More actions")
- Field editor: "Edit note fields" / "(raw field content, saved straight into Anki)" / buttons "Cancel" / "Save to Anki" / status "Saving…" / "Save failed, is Anki open?" / "Saved ✓" / "Save failed, extension was reloaded."
- Type-in-answer placeholder: "Type the answer, then Enter"
- Card Info panel: title "Card Info", button "Close" (rows come from `shared/card-menu.js`, see §15)
- Toast: "Extension is reloading, try again."
- Update-orphan toast: "Anki extension was updated. Reload this page to continue reviewing."
- "You finished this deck!" / `There are no more cards due in ${deck} for now.` / button "Close"
- Emergency Unlock confirm (line 1957-1960, see §16): "Skip this Focus session?\n\nThe next session will be 2× the cards, and skipping is disabled until you complete it."

## 12. v2 overlay shell (`overlay/overlay.html`, `overlay/overlay.js`)

- Deck name / progress text (dynamic)
- Pause button: "⏸ 15s" (title "Give yourself a 15-second break (one-time use)")
- Unlock button: "Emergency Unlock" (title "Skip this session, the next one costs 2× cards")
- Connection banner messages (overlay.js 273-280):
  - "Anki isn't reachable. Reopen Anki and this session will continue."
  - "Anki is busy or showing a dialog. Bring the Anki window to the front."
  - "No Anki profile is open. Pick your profile in the Anki window."
  - "Anki refused the connection. Open the extension popup for a one-click fix."
  - "AnkiConnect needs its API key. Set it in the extension popup (Settings)."
  - "Something else is using Anki's port. Open the extension popup for fixes."
  - "The AnkiConnect add-on needs an update (Tools → Add-ons → Check for Updates)."
  - "Anki declined access. Open the extension popup to request it again."
- Finished-deck status: `"${deck}" is finished for now 🎉` / "Finished for now 🎉"
- Toast: "Extension is reloading, try again."
- Field editor: same labels as §11 ("Edit note fields", "(raw field content, saved straight into Anki)", "Cancel", "Save to Anki", "Save failed, is Anki open?")
- Card Info panel: "Card Info" / "Close"
- Emergency Unlock confirm (line 484, see §16): "Skip this Focus session?\n\nThe next session will be 2× the cards, and skipping is disabled until you complete it."

## 13. Image Occlusion editor (`io-editor.html`, `io-editor.js`)

- Title: "Image Occlusion → Anki"
- Header: "🖼 Image Occlusion → Anki" / "Drag on the image to draw a mask · click a mask to select · ⌫ deletes"
- Crop bar: "✂️ **Crop first:** drag over the part of the screenshot you want to keep." / buttons "Apply crop" / "Use full image"
- Empty state: "No image loaded." / `Paste an image (⌘V / Ctrl V), choose a file on the right, or right-click any image on a web page and pick "Anki: Image Occlusion from this image".`
- Sidebar sections: "Deck" · "Note type" · "Occlusion mode" · "Header" · "Remarks" · "Tags" · "Masks" · "Image"
- Occlusion mode radios: "Hide All, Guess One" ("Every mask stays hidden; the tested one is highlighted.") / "Hide One, Guess One" ("Only the tested mask is hidden; the rest stay visible.")
- Placeholders: "Shown above the image (optional)" / "Shown on the back (optional)" / "space separated (optional)"
- `${n} masks drawn`
- Buttons: "↶ Undo mask" / "Clear all" / "📁 Choose image file…" / "➕ Create cards (one per mask)"
- Status messages: "Drag over the screenshot to pick a crop region first." / "Load an image first (paste or choose a file)." / "Draw at least one mask on the image." / "Pick a deck." / "No Image Occlusion Enhanced note type found in your collection." / "Creating…" / `✓ Created ${n} card(s) in "${deck}".` (+ `${n} failed, check Anki.` if some failed) + "Draw new masks to make more, or close this tab." / `Failed: ${message}` / "Couldn't load the page image (...). Paste or choose a file instead." / "Is Anki open?"

## 14. Toolbar badge tooltips (`background/badge.js`)

- `Focus session: ${left} card(s) left in the quota`
- `Focus break: next session in ~${min} min`
- `Passive: next card in ~${min} min`
- "Session re-arming…"
- "Anki unreachable, open the popup for fixes"

## 15. "More" menu, flags, and Card Info panel (`shared/card-menu.js`)

Menu items: "Flag Card" · "Suspend Card" (@) · "Reset Card" · "Set Due Date…" · "Card Info" (I) · "Mark Note" (*) · "Suspend Note" (!) · "Delete Note" · "Replay Audio" (R) · "Pause / Resume Audio" (5) · "Audio −5s" (6) · "Audio +5s" (7)

Flag colors: Red · Orange · Green · Blue · Pink · Turquoise · Purple · None

Confirm dialogs:
- Delete note: "Delete this note (and all of its cards) from Anki?\n\nThis can be undone in Anki with Ctrl/Cmd+Z."
- Reset card: "Reset this card?\n\nIt loses its review history and returns to the new queue."

Set-due-date prompt: `Set due date: days from today.\n\n0 = today, 3 = in three days, 3-5 = a random day in that range. Add "!" to also change the interval (e.g. 3!).` (default value "0")

Card Info panel row labels: Deck · Note type · Card · Due · Interval · Ease · Reviews · Lapses · Flag · Note ID · Card ID · Modified. ("-" shown for any value that isn't set.)

## 16. Emergency Unlock confirmation: now standardized

All three surfaces now show the identical text:

> "Skip this Focus session?\n\nThe next session will be 2× the cards, and skipping is disabled until you complete it."

| Surface | File:line |
|---|---|
| Popup | `popup.js:1041` |
| Classic overlay | `content.js:1957-1960` |
| v2 overlay | `overlay/overlay.js:484` (already matched; the other two were changed to match it) |

## 17. Two things I left unchanged, flagging in case they were meant to be edited

- **§6, "About & bug reports"**: your version of that paragraph stopped right after "...browsing
  history." with no closing punctuation, dropping the trailing "Nothing is sent automatically;
  you choose what to paste." sentence. Since that's a real privacy reassurance and not just
  filler, I left it in place rather than guess you meant to delete it. Source is unchanged at
  `popup.html`'s Help tab.
- **§10, disclosure page, first bullet**: same pattern; your text stopped right at "...configure
  yourself" with no period, exactly where the original had ": quotas, schedule, gated sites. It
  is not parental-control or monitoring software." I kept that tail rather than silently cut a
  consent-relevant line.

Say the word if either of those actually should be shortened and I'll do it.

## 18. Naming: "Study mode" everywhere, resolved

The Focus tab's help line now says "Study mode" too, matching the Schedule
tab's "Study Modes" heading and all the mode-editor copy. One underlying
concept, one name, used consistently across both tabs.

The internal code still calls the underlying data "profiles" (`shared/focus-profiles.js`,
the `FocusProfiles` module, the `profiles` array/ids, element ids like
`profile-bar`/`profile-editor`) since none of that is user-visible; only the
on-screen labels changed.
