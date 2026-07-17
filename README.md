# AnkiConnect All-in-One

A Manifest V3 Chrome extension that reviews and creates Anki cards from your
browser via a local [AnkiConnect](https://foosoft.net/projects/anki-connect/)
server, with passive review, focus lockdown, blacklist review-gates, a
scheduled focus calendar, and an image-occlusion editor.

All data stays on your machine — the extension's only network peer is
AnkiConnect at `http://127.0.0.1:8765`.

## Requirements

- [Anki desktop](https://apps.ankiweb.net/) running with the
  [AnkiConnect add-on](https://ankiweb.net/shared/info/2055492159) installed
- Chrome (or a Chromium browser) with Developer mode available

## Install (unpacked, for development)

1. `chrome://extensions` → enable **Developer mode**
2. **Load unpacked** → select this folder
3. The first-run setup wizard walks through the AnkiConnect connection.

## Packaging

```sh
tools/package.sh
```

Builds `dist/ankiconnect-all-in-one-v<version>.zip` from an explicit runtime
allowlist (dev docs and local config never ship).

## Architecture

The extension is mid-migration to its public v1 architecture — a sandboxed
two-frame card renderer, an atomic session state machine, and a decomposed
service worker. **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) is the source
of truth** for the target design, the migration phases, and store-policy
decisions. Phase completions are marked with git tags (`v2.4`, `v2.5`, `v3.0`).
