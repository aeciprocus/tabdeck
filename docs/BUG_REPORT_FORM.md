# Bug-report Google Form: build spec

This is the complete spec for the Google Form that becomes `Support.BUG_REPORT_URL`
in `shared/support.js`. It's written so you (or anyone) can build the form in the
Google Forms UI without having to make any judgment calls along the way. Every
setting below has a reason attached, not just a value.

Context: `docs/ALPHA.md` fixed the decision (2026-07-26) to use a Form as the
primary bug-report channel, with email as the fallback/reply path, and
deliberately **no GitHub issue tracker**. The alpha audience is mostly
non-developers, and account friction costs more reports than dedupe saves. Every
setting in this doc exists to protect that one property: **a tester must be able
to file a report with zero Google/GitHub account of their own.**

## 1. What this form is for

The Google Form is where the "Copy diagnostics" blob (built in
`shared/diagnostics.js`, popup Help → About → Report a bug) gets pasted by hand.
It is the only place that blob ever goes; nothing in the extension sends it
anywhere automatically. A report without the diagnostics field attached is
usually unactionable, so question 3 below is the one the whole form exists to
collect.

## 2. Form-level settings

Exact settings, with the reasoning, so nothing here gets flipped back to a
Forms default that quietly breaks the no-account requirement.

**Responses tab (Settings → Responses)**
- **Collect email addresses: "Do not collect."** Do not turn this on. Verified
  live: Google Forms' built-in "Responder input" option does not give you an
  *optional* email field. The moment you enable it, Forms injects its own
  email question at the top of the form, and **that field is required**, with no
  way to make it optional. Since the whole point here is an email that's
  optional, this toggle is the wrong tool for the job. Question 6 in §3 is a
  normal, manually-added, optional short-answer question that does the same
  job without forcing anything.
- **Limit to 1 response: OFF.** This setting only works by requiring the
  respondent to sign in with a Google account (so Forms can recognize repeat
  submitters), so turning it on silently reintroduces the account requirement
  we're trying to avoid. A tester filing two reports for two different bugs is
  fine; that's not a problem this form needs to solve.
- **Edit responses after submit: ON.** Lets a tester come back and add detail
  to a report instead of filing a near-duplicate.
- **Response destination: "Create a new spreadsheet."** This Sheet is your
  triage view, see §5.

**General tab (Settings → General)**
- **"Restrict to users in [your domain]"**: leave OFF, or it may not even appear
  unless the account is a Google Workspace account. If it appears, do not
  enable it: it would lock out every tester who isn't on your own domain,
  which is everyone.
- **"Respondents can see summary charts and text responses"**: OFF. Otherwise
  one tester's bug report is readable by the next tester who opens the form.

**Presentation tab (Settings → Presentation)**
- **Confirmation message.** This is the only place to close the screenshot
  gap, since the form itself must never have a file-upload field (§4):
  > Thanks, this helps a lot. If you left your email, expect a reply within a
  > few days. Screenshots welcome: just reply to this confirmation email (or
  > send to tabdeckanki@gmail.com) with them attached.
- **"Show link to submit another response"**: ON.
- **Shuffle question order**: OFF. The questions build on each other (what
  happened, then what were you doing, then diagnostics), so shuffling makes
  the form read confusingly for no benefit.

**Title / description (top of the form itself)**
- Title: "TabDeck bug report."
- Description: one or two sentences on what the form is for, plus the single
  most important instruction up front: *"Before anything else: open the
  extension popup → Help → About → click Copy diagnostics. You'll paste that
  into question 3 below."*

## 3. Questions, in order

| # | Question (exact wording) | Type | Required? | Help text |
|---|---|---|---|---|
| 1 | What went wrong? | Paragraph | Required | What did you expect to happen, and what happened instead? |
| 2 | What were you doing when it happened? | Paragraph | Required | The steps you took, if you can retrace them. "I don't know" is a fine answer. |
| 3 | Diagnostics | Paragraph | Required | In the extension popup, open Help → About and click **Copy diagnostics**. That copies this for you automatically. Paste it here. It contains no card content, deck names, or browsing history (see the privacy policy for exactly what it does contain). |
| 4 | How often does it happen? | Multiple choice | Required | Options: Once / Sometimes / Every time / Not sure |
| 5 | Anything else? | Paragraph | Optional | Screenshots welcome: reply to the confirmation email with them, or send to tabdeckanki@gmail.com. |
| 6 | Your email | Short answer | Optional | Only if you want a reply. We won't use it for anything else. |

