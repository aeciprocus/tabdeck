# Privacy Policy — AnkiConnect All-in-One

_Last updated: 2026-07-18_

## The short version

**This extension collects nothing and sends nothing off your device.** Its only
network peer is Anki running on your own computer (`127.0.0.1`, via the
AnkiConnect add-on). There are no accounts, no analytics, no telemetry, no
automatic error reporting, and no remote servers of any kind.

## What the extension stores, and where

All data lives in Chrome's extension storage **on your device** and never
leaves it:

- **Your settings** — chosen deck, timers, focus schedule, whitelist/blacklist,
  display preferences, AnkiConnect port/API key (if you set one).
- **Session state** — whether a review session is running, quota progress.
- **A card cache** — the card currently being reviewed (including its images
  and audio, fetched from your local Anki) is held temporarily so it can be
  shown to you; it is cleared as you review.

Uninstalling the extension deletes all of it. Nothing is synced to any cloud
by the extension. (Your flashcards themselves live in your own Anki collection
and sync only through your own AnkiWeb account, exactly as they would without
this extension.)

## Network traffic, exhaustively

1. **`http://127.0.0.1` (your computer)** — every flashcard operation talks to
   the AnkiConnect add-on inside your local Anki app. This traffic never
   crosses the network.
2. **Image fetches you explicitly trigger** — when you right-click an image
   and choose "Image Occlusion from this image", the extension downloads that
   one image so you can mask it. The image goes straight into your local Anki
   collection and nowhere else.

That is the complete list.

## What the extension can see, and what it does with it

To overlay cards on the page you're viewing (and to enforce the focus features
you configure), the extension runs on the sites you visit. It does **not**
read, record, or transmit page content, browsing history, or keystrokes.
URL hostnames are compared **locally** against the whitelist/blacklist you
wrote, solely to decide whether a focus overlay should appear.

Card content is rendered in an isolated, sandboxed frame — it is never
injected into the web page itself, so pages you visit cannot read your cards
either.

## "Copy diagnostics" (bug reports)

Settings and Help each carry a **Copy diagnostics** button. Nothing is sent
anywhere: it assembles a technical summary **on your device** and puts it on
your clipboard, and it only runs when you press it. You choose whether to paste
it into a bug report, and you can read it first.

The summary describes the extension's own state — extension/Chrome versions,
connection status, whether a session is running, your settings as
counts/on-off values, and recent internal error messages. By design it excludes
card content, deck/note-type/tag names, the entries of your whitelist and
blacklist, any page URL, and your AnkiConnect API key. Error text is filtered
for URLs, e-mail addresses, and file paths before it is ever stored.

## Focus / lockdown features

Focus mode, schedules, and site gates are self-commitment tools **you**
configure and consent to before they can first engage. They are overlays, not
system-level blocks: Emergency Unlock is always available, and disabling or
uninstalling the extension always ends them immediately. They monitor nothing
and report to no one.

## Changes & contact

If this policy ever changes, the change will be visible in this document and
in the extension's changelog before it takes effect.

Questions: ☐ **support email to be added before publication** — the same
address as `Support.EMAIL` in `shared/support.js` and the support-email field
of the Web Store listing. All three must match.
