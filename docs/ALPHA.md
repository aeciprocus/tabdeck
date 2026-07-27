# Alpha launch: support channel + checklist

Decisions fixed 2026-07-26: bug reports go through a **Google Form** (primary,
linked from the popup) with **email** as the fallback and the reply channel.
No GitHub issue tracker for the alpha: the audience is mostly non-developers,
and account friction costs more reports than dedupe saves.

## 1. The three values, all filled

All three live in `shared/support.js`; the popup hides each link until its value
exists, so nothing dead shipped in the meantime.

| Constant | What to put there | Status |
|---|---|---|
| `Support.EMAIL` | The dedicated support address (not a personal inbox: it goes in a public listing and gets scraped) | `tabdeckanki@gmail.com` |
| `Support.BUG_REPORT_URL` | The Google Form's public "send" link | [forms.gle/v5PjSbbzqMCqbeU77](https://forms.gle/v5PjSbbzqMCqbeU77), verified live against `docs/BUG_REPORT_FORM.md`'s spec: 6 questions, correct types/required flags, no auto-injected email field, no file-upload question, no sign-in wall |
| `Support.PRIVACY_URL` | Hosted copy of `PRIVACY.md` | [in the public repo](https://github.com/aeciprocus/tabdeck/blob/main/PRIVACY.md) — **live once the repo is pushed**; a gist was used before and was replaced so the policy visibly belongs to the project |

Mirror `EMAIL` and `PRIVACY_URL` into `docs/STORE_LISTING.md` and the contact
line of `PRIVACY.md` at the same time: the store listing, the policy, and
the extension UI must show the same address.

## 2. Google Form: build spec

Full question list, exact settings, and the reasoning behind each one now live
in **`docs/BUG_REPORT_FORM.md`**; build the form from that doc directly.
(Correction to what used to be written here: there is no Forms setting that
makes the built-in email collection *optional*. "Responder input" always
injects a required email question. The optional-email design is Question 6 in
that doc, a plain manually-added question, not the built-in toggle.)

The diagnostics field (Question 3) is the one that pays for the whole form: it
carries the extension version, the renderer, Chrome version, connection state,
session state, and the last 25 internal errors. A report without it is usually
unactionable.

## 3. Before the post

- [x] ~~Settle the product name~~: **TabDeck** (2026-07-26). Store name,
      `short_name`, and every UI surface all say plain "TabDeck".
- [x] ~~Commit the working tree.~~ Reports against an uncommitted build can't
      be bisected.
- [ ] **Deck matrix** (`docs/TESTING.md`, Phase 2 section): **no longer the
      gate.** Classic is the default renderer again and v2 is opt-in behind
      Settings → Card display → "Full deck support (beta)", so testers land on
      the path with mileage. The matrix now decides whether v2 can ever become
      the default, not whether you can post. (This line used to say v2 was the
      default and blocked the alpha; it was stale. See HANDOFF.md §6.2.)
- [x] ~~Tier-1 manual checklists~~ (2026-07-27): onboarding/fresh-install,
      orphan teardown, diagnostics, disclosure gate. These four were run first
      because a failure in any of them poisons the beta rather than merely
      annoying someone — first five minutes, every-update code path, the whole
      feedback channel, and the safety claim respectively.
- [ ] Tier-2 checklists, still unrun: QA batches 2–3, card display + sizing,
      answer → next-card, shell port, v2 sandbox parity. Good use of the Web
      Store review window.
- [x] The three values above are filled; links work from the popup.

## 3a. Distribution (decided 2026-07-27)

Public GitHub repo: **https://github.com/aeciprocus/tabdeck** — source is the
trust anchor for a tool that asks for `<all_urls>` and can cover the screen.
Issues are **off** on purpose; the Google Form stays the single channel.

Chrome Web Store: **submitted for review 2026-07-27**, item ID
`mmhmbmakpggachhpgjiolooachhghmog`, visibility **Unlisted** (link-only, same
review and policy bar as public). Expect the slow lane — new developer, new
item, `<all_urls>`, and `unsafe-eval` in the sandbox CSP all trigger deeper
review. Google says to contact support past three weeks.

**Do not upload a new version while the review is pending** unless it fixes
something disqualifying: it restarts the queue. The corollary is that the
submitted build is frozen, so a showstopper found during the wait is expensive
— which is the argument for a small quiet beta rather than spending the r/Anki
thread now (§4).

## 4. In the Reddit post

- Say plainly that it needs desktop Anki + AnkiConnect running. Anyone expecting
  a standalone flashcard extension will bounce and leave a bad comment.
- Say it's an alpha, and what "alpha" means here: the renderer is new.
- Name the escape hatches up front: Emergency Unlock, and that disabling the
  extension ends any lockdown immediately. A self-commitment tool that can cover
  your browser needs its exits stated *before* someone installs it.
- Explain the permissions before you're asked: `<all_urls>` is what lets the
  overlay appear on the sites the user chooses; all card traffic is to
  `127.0.0.1`. Link the privacy policy.
- Keep a **known-issues comment pinned** and update it as reports land. It is
  the cheapest dedupe you have without an issue tracker.
