// background/anki/mirror.js — the GUI choreography for Mirror Mode.
// Everything that touches Anki's *reviewer window* (guiDeckReview /
// guiCurrentCard / guiAnswerCard / guiUndo) lives here, so the timing rules —
// what to poll, how long to wait — are encoded once.
import { invokeAnkiConnect } from './invoke.js';

// Once a deck is confirmed to have nothing due, remember that for a while so
// pollers (Passive mode's timer, the blacklist gate's preflight, lockdown's
// recheck loop) stop paying a fresh AnkiConnect round trip on every single
// call once a deck is done for the day — that round trip is the freeze users
// see on every check, and (via forceDeckReview downstream) it's also what
// makes Anki's window keep flipping into review mode for nothing. Keyed by
// deck name; self-expires so a genuinely-reopened deck (day rollover, an
// unsuspended card, a day-learning card entering its serve window) is picked
// back up automatically without any explicit invalidation.
const CONFIRMED_EMPTY_COOLDOWN_MS = 10 * 60 * 1000;

async function readConfirmedEmpty(deckName) {
    const { deckConfirmedEmptyAt = {} } = await chrome.storage.local.get('deckConfirmedEmptyAt');
    const at = deckConfirmedEmptyAt[deckName];
    return typeof at === 'number' && (Date.now() - at) < CONFIRMED_EMPTY_COOLDOWN_MS;
}

async function writeConfirmedEmpty(deckName, empty) {
    const { deckConfirmedEmptyAt = {} } = await chrome.storage.local.get('deckConfirmedEmptyAt');
    if (empty) {
        deckConfirmedEmptyAt[deckName] = Date.now();
    } else if (deckConfirmedEmptyAt[deckName]) {
        delete deckConfirmedEmptyAt[deckName];
    } else {
        return; // nothing changed, skip the write
    }
    await chrome.storage.local.set({ deckConfirmedEmptyAt });
}

// Quiet due-check: does `deckName` (or any of its subdecks) have anything the
// scheduler is willing to serve right now? Uses getDeckStats — the same
// daily-limit-capped counts the deck list shows — so it NEVER touches the Anki
// GUI. This is what lets us poll "is the user finished for the day?" without
// yanking the Anki window into review mode every minute.
// Returns: true / false, or null when Anki is unreachable (unknown).
export async function deckHasAnythingDue(deckName) {
    if (!deckName) return null;
    if (await readConfirmedEmpty(deckName)) return false;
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
    const anythingDue = total > 0;
    await writeConfirmedEmpty(deckName, !anythingDue);
    return anythingDue;
}

// Flip Anki's GUI into review mode for `deckName`. Result-or-null contract.
// Anki rejects GUI calls while a collection operation (a sync, an import,
// another add-on's write) is running, and that usually clears within seconds.
// A failed start therefore means "busy", not "deck finished": callers check
// reviewStartFailed() before concluding there is nothing to study.
let lastReviewStartFailed = false;
export function reviewStartFailed() { return lastReviewStartFailed; }

