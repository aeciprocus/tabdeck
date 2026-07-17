# Manual test checklists

Automated coverage lives in `tests/` (`npm test`): session-state atomicity and
migration, schedule/emergency-unlock debt mechanics, url matching, full-graph
import smoke. What follows is the manual, in-Chrome verification each release
needs — these flows cross the extension/Anki/GUI boundary that unit tests
can't reach.

## v2.5 — session-state consolidation (Phase 1b)

Reload the unpacked extension with Anki + AnkiConnect running, then:

1. **Migration**: after reload, run a Focus session; everything behaves as
   before (the first `getSession()` migrates legacy keys — check the service
   worker console for `SESSION-STATE: migrated legacy keys → sessionState doc.`
   exactly once).
2. **Start/stop**: popup Start with Focus mode → session engages with correct
   quota; Stop works outside a schedule block; popup status text stays live.
3. **Quota + break**: answer through the quota → chime plays, overlay drops,
   break timer arms, next session engages after the break.
4. **Emergency Unlock**: skip mid-session → next session runs at 2× quota and
   the skip button is disabled until it's completed (debt mechanics).
5. **Pause button**: works ONCE per session (now message-brokered): hides the
   overlay 15s, survives a tab switch mid-pause, button shows "15s used"
   after; a second session gets the pause back.
6. **Blacklist gate**: visiting a blacklisted site triggers the review
   session; completing it unlocks that pattern for its configured duration.
7. **Undo**: Ctrl+Z mid-lockdown returns the previous card and gives the
   quota point back.
8. **Popup counter**: daily reviewed-card counter still increments.

If a session ever wedges: MV3 kills+restarts the worker routinely — the
1-minute schedule heartbeat plus lazy migration must recover the session
within a minute. A wedge that survives longer than that is a bug in the
session-state machine; capture the worker console before restarting anything.

## Phase 2 (renderer) — deck compatibility matrix (to fill in)

Side-by-side against Anki desktop, per deck class:

| Deck class | What to compare |
|---|---|
| AnKing-style (one-by-one, hints) | reveal order, hint toggles, styling |
| Image-heavy | every image renders, correct sizing |
| Audio-heavy | [anki:play] buttons, autoplay, R replay, answer cutoff |
| Cloze (incl. type-in-cloze) | cloze number, typed-answer diff |
| Math (KaTeX/MathJax delimiters) | rendering parity |
| JS templates (Persistence pattern) | front→back state, no console errors |
