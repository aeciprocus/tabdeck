# TabDeck Privacy Policy

_Last updated: 2026-12-17_

## The short version

**This extension collects nothing and sends nothing off your device.** Its only
network peer is Anki running on your own computer (`127.0.0.1`, via the
AnkiConnect add-on). There are no accounts, no analytics, no telemetry, no
automatic error reporting, and no remote servers of any kind.

## What the extension stores, and where

All data lives in Chrome's extension storage **on your device** and never
leaves it:

- **Your settings:** chosen deck, timers, focus schedule, whitelist/blacklist,
  display preferences, AnkiConnect port/API key (if you set one).
- **Session state:** whether a review session is running, quota progress.
- **A card cache:** the card currently being reviewed (including its images
  and audio, fetched from your local Anki), held temporarily so it can be
  shown to you; it is cleared as you review.

Uninstalling the extension deletes all of it. Nothing is synced to any cloud
by the extension. (Your flashcards themselves live in your own Anki collection
and sync only through your own AnkiWeb account, exactly as they would without
this extension.)

## Network traffic, exhaustively

1. **`http://127.0.0.1` (your computer):** every flashcard operation talks to
   the AnkiConnect add-on inside your local Anki app. This traffic never
   crosses the network.
2. **Image fetches you explicitly trigger:** when you right-click an image
   and choose "Image Occlusion from this image", the extension downloads that
   one image so you can mask it. The image goes straight into your local Anki
   collection and nowhere else.

3. **Remote files your own cards point to:** if a card in your collection
   references an image, font, or audio file by web address, your browser
   loads it from that address when the card is shown, exactly as Anki itself
   would. The extension adds nothing to that request.

That is the complete list. Scripts inside card templates (optional "Full deck
support" display) run in a sandbox that is blocked from making network
requests of their own.

## What the extension can see, and what it does with it

To overlay cards on the page you're viewing (and to enforce the focus features
you configure), the extension runs on the sites you visit. It does **not**
record or transmit page content, browsing history, or keystrokes, and it
reads page content only in the three cases below, each of which you start
yourself. URL hostnames are compared **locally** against the
whitelist/blacklist you wrote, solely to decide whether a focus overlay should
appear.

When you use a right-click entry to make a card, the extension takes what you
pointed at and puts it into your local Anki, nowhere else:

- **Add note from selection:** the text you selected.
- **Image Occlusion from this image / from a screenshot of this page:** that
  image, or a picture of the visible part of the tab.
- For Image Occlusion, the **address of the page** is saved in the new note's
  "Sources" field (when the note type has one), so you can find where the
  image came from.

Cards are drawn in an isolated container (a closed shadow root, or a sandboxed
frame with "Full deck support" on) that scripts on the page you are visiting
cannot read or operate. Card HTML is stripped of scripts, forms, and event
handlers before it is shown.

## "Copy diagnostics" (bug reports)

Settings and Help each carry a **Copy diagnostics** button. Nothing is sent
anywhere: it assembles a technical summary **on your device** and puts it on
your clipboard, and it only runs when you press it. You choose whether to paste
it into a bug report, and you can read it first.

The summary describes the extension's own state: extension/Chrome versions,
connection status, whether a session is running, your settings as
counts/on-off values, and recent internal error messages. By design it excludes
card content, deck/note-type/tag names, the entries of your whitelist and
blacklist, any page URL, and your AnkiConnect API key. Error text is filtered
for URLs, e-mail addresses, and file paths before it is ever stored.

## Focus / lockdown features

Focus mode, schedules, and site gates are self-commitment tools **you**
configure and consent to before they can first engage. They are overlays, not
system-level blocks: Emergency Unlock ends a session early (after using it,
the next session has to be finished before it can be used again), and
disabling or uninstalling the extension always ends them immediately. They monitor nothing
and report to no one.

## Limited use

TabDeck's use of information it can access follows the
[Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq),
including the Limited Use requirements. Nothing is sold, shared, or used for
advertising, and nothing leaves your device.

If you send a bug report, what you submit is stored in Google Forms or Gmail
and used only to fix the bug.

## Changes & contact

If this policy ever changes, the change will be visible in this document and
in the extension's changelog before it takes effect.

Questions: **tabdeckanki@gmail.com** (the same address as `Support.EMAIL` in
`shared/support.js` and the support-email field of the Web Store listing; all
three must match).
