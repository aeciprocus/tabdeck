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

// Ask Anki what card its reviewer is showing, polling until it actually has
// one. Replaces the old fixed 300ms sleep after guiDeckReview: on a slow
// machine or big collection the reviewer can take longer than any fixed wait
// to render, and a too-early null here used to read as "deck finished".
// Bounded: ~1.5s worst case, returns as soon as a card appears.
export async function getCurrentCardAfterReview(tries = 10, intervalMs = 150) {
    for (let i = 0; i < tries; i++) {
        await new Promise(r => setTimeout(r, intervalMs));
        const card = await invokeAnkiConnect('guiCurrentCard');
        if (card && card.cardId) return card;
    }
    return null;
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
export async function undoViaGui(beforeCardId) {
    const result = await invokeAnkiConnect('guiUndo');
    if (!result) {
        console.warn("MIRROR: guiUndo returned no result (nothing to undo?)");
        return false;
    }
    for (let i = 0; i < 10; i++) {
        await new Promise(r => setTimeout(r, 150));
        const cur = await invokeAnkiConnect('guiCurrentCard');
        if (cur && cur.cardId && cur.cardId !== beforeCardId) break;
    }
    return true;
}

// Push finished reviews back to AnkiWeb.
export async function syncCollection() {
    return invokeAnkiConnect('sync');
}
