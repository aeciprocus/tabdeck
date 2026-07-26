// Ctrl+Z must put the RESTORED card on screen, immediately.
//
// Reported bug: "control z doesn't go back — it keeps the new card but then
// inserts the old card next." Two independent causes, both introduced when
// the queue started being emptied the moment a rating lands:
//
//   1. undoViaGui's landing poll took "current card != what was on screen" as
//      its signal. Mid-advance the queue is empty, so the reference was null,
//      the very first poll compared against null and "succeeded" instantly,
//      and the re-fetch grabbed the card Anki was STILL showing (the new one).
//      Anki's undo then landed and the restored card surfaced on some later
//      fetch — exactly "keeps the new card, inserts the old one next".
//   2. fetchAndShowCard dropped silently whenever any fetch was in flight, so
//      the post-undo refresh could evaporate with the same visible result.
//
// Also pinned here: guiUndo must never overlap a settling guiAnswerCard (that
// overlap is what crashes Anki — see mirror.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { installChromeStub } from './chrome-stub.mjs';

installChromeStub();
const { answerCard, undoLastAnswer, fetchAndShowCard } =
    await import('../background/session.js');

const focusSession = (over = {}) => ({
    v: 1, isTimerRunning: true, lockdownActive: true,
    lockdownCardsCompleted: 3, lockdownTotalCards: 15, lockedTabId: 1,
    lockdownDebt: false, lockdownPauseUsed: false, lockdownPauseUntil: 0,
    blacklistActiveSession: null, scheduleEngaged: false, scheduleEmergencyUntil: 0,
    ...over,
});

const CARD = (id) => ({
    cardId: id, deckName: 'D', question: 'q', answer: 'a',
    css: '', fieldOrder: 0, nextReviews: [], fields: {},
});

// A scriptable stand-in for Anki's reviewer. `showing` is what guiCurrentCard
// reports; answering/undoing changes it only after `settleMs` of polling, the
// way Anki's async collection ops actually behave.
function setup({ showing = 2, settlePolls = 2 } = {}) {
    const boot = installChromeStub();
    const tab = { id: 1, url: 'https://example.com/', status: 'complete', active: true };
    boot.chrome.tabs.get = async (id) => {
        if (id !== 1) throw new Error('no such tab');
        return tab;
    };
    boot.chrome.tabs.query = async () => [tab];
    const sent = [];
    boot.chrome.tabs.sendMessage = async (tabId, msg) => { sent.push({ tabId, msg }); };

    boot.store.selectedDeck = 'D';
    boot.store.sessionState = focusSession();
    boot.store.cardQueue = [CARD(showing)];

    const reviewer = { showing, pending: null, pollsLeft: 0 };
    const order = [];
    let inFlightAnswer = false, overlapped = false;

    const handlers = {
        guiAnswerCard: async () => {
            order.push('answer');
            inFlightAnswer = true;
            // Anki commits on a background thread; the card changes later.
            reviewer.pending = reviewer.showing + 10;
            reviewer.pollsLeft = settlePolls;
            setTimeout(() => { inFlightAnswer = false; }, 0);
            return true;
        },
        guiUndo: async () => {
            order.push('undo');
            if (inFlightAnswer) overlapped = true;
            reviewer.pending = undoTarget;
            reviewer.pollsLeft = settlePolls;
            return true;
        },
        guiCurrentCard: async () => {
            if (reviewer.pending !== null) {
                if (reviewer.pollsLeft > 0) reviewer.pollsLeft--;
                else { reviewer.showing = reviewer.pending; reviewer.pending = null; }
            }
            return CARD(reviewer.showing);
        },
        cardsToNotes: async () => [70],
        notesInfo: async () => [{ noteId: 70, tags: [] }],
    };
    let undoTarget = showing;

    globalThis.AnkiClient = {
        invoke: async (action, params) => (handlers[action] ? handlers[action](params) : null),
        noteResult: () => {},
    };
    return {
        ...boot, sent, order, reviewer, handlers,
        setUndoTarget: (id) => { undoTarget = id; },
        get overlapped() { return overlapped; },
        shownCards: () => sent.filter(s => s.msg.type === 'SHOW_CARD').map(s => s.msg.card.cardId),
    };
}

test('undo after the next card rendered restores the previous card on screen', async () => {
    const w = setup({ showing: 1 });

    await answerCard(3, 1);                    // rate card 1 -> card 11 shows
    assert.equal(w.store.cardQueue[0]?.cardId, 11);

    w.setUndoTarget(1);                        // undo brings card 1 back
    await undoLastAnswer();

    assert.equal(w.store.cardQueue[0]?.cardId, 1, 'restored card is the current card');
    assert.equal(w.shownCards().at(-1), 1, 'restored card was pushed to the tab');
    assert.equal(w.store.sessionState.lockdownCardsCompleted, 3, 'quota point refunded');
});

test('undo mid-advance (queue empty) still waits for the undo to land', async () => {
    // The regression window: rated, next card not fetched yet, so cardQueue is
    // empty and there is no "what was on screen" reference. A null reference
    // used to satisfy the landing poll on its first try.
    const w = setup({ showing: 5 });
    w.store.cardQueue = [];                    // mid-advance
    w.reviewer.showing = 15;                   // Anki already moved on
    w.setUndoTarget(5);

    await undoLastAnswer();

    assert.equal(w.store.cardQueue[0]?.cardId, 5,
        'must render the RESTORED card, not the one Anki was still showing');
    assert.equal(w.shownCards().at(-1), 5);
});

test('a fetch already in flight cannot swallow the post-undo refresh', async () => {
    const w = setup({ showing: 7 });
    // Park the poller's fetch inside the note-meta hop so the fetch lock is
    // provably held when the undo arrives.
    let markEntered, releaseMeta;
    const entered = new Promise(r => { markEntered = r; });
    const passThrough = w.handlers.cardsToNotes;
    w.handlers.cardsToNotes = () => new Promise(resolve => {
        w.handlers.cardsToNotes = passThrough;   // park only the FIRST call
        markEntered();
        releaseMeta = () => resolve([70]);
    });

    const poller = fetchAndShowCard();          // occupies the fetch lock
    await entered;

    w.setUndoTarget(3);
    const undo = undoLastAnswer();              // must queue, not drop
    releaseMeta();
    await Promise.all([poller, undo]);

    assert.equal(w.store.cardQueue[0]?.cardId, 3, 'undo still rendered its result');
    assert.equal(w.shownCards().at(-1), 3);
});

test('undo never overlaps a settling answer op', async () => {
    const w = setup({ showing: 4 });
    w.setUndoTarget(4);

    const answering = answerCard(3, 4);
    const undoing = undoLastAnswer();           // fired immediately after
    await Promise.all([answering, undoing]);

    assert.equal(w.overlapped, false, 'guiUndo ran while guiAnswerCard was in flight');
    assert.deepEqual(w.order.slice(0, 2), ['answer', 'undo'],
        'reviewer mutations ran in order, one at a time');
});
