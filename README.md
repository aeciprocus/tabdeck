# TabDeck

Your Anki reviews, in the tabs where you procrastinate.

TabDeck is a Manifest V3 Chrome extension that connects to the Anki app already
running on your computer — through the free
[AnkiConnect](https://ankiweb.net/shared/info/2055492159) add-on — and brings
your real, due cards into the browser. Anki does all the scheduling and
grading; this is a review surface for it.

> **Status: alpha.** The extension works end to end, but it has had far more
> testing from its author than from strangers. Expect rough edges, and please
> [report them](#found-a-bug).

## What it does

- **Passive mode** floats a due card over the page at an interval you choose.
- **Focus mode** commits you to a quota — the page stays covered until you
  finish your cards. Emergency Unlock is always one click away.
- **Schedule** — paint a weekly grid and Focus engages itself during the
  blocks you filled.
- **Site gates** — make a time-sink site cost N cards for M minutes.
- **Create from anywhere** — add notes from the popup, or right-click any
  image for Image Occlusion cards with a built-in mask editor.

Cloze, type-in answers with Anki's own diff, audio, LaTeX math, night mode,
and your note types' own styling all work as they do in Anki.

## Privacy

All data stays on your machine. The extension's only network peer is
AnkiConnect at `http://127.0.0.1:8765` — no accounts, no analytics, no
servers. Cards are drawn in a closed container the page can't read, with
scripts, forms and event handlers stripped; decks that need their own
JavaScript can run in an isolated sandboxed frame instead ("Full deck
support" in Settings).

Full policy: **[PRIVACY.md](PRIVACY.md)**.

## Requirements

- [Anki desktop](https://apps.ankiweb.net/), open, with a profile loaded
- The [AnkiConnect add-on](https://ankiweb.net/shared/info/2055492159)
  (add-on code `2055492159`)
- Chrome or another Chromium browser

A default AnkiConnect install needs **no configuration** — it already accepts
extension connections. The first-run setup wizard checks the connection live
and tells you exactly what's wrong if it can't reach Anki.

## Install

A Chrome Web Store listing is in review. Until it's live, install from source:

1. Download the latest [`tabdeck-v*.zip`](../../releases) (or clone this repo)
   and unzip it somewhere permanent — Chrome loads the extension from that
   folder every launch, so don't delete it afterwards.
2. Open `chrome://extensions` and enable **Developer mode**.
3. Click **Load unpacked** and select the folder.
4. The setup wizard opens automatically and walks through the connection.

Two things to know about this install method: Chrome will show a
"disable developer mode extensions" prompt on some launches (dismissing it is
safe), and the extension **will not auto-update** — you'll need to re-download
to get fixes. Both go away once the store listing is live.

## Found a bug?

**[File a report](https://forms.gle/v5PjSbbzqMCqbeU77)** — no account needed.

Please include the diagnostics blob: popup → **Help** → **Copy diagnostics**.
It records the extension version, which renderer you're on, your connection
state, and recent internal errors. It deliberately contains **no** card
content, deck or tag names, site-list entries, page URLs, or API key. Reports
without it are usually not actionable.

Issues are disabled here on purpose — the form is the one channel, so nothing
gets missed. Email works too: `tabdeckanki@gmail.com`.

## About the focus features

Focus mode, schedules, and site gates are self-commitment tools. You set every
rule, you consent on an explicit disclosure screen before anything can ever
lock, **Emergency Unlock is permanent UI**, and disabling or uninstalling the
extension ends any session immediately. They monitor nothing and report to
no one.

## For developers

No build step, no bundler, no framework — plain files.

```sh
npm test                 # node:test, no dependencies
bash tools/package.sh    # → dist/tabdeck-v<version>.zip
```

`tools/package.sh` builds from an explicit runtime allowlist, so dev docs and
local config never ship. It refuses to package a build that doesn't parse.

**[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) is the source of truth** for
the design: a sandboxed two-frame card renderer, an atomic session state
machine, and a decomposed service worker. Release versions are git tags.

## License

Copyright (C) 2026 Christian. TabDeck is free software, licensed under the
[GNU Affero General Public License v3.0 or later](LICENSE). The source is
this repository.

## Terms

TabDeck is free and provided as is, without warranty of any kind. It changes
your Anki collection when you ask it to (rating, editing, suspending and
deleting cards), so keep backups. To the extent the law allows, the author is
not liable for data loss or other damages from using it. It is a study aid,
not medical or professional advice.

TabDeck is an independent project. It is not affiliated with or endorsed by
Ankitects Pty Ltd (Anki), the AnkiConnect add-on, AnKing, AnkiHub, or Google.
Anki is a trademark of Ankitects Pty Ltd. Bundled third-party software is
listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