Use **Paragraph**, not **Short answer**, for questions 1, 2, 3, and 5. Short
answer visually truncates to one line and reads as "type a word or two here,"
which discourages someone from pasting a multi-hundred-character diagnostics
blob or a multi-sentence description into it.

Question 6 is the *only* place an email is collected. Don't also enable the
built-in "Collect email addresses" toggle (§2): between the two you'd end up
asking for it twice, once mandatory and once optional, which is confusing and
defeats the point.

## 4. What NOT to add, and why

- **No file-upload question, ever.** Verified live: adding a file-upload
  question forces *every* respondent to sign in with a Google account before
  they can submit the form at all, and this cannot be turned off while a
  file-upload question exists. Google ties it to Drive storage/abuse
  tracking on their end, not a setting on yours. Adding one would silently
  reintroduce the exact account friction the whole Form-over-GitHub-issues
  decision was made to avoid. Screenshots travel through the optional email
  reply instead (Q5 plus the confirmation message in §2).
- **No CAPTCHA / verification add-on.** Not built into Forms directly, and a
  third-party add-on adds friction for what will be a low-volume alpha. The
  link is only ever shared in the Reddit post and the extension's own popup,
  so spam exposure is low.
- **No "Go to section based on answer" branching.** All six questions are flat
  and every one is useful on every report, so branching here would only exist
  to hide questions, which isn't a problem this form has.

## 5. After you build it

1. Click **Send** → the link icon (🔗) → optionally check "Shorten URL" →
   copy it. This is the **public send link**, distinct from the edit-mode URL
   you're looking at while building the form, which requires your own Google
   login and would fail for every tester if used by mistake.
2. Paste that link into `shared/support.js` as `BUG_REPORT_URL`. Once it's
   non-empty, the popup's "Report a bug" link switches automatically from the
   `mailto:` fallback to this form (see `Support.bugReportHref` in that file),
   with no other code changes needed.
3. Test it yourself once from a browser session you're not logged into (an
   Incognito window works), to directly confirm nothing prompts for sign-in.
4. In the response Sheet, add one column yourself that the form doesn't
   generate automatically: **Status** (New / Triaged / Fixed / Won't fix /
   Duplicate). This is what feeds the pinned "known issues" comment on the
   Reddit post (`docs/ALPHA.md` §4).

## 6. Definition of done

Live at https://forms.gle/v5PjSbbzqMCqbeU77. Checked items below were verified
by fetching the public view page and reading its embedded form data (an
unauthenticated `curl`, same as a tester's first visit); everything checkable
from outside matched the spec exactly.

- [x] All 6 questions built, in the order and wording in §3.
- [x] "Collect email addresses" left at **Do not collect**: confirmed no
      auto-injected email field; email is only asked via Q6, and it's the
      optional one (required flags on the wire: Q1-4 required, Q5-6 not).
- [x] No file-upload question anywhere in the form.
- [x] The **public send link** is pasted into `shared/support.js` →
      `Support.BUG_REPORT_URL`.
- [x] No sign-in wall on an anonymous fetch of the view page.
- [ ] **Manual fix needed:** the live form's confirmation message still has
      the old em-dash wording from an earlier draft of this doc. I can't edit
      it myself (it needs your Google login), so open the form in the Forms
      editor → Settings → Presentation → Confirmation message, and replace it
      with the §2 text above.
- [ ] "Limit to 1 response" OFF; "Edit after submit" ON. These are
      Settings-panel toggles, not visible from the public page's data, so
      they're on you to eyeball once in the Forms editor.
- [ ] Response destination is a new Sheet, with a **Status** column added.
      Same reason, can't be checked from outside.
- [ ] One real end-to-end test submission (not just loading the page); worth
      doing once yourself to see a row land in the Sheet.
