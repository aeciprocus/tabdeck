# Alpha launch — support channel + checklist

Decisions fixed 2026-07-26: bug reports go through a **Google Form** (primary,
linked from the popup) with **email** as the fallback and the reply channel.
No GitHub issue tracker for the alpha — the audience is mostly non-developers,
and account friction costs more reports than dedupe saves.

## 1. The three ☐ values

All three live in `shared/support.js`; the popup hides each link until its value
exists, so nothing dead ships in the meantime.

| Constant | What to put there | Status |
|---|---|---|
| `Support.EMAIL` | The dedicated support address (not a personal inbox — it goes in a public listing and gets scraped) | ☐ |
| `Support.BUG_REPORT_URL` | The Google Form's public "send" link | ☐ |
| `Support.PRIVACY_URL` | Hosted copy of `docs/PRIVACY.md` | ☐ |

Mirror `EMAIL` and `PRIVACY_URL` into `docs/STORE_LISTING.md` and the contact
line of `docs/PRIVACY.md` at the same time — the store listing, the policy, and
the extension UI must show the same address.

## 2. Google Form — questions to create

Keep it short; every extra field costs completions. Settings: **collect email
addresses = optional** (you need a reply path, but requiring it filters people),
**allow response editing = on**, responses → new Sheet.

1. **What went wrong?** — long answer, required.
   Help text: "What did you expect, and what happened instead?"
2. **What were you doing when it happened?** — long answer, required.
   Help text: "The steps you took, if you can retrace them. 'I don't know' is a
   fine answer."
3. **Diagnostics** — long answer, required.
   Help text: "In the extension popup, open Help → About and click **Report a
   bug** — that copies this for you. Paste it here. It contains no card content,
   deck names, or browsing history."
4. **How often does it happen?** — multiple choice: Once / Sometimes /
   Every time / Not sure.
5. **Anything else?** — long answer, optional. ("Screenshots welcome — reply to
   the confirmation email with them.")
6. **Your email** — optional, only if you want a reply.

The diagnostics field is the one that pays for the whole form: it carries the
extension version, the renderer, Chrome version, connection state, session
state, and the last 25 internal errors. A report without it is usually
unactionable.

## 3. Before the post

- [x] ~~Settle the product name~~ — **TabDeck** (2026-07-26). Store name is
      "TabDeck for Anki" (keeps "Anki" for search without implying a
      first-party product); `short_name` and every UI surface say "TabDeck".
- [x] ~~Commit the working tree.~~ Reports against an uncommitted build can't
      be bisected.
- [ ] **Deck matrix** (`docs/TESTING.md`, Phase 2 section) — **no longer the
      gate.** Classic is the default renderer again and v2 is opt-in behind
      Settings → Card display → "Full deck support (beta)", so testers land on
      the path with mileage. The matrix now decides whether v2 can ever become
      the default, not whether you can post. (This line used to say v2 was the
      default and blocked the alpha — it was stale; see HANDOFF.md §6.2.)
- [ ] Manual checklists in `docs/TESTING.md` that have never been run:
      onboarding, disclosure/reset/badge, shell port, orphan teardown,
      QA batches 2–3, diagnostics, answer→next-card, undo, v2 sandbox parity.
- [ ] The three ☐ values above are filled and the links work from the popup.
- [ ] Fresh-install rehearsal: remove + re-add the unpacked extension, walk the
      onboarding wizard as a stranger would, with Anki closed for the first run.

## 4. In the Reddit post

- Say plainly that it needs desktop Anki + AnkiConnect running. Anyone expecting
  a standalone flashcard extension will bounce and leave a bad comment.
- Say it's an alpha, and what "alpha" means here: the renderer is new.
- Name the escape hatches up front — Emergency Unlock, and that disabling the
  extension ends any lockdown immediately. A self-commitment tool that can cover
  your browser needs its exits stated *before* someone installs it.
- Explain the permissions before you're asked: `<all_urls>` is what lets the
  overlay appear on the sites the user chooses; all card traffic is to
  `127.0.0.1`. Link the privacy policy.
- Keep a **known-issues comment pinned** and update it as reports land. It is
  the cheapest dedupe you have without an issue tracker.
