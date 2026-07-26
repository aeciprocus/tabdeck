// background/anki/mirror.js — the GUI choreography for Mirror Mode.
// Everything that touches Anki's *reviewer window* (guiDeckReview /
// guiCurrentCard / guiAnswerCard / guiUndo) lives here, so the timing rules —
// what to poll, how long to wait — are encoded once.
import { invokeAnkiConnect } from './invoke.js';

// Quiet due-check: does `deckName` (or any of its subdecks) have anything the
// scheduler is willing to serve right now? Uses getDeckStats — the same
// daily-limit-capped counts the deck list shows — so it NEVER touches the Anki
// GUI. This is what lets us poll "is the user finished for the day?" without
// yanking the Anki window into review mode every minute.
// Returns: true / false, or null when Anki is unreachable (unknown).
export async function deckHasAnythingDue(deckName) {
    if (!deckName) return null;
    const allNames = await invokeAnkiConnect('deckNames');
    if (!allNames) return null;
    // getDeckStats returns *direct* counts, so roll subdecks up into the parent.
    const family = allNames.filter(n => n === deckName || n.startsWith(deckName + '::'));
    if (family.length === 0) return null;
    const stats = await invokeAnkiConnect('getDeckStats', { decks: family });
    if (!stats) return null;
    let total = 0;
    for (const s of Object.values(stats)) {
        total += (s.new_count || 0) + (s.learn_count || 0) + (s.review_count || 0);
    }
    return total > 0;
}

// Flip Anki's GUI into review mode for `deckName`. Result-or-null contract.
export async function forceDeckReview(deckName) {
    return invokeAnkiConnect('guiDeckReview', { name: deckName });
}

// How many opening polls may reject `excludeCardId` before we accept it. Anki
// can legitimately re-serve the SAME card immediately (pressing Again on the
// last card in learning), so the exclusion has to be a brief grace period and
// not a hard filter — otherwise that case would poll out and read as
// "deck finished", ending the session early.
// 6 polls ≈ 900ms at the 150ms interval. The old 4 (~600ms) was too tight for
// collections whose answer op commits slowly (heavy add-on after_answer hooks,
// AnkiHub): the reviewer genuinely hadn't advanced yet, the stale card was
// accepted, and the user saw the card they'd just rated come straight back.
// Costs nothing when Anki advances promptly — the loop exits on first change.
const STALE_CARD_TRIES = 6;

// Ask Anki what card its reviewer is showing, polling until it actually has
// one. Replaces the old fixed 300ms sleep after guiDeckReview: on a slow
// machine or big collection the reviewer can take longer than any fixed wait
// to render, and a too-early null here used to read as "deck finished".
// Bounded: ~1.5s worst case, returns as soon as a card appears.
//
// Polls BEFORE sleeping. The old order paid a guaranteed 150ms on every single
// card even though Anki has almost always advanced by the time guiAnswerCard
// has returned. `excludeCardId` is what makes the immediate first poll safe:
// pass the card just answered and a not-yet-advanced reviewer is detected and
// retried instead of re-rendering the card the user already rated.
export async function getCurrentCardAfterReview(tries = 10, intervalMs = 150, excludeCardId = null) {
    let stale = null;
    for (let i = 0; i < tries; i++) {
        if (i > 0) await new Promise(r => setTimeout(r, intervalMs));
        const card = await invokeAnkiConnect('guiCurrentCard');
        if (card && card.cardId) {
            if (card.cardId !== excludeCardId || i >= STALE_CARD_TRIES) return card;
            stale = card; // reviewer hasn't advanced yet — give it a beat
        }
    }
    return stale;
}

// Is `cardDeck` the deck we're reviewing, or one of its subdecks?
function deckMatches(cardDeck, deckName) {
    return !!cardDeck && (cardDeck === deckName || cardDeck.startsWith(deckName + '::'));
}

// Get the card the reviewer should show next, forcing review mode only when it
// isn't already showing one.
//
// Asking guiCurrentCard FIRST is not just an optimisation — it is what keeps
// Anki from crashing. guiAnswerCard/guiUndo return as soon as Anki *starts* the
// operation; the collection op finishes on a background thread and its callback
// (reviewer.after_answer) then does `self.card.load()`. guiDeckReview goes
// through moveToState('overview'), and leaving the review state runs
// Reviewer.cleanup(), which sets reviewer.card = None. Calling guiDeckReview
// while an answer is still in flight therefore hands that callback a None card:
//   AttributeError: 'NoneType' object has no attribute 'load'
// A card already being on screen means the reviewer is alive and no teardown is
// needed, so we poll it forward instead.
export async function getOrStartReview(deckName, excludeCardId = null) {
    let card = await invokeAnkiConnect('guiCurrentCard');

    // Reviewer is up but still on the card we just answered/undid: wait for it
    // to advance on its own rather than forcing a state change underneath it.
    if (card && card.cardId && card.cardId === excludeCardId) {
        card = await getCurrentCardAfterReview(10, 150, excludeCardId);
    }
    if (card && card.cardId && deckMatches(card.deckName, deckName)) return card;

    // No card (or the wrong deck) — safe to move Anki into review mode. A null
    // guiCurrentCard also means any pending answer op has already landed.
    if (!(await forceDeckReview(deckName))) return null;
    return getCurrentCardAfterReview(10, 150, excludeCardId);
}

