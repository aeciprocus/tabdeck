# Chrome Web Store listing: working draft

Everything the CWS dashboard asks for, in one place. Sources:
ONBOARDING_IMPLEMENTATION_GUIDE.md §6.2 (justification drafts, verified against
policy pages) and ARCHITECTURE.md §8 (permissions posture). Items marked ☐ are
decisions/assets still needed from Christian.

## Identity

- **Name:** TabDeck
- **Short description** (≤132 chars):
  > Review and create Anki flashcards on any page via your local AnkiConnect,
  > with focus lockdown, schedules, and site gates.
- **Category:** Productivity → Education
- [x] Support email: `tabdeckanki@gmail.com` (also referenced by PRIVACY.md)
- [x] Privacy-policy URL: https://github.com/aeciprocus/tabdeck/blob/main/PRIVACY.md

Both ☐ values also live in code, in **`shared/support.js`** (`Support.EMAIL`,
`Support.PRIVACY_URL`, plus `Support.BUG_REPORT_URL` for the in-popup "Report a
bug" link). Fill that file and these fields together: the store listing, the
privacy policy, and the extension UI must all show the same address. Until it is
filled the popup simply hides the links rather than shipping dead ones.

## Single-purpose statement (privacy tab)

The one purpose is **getting the user's Anki reviews done in the browser**.
Every feature below is written as *instrumental* to that, never as a co-equal
feature — a reviewer who reads the list as "flashcards **and** website
blocking" is the most likely non-permission rejection, so each bullet
terminates in a review.

> **Purpose: complete the user's own Anki flashcard reviews in the browser.**
>
> The extension connects to the user's own Anki app through the AnkiConnect
> add-on and shows their real due cards on the page they are already looking
> at. Anki itself does all scheduling and grading; this extension is a review
> surface for it.
>
> Every other feature exists only to serve that purpose:
>
> - Passive overlays and review timers decide **when** a due card is shown.
> - Focus mode, the weekly schedule, and site gates decide **under what
>   conditions** the user is prompted to review. These are review prompts the
>   user configures for themselves and consents to in advance — not a website
>   blocker. They surface due cards and clear as soon as the user's own review
>   quota is met, and Emergency Unlock is always available.
> - Card creation, including image occlusion, adds material to the same
>   collection that is then reviewed.
>
> There is no functionality unrelated to reviewing an Anki collection.

## Full description (draft)

> **Your Anki reviews, everywhere you browse.**
>
> TabDeck connects to the Anki app already running on your computer (via the
> free AnkiConnect add-on) and brings your real reviews into the browser. It's
> your own Anki doing the scheduling, so the deck, the progress, and the due
> dates are all the real thing.
>
> **Passive mode** floats a card over the page at an interval you choose.
> **Focus mode** commits you to a quota: the page stays covered until you
> finish your cards, with one 15-second break per session and Emergency
> Unlock always available (your next session costs 2× cards if you use it).
> Paint a weekly **schedule** and Focus engages itself during the blocks you
> filled, or set up **site gates** so a time-sink site costs N cards for M
> minutes. You can also create from anywhere: add notes from the popup, or
> right-click any image for Image Occlusion cards with a built-in mask
> editor. Cloze, type-in answers with Anki's own diff, audio autoplay, LaTeX
> math, night mode, and your note types' styling all work as they do in Anki.
>
> The extension talks only to Anki on your own computer (127.0.0.1). No
> accounts, no analytics, no servers, and cards render in an isolated
> sandbox, so they're never injected into the pages you visit.
>
> The focus features are self-commitment tools: you set every rule, you
> consent before anything can lock, Emergency Unlock is always one click
> away, and disabling or uninstalling the extension always ends everything
> immediately.
>
> Requires the free desktop Anki app plus the AnkiConnect add-on (code
> 2055492159). First-run setup walks you through both and verifies the
> connection live.

## Permission justifications (privacy tab, one per declared permission)

| Permission | Justification text (paste as-is) |
|---|---|
| `http://127.0.0.1/*` | All flashcard data is exchanged exclusively with the AnkiConnect add-on inside the user's own Anki app on their machine (127.0.0.1). The port-wildcard form supports users who changed AnkiConnect's port. Nothing is sent to any remote server. |
| `<all_urls>` | Two user-facing features require arbitrary-origin access: (1) the review overlay and user-configured focus/lockdown features must be able to appear on any site the user chooses to study or restrict on; (2) "Image Occlusion from this image" fetches the one image the user explicitly right-clicked, which can be hosted anywhere. Fetched data goes only to the user's local Anki (127.0.0.1). No browsing data is collected or transmitted. |
| `storage` | Persists the user's settings (deck, timers, schedule, site lists) and transient session state, locally only. |
| `alarms` | Drives the user's own review timers: passive-mode intervals, focus break countdowns, and a 1-minute schedule check. |
| `tabs` | Opens the extension's own pages (setup, editor), shows the review overlay on the tab the user is viewing, and keeps the focus overlay consistent across the user's tabs. URLs are compared locally against the user's own white/blacklist; nothing is recorded. |
| `contextMenus` | Adds the two "Image Occlusion" right-click entries. |
| `offscreen` | Plays card audio (an MV3 service worker cannot play sound). |
| `activeTab` | Captures a screenshot of the current page when the user clicks "Occlude a screenshot" (user-gesture-scoped). *(Planned for removal: capture also rides on the host permission.)* |
| `unlimitedStorage` | Media-heavy cards (audio) can briefly exceed the default storage quota in the current rendering path. *(Planned for removal once the sandboxed renderer fully replaces the legacy path; media will then transfer in memory instead of storage.)* |

## Data-usage disclosures (privacy tab checkboxes)

- Collects **no** data in any category. Certify: not sold, not used for
  unrelated purposes, not used for creditworthiness. Remote code: **none**
  (KaTeX and the chime are bundled; deck-template JS runs only inside the
  extension's own sandboxed page, it is user data, not extension code).

## Review notes (the free-text box reviewers actually read)

> - The extension is a client for the user's own local Anki via the
>   AnkiConnect add-on; the ONLY network peer is 127.0.0.1 (see host
>   permission justifications). A one-page privacy policy states the same.
> - `"sandbox"` + `'unsafe-eval'` in the sandbox CSP: Anki decks are user data
>   that may contain scripts; they execute exclusively inside the
>   manifest-sandboxed page (unique opaque origin, no chrome.* / storage /
>   cookies), which is the documented purpose of the sandbox key. Card content
>   is never injected into web pages.
> - The content script (~200 lines, readable in one sitting) only mounts and
>   positions the overlay iframe; card data never enters page context.
> - Single purpose: everything here is a review surface for the user's own
>   Anki collection. The focus/schedule/site-gate features are not a website
>   blocker sold alongside a flashcard app — they are review prompts whose
>   only exit condition is completing due cards, so they exist solely to get
>   reviews done.
> - Focus/lockdown is a self-commitment tool: an explicit disclosure +
>   consent page must be accepted before anything can lock; Emergency Unlock
>   is permanent UI; uninstalling always works. Not marketed for parental
>   control.
> - Demo video: ☐ (record the flow: setup wizard → passive card → focus
>   session with Emergency Unlock → image occlusion).

## Assets

- Icons: shipped (16/32/48/128). ☐ Consider a nicer 128 for the listing tile.
- ☐ Screenshots (1280×800, 3–5): setup wizard "Connected" · passive card over
  an article · Focus session with progress + disclosure page · schedule grid ·
  IO editor. Include one shot of the disclosure screen (reviewers should see
  the consent flow exists).
- ☐ Optional promo tiles (440×280, 1400×560).

## Pre-submission checklist

- [ ] Phase 2 cutover done (legacy path removed, KaTeX out of content_scripts).
      Resolves the `unlimitedStorage` drop and shrinks the content script to
      its final reviewable size.
- [ ] Permission drops applied (`unlimitedStorage`, `activeTab`) + manifest
      version bump.
- [ ] Privacy policy hosted at a public URL; email filled in both docs.
- [ ] `tools/package.sh` zip uploaded from a tagged commit; tag matches
      manifest version.
- [ ] Fresh-profile walkthrough of docs/TESTING.md (all sections) on the exact
      zip being submitted.
- [ ] Expect the slow review lane (all-URLs + sandbox + eval): 1–3 weeks;
      answer reviewer emails with the Review Notes block above.