export async function forceDeckReview(deckName, tries = 3, intervalMs = 500) {
    for (let i = 0; i < tries; i++) {
        if (i > 0) await new Promise(r => setTimeout(r, intervalMs));
        const ok = await invokeAnkiConnect('guiDeckReview', { name: deckName });
        if (ok) { lastReviewStartFailed = false; return ok; }
        // Unreachable is not "busy": retrying a dead port only adds delay.
        const { ankiState } = await chrome.storage.local.get('ankiState');
        if (ankiState && ankiState.state !== 'CONNECTED') break;
    }
    lastReviewStartFailed = true;
    return null;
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
    if (card && card.cardId && deckMatches(card.deckName, deckName)) {
        lastReviewStartFailed = false;
        return card;
    }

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

    // Ask what the reviewer is showing before forcing it: an unconditional
    // guiDeckReview tears the reviewer down, which crashes Anki if an answer
    // is still settling (see getOrStartReview).
    return !!(await getOrStartReview(deckName));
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
//
// guiAnswerCard and guiShowAnswer take no card id: they act on whatever card
// Anki's reviewer holds right now. If the reviewer has moved since the card
// was put on screen here (the user rated it in Anki's own window, another
// client answered, a sync changed the queue), rating would land on a card the
// user never saw. So ask Anki which card it holds first and refuse on any
// mismatch — including "can't tell" (Anki busy or not in review). A dropped
// rating costs the user one more click; a blind one corrupts their scheduling.
export async function answerViaGui(ease, expectedCardId = null) {
    if (expectedCardId != null) {
        const showing = await invokeAnkiConnect('guiCurrentCard');
        if (!showing || showing.cardId !== expectedCardId) {
            console.warn(`MIRROR: Not answering — expected card ${expectedCardId}, Anki shows ${showing?.cardId ?? 'none'}.`);
            return false;
        }
    }
    let result = await invokeAnkiConnect('guiAnswerCard', { ease: ease });

    if (result !== true) {
        // "Not true" is not the same as "not rated": a slow or timed-out
        // guiAnswerCard can have landed in Anki all the same. Retrying then
        // would flip and rate the NEXT card, which nobody has seen. So look
        // again first: if the reviewer has left the card, the rating took.
        if (expectedCardId != null) {
            const now = await invokeAnkiConnect('guiCurrentCard');
            if (now && now.cardId !== expectedCardId) {
                console.log('MIRROR: Answer reported failure but Anki has moved on — counting it as rated.');
                return true;
            }
            if (!now) {
                console.warn("MIRROR: Can't tell whether the answer landed — not retrying.");
                return false;
            }
        }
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

// Undo the last review. Two hard-won facts about Anki's undo (verified live
// against Anki 25.09 + AnkiConnect):
//
//   1. It is ASYNC — guiUndo returns as soon as mw.undo() is called; the
//      collection op (revlog row removed, study queue restored) settles on a
//      background thread afterwards.
//   2. While Anki's window is UNFOCUSED, the reviewer widget NEVER repaints
//      after an undo: the collection is correctly rolled back, but
//      reviewer.card — which is what guiCurrentCard reports and what
//      guiAnswerCard rates — keeps the pre-undo card until Anki regains
//      focus. During extension use Anki is always a background window, so
//      "poll guiCurrentCard until it changes" never lands. (Answering does
//      not have this problem: its own success callback advances the widget
//      regardless of focus. The asymmetry is Anki's, not ours.)
//
// The landing protocol is therefore two-phase:
//   Phase 1 — poll BOTH observables: the widget flipping to the restored
//   card (instant when Anki happens to be focused), and the answered card's
//   revlog row vanishing (the collection truth that works unfocused; needs
//   `expectedCardId` + `answeredAtMs`).
//   Phase 2 — if only the collection confirmed, rebuild the reviewer with
//   guiDeckReview so it re-serves from the restored queue. Only run after
//   the settle is confirmed or the full poll budget elapsed: tearing the
//   reviewer down mid-op is the crash documented at the top of this file.
//
// Returns false when the undo verifiably didn't happen: guiUndo reported
// nothing to undo, or the review row is STILL in the revlog after the budget
// (Ctrl+Z consumed some other undoable op, e.g. a note edit). The caller
// must then not refund a quota point or pretend a card came back.
export async function undoViaGui(beforeCardId, expectedCardId = null,
    { deckName = null, answeredAtMs = null } = {}) {
    const result = await invokeAnkiConnect('guiUndo');
    if (!result) {
        console.warn("MIRROR: guiUndo returned no result (nothing to undo?)");
        return false;
    }

    // Poll before sleeping — a fast landing (focused Anki) is well inside the
    // 150ms the old code slept before its first check. When neither signal is
    // recognisable (no expected card, nothing on screen) we wait out the
    // budget rather than return early — an early return re-fetches the card
    // Anki is still showing and Ctrl+Z looks like it did nothing.
    const canVerifyCollection = expectedCardId != null && answeredAtMs != null;
    let collectionSettled = false;
    let sawReviewStillPresent = false;
    for (let i = 0; i < 10; i++) {
        if (i > 0) await new Promise(r => setTimeout(r, 150));
        const cur = await invokeAnkiConnect('guiCurrentCard');
        const widgetLanded = cur && cur.cardId && (
            expectedCardId != null
                ? cur.cardId === expectedCardId
                : (beforeCardId != null && cur.cardId !== beforeCardId));
        if (widgetLanded) return true;
        if (canVerifyCollection) {
            const probe = await reviewRowProbe(expectedCardId, answeredAtMs);
            if (probe === 'gone') { collectionSettled = true; break; }
            if (probe === 'present') sawReviewStillPresent = true;
        }
    }

    if (!collectionSettled && sawReviewStillPresent) {
        console.warn("MIRROR: undo did not remove the review — Ctrl+Z hit some other op?");
        return false;
    }

    // Collection rolled back (or nothing was verifiable and the settle window
    // has elapsed) but the widget is stale — rebuild the reviewer so it
    // re-serves from the restored queue.
    if (deckName) {
        await forceDeckReview(deckName);
        await getCurrentCardAfterReview(10, 150, beforeCardId);
    }
    return true;
}

// Collection-truth probe for the undo landing: is the review made at
// ~answeredAtMs gone from the card's revlog? The 3s slack absorbs the gap
// between the op committing the row and answerViaGui returning. A row from a
// legitimately earlier rating of the same card inside the slack only delays
// phase 2 by the poll budget — it cannot corrupt the outcome. 'unknown'
// (Anki unreachable, or an AnkiConnect too old for getReviewsOfCards) keeps
// the caller on the wait-out-the-budget path instead of failing the undo.
async function reviewRowProbe(cardId, answeredAtMs) {
    const res = await invokeAnkiConnect('getReviewsOfCards', { cards: [cardId] });
    const rows = res?.[String(cardId)];
    if (!Array.isArray(rows)) return 'unknown';
    const cutoff = answeredAtMs - 3000;
    return rows.some(r => (r?.id || 0) >= cutoff) ? 'present' : 'gone';
}

// Push finished reviews back to AnkiWeb.
export async function syncCollection() {
    return invokeAnkiConnect('sync');
}