// Lightweight pre-flight: returns true iff Anki currently has a card to show
// for `deckName`. The quiet stats check runs first so a finished deck never
// touches the GUI; only when something appears servable do we do the
// guiDeckReview + guiCurrentCard handshake (which respects daily limits and
// learn-ahead exactly like a real session would).
export async function deckHasCardReady(deckName) {
    const anythingDue = await deckHasAnythingDue(deckName);
    if (anythingDue !== true) return false; // false = deck done, null = Anki unreachable

    const reviewStarted = await forceDeckReview(deckName);
    if (!reviewStarted) return false;
    const card = await getCurrentCardAfterReview();
    return !!card;
}

// Fetch the note's tags + id for a card. guiCurrentCard doesn't include them,
// so we chain cardsToNotes → notesInfo. Best-effort: on failure the card just
// renders without tags (and without in-place editing).
export async function fetchNoteMeta(cardId) {
    let tags = [];
    let noteId = null;
    try {
        const noteIds = await invokeAnkiConnect('cardsToNotes', { cards: [cardId] });
        if (noteIds && noteIds.length) {
            noteId = noteIds[0];
            const notes = await invokeAnkiConnect('notesInfo', { notes: noteIds });
            tags = notes?.[0]?.tags || [];
        }
    } catch (e) {
        console.warn('MIRROR: tag fetch failed:', e);
    }
    return { noteId, tags };
}

// Answer the current card in Anki's GUI. In Anki's reviewer you can't rate a
// card until you see the back, so if the direct answer fails we try to
// "Show Answer" first, then answer again. Returns true on success.
export async function answerViaGui(ease) {
    let result = await invokeAnkiConnect('guiAnswerCard', { ease: ease });

    if (result !== true) {
        console.log("MIRROR: Direct answer failed. Attempting 'guiShowAnswer' first...");
        const showResult = await invokeAnkiConnect('guiShowAnswer');
        if (showResult === true) {
            // Brief settle: Anki's reviewer needs a beat between showing the
            // answer and accepting a rating for it.
            await new Promise(r => setTimeout(r, 150));
            result = await invokeAnkiConnect('guiAnswerCard', { ease: ease });
        }
    }
    return result === true;
}

// Undo the last review. Anki performs the undo asynchronously, so guiUndo
// returning true only means "undo started" — poll guiCurrentCard until the
// card on screen actually changes (bounded) before the caller re-fetches.
// Re-fetching immediately used to grab the same still-current card, which
// made Ctrl+Z look like it did nothing. Returns false when there was nothing
// to undo.
export async function undoViaGui(beforeCardId, expectedCardId = null) {
    const result = await invokeAnkiConnect('guiUndo');
    if (!result) {
        console.warn("MIRROR: guiUndo returned no result (nothing to undo?)");
        return false;
    }
    // Poll before sleeping — a fast undo lands well inside the old 150ms that
    // every Ctrl+Z used to pay before the first check.
    //
    // `expectedCardId` (the card being restored) is the DEFINITIVE signal and
    // is preferred whenever the caller knows it. `beforeCardId` (what was on
    // screen) is the fallback "it changed" test. When BOTH are unknown we
    // cannot recognise the landing at all, so we wait out the budget instead
    // of returning immediately — an early return here re-fetches the card
    // Anki is still showing, the caller renders it as if nothing happened,
    // and the restored card only surfaces on some later fetch. That was the
    // "Ctrl+Z keeps the new card, then inserts the old one next" bug.
    for (let i = 0; i < 10; i++) {
        const cur = await invokeAnkiConnect('guiCurrentCard');
        const landed = cur && cur.cardId && (
            expectedCardId != null
                ? cur.cardId === expectedCardId
                : (beforeCardId != null && cur.cardId !== beforeCardId));
        if (landed) return true;
        await new Promise(r => setTimeout(r, 150));
    }
    return true;
}

// Push finished reviews back to AnkiWeb.
export async function syncCollection() {
    return invokeAnkiConnect('sync');
}
