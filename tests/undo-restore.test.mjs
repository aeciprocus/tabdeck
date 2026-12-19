// Ctrl+Z must put the RESTORED card on screen, immediately.
//
// Reported bug: "control z doesn't go back — it keeps the new card but then
// inserts the old card next." Three independent causes:
//
//   1. undoViaGui's landing poll took "current card != what was on screen" as
//      its signal. Mid-advance the queue is empty, so the reference was null,
//      the very first poll compared against null and "succeeded" instantly,
//      and the re-fetch grabbed the card Anki was STILL showing (the new one).
//   2. fetchAndShowCard dropped silently whenever any fetch was in flight, so
//      the post-undo refresh could evaporate with the same visible result.
//   3. The one that survived fixing 1+2 (verified live on Anki 25.09): while
//      Anki's window is unfocused — always, during extension use — its
//      reviewer never repaints after an undo. The collection rolls back but
//      guiCurrentCard keeps reporting the pre-undo card forever, so ANY
//      widget-only landing poll times out. undoViaGui now verifies the undo
//      via the revlog (getReviewsOfCards) and rebuilds the reviewer with
//      guiDeckReview.
//
// Also pinned here: guiUndo must never overlap a settling guiAnswerCard (that
// overlap is what crashes Anki — see mirror.js), and an undo that verifiably
// did NOT remove the review (Ctrl+Z consumed some other op) must not refund a
// quota point.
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
//
// `unfocusedReviewer: true` models the real 25.09 background-window behavior:
// guiUndo rolls the COLLECTION back (revlog row removed, backend queue
// restored) but the widget — what guiCurrentCard reports — never repaints on
// its own; only guiDeckReview rebuilds it from the backend queue.
// `undoSwallowed: true` models Ctrl+Z consuming some other undoable op: the
// review row never leaves the revlog and nothing is restored.
function setup({ showing = 2, settlePolls = 2, unfocusedReviewer = false, undoSwallowed = false } = {}) {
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

    // Collection model, separate from the widget: the revlog rows per card,
    // the backend queue's top card, and how many revlog probes an undo takes
    // to settle collection-side.
    const revlog = new Map(); // cardId -> [{id: epoch-ms}]
    let backendTop = showing;
    let undoSettleProbes = 0, undoRemoves = null;

    const handlers = {
        guiAnswerCard: async () => {
            order.push('answer');
            inFlightAnswer = true;
            // Backend commits the review row, then the widget changes later.
            (revlog.get(reviewer.showing) ?? revlog.set(reviewer.showing, []).get(reviewer.showing))
                .push({ id: Date.now() });
            backendTop = reviewer.showing + 10;
            reviewer.pending = reviewer.showing + 10;
            reviewer.pollsLeft = settlePolls;
            setTimeout(() => { inFlightAnswer = false; }, 0);
            return true;
        },
        guiUndo: async () => {
            order.push('undo');
            if (inFlightAnswer) overlapped = true;
            if (!undoSwallowed) {
                if (!unfocusedReviewer) {
                    // Focused Anki repaints the widget on its own.
                    reviewer.pending = undoTarget;
                    reviewer.pollsLeft = settlePolls;
                }
                // The collection op settles after a few probes either way.
                undoRemoves = undoTarget;
                undoSettleProbes = settlePolls;
            }
            return true;
        },
        getReviewsOfCards: async ({ cards }) => {
            if (undoRemoves != null && undoSettleProbes-- <= 0) {
                (revlog.get(undoRemoves) || []).pop();
                backendTop = undoRemoves;
                undoRemoves = null;
            }
            const out = {};
            for (const c of cards) out[String(c)] = [...(revlog.get(c) || [])];
            return out;
        },
        guiDeckReview: async () => {
            order.push('deckReview');
            // Rebuilds the widget from the backend queue.
            reviewer.showing = backendTop;
            reviewer.pending = null;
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
        // A rating made before the test starts: its revlog row plus the
        // extension's own record of it (undo acts only on those).
        rated: (id) => {
            const at = Date.now();
            (revlog.get(id) ?? revlog.set(id, []).get(id)).push({ id: at });
            boot.store.answerLog = [...(boot.store.answerLog || []), { cardId: id, at }];
        },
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

test('undo lands even when the reviewer never repaints (unfocused Anki 25.09)', async () => {
    const w = setup({ showing: 1, unfocusedReviewer: true });

    await answerCard(3, 1);                    // rate card 1 -> card 11 shows
    assert.equal(w.store.cardQueue[0]?.cardId, 11);

    w.setUndoTarget(1);
    await undoLastAnswer();

    assert.equal(w.store.cardQueue[0]?.cardId, 1,
        'restored card must come from the rebuilt reviewer, not the frozen widget');
    assert.equal(w.shownCards().at(-1), 1);
    assert.equal(w.store.sessionState.lockdownCardsCompleted, 3, 'quota point refunded');
    const undoAt = w.order.indexOf('undo');
    const rebuildAt = w.order.indexOf('deckReview');
    assert.ok(rebuildAt > undoAt, 'reviewer was rebuilt, after the undo settled');
});

test('undo mid-advance (queue empty) still waits for the undo to land', async () => {
    // The regression window: rated, next card not fetched yet, so cardQueue is
    // empty and there is no "what was on screen" reference. A null reference
    // used to satisfy the landing poll on its first try.
    const w = setup({ showing: 5 });
    w.store.cardQueue = [];                    // mid-advance
    w.reviewer.showing = 15;                   // Anki already moved on
    w.setUndoTarget(5);
    w.rated(5);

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
    w.rated(3);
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

// NOTE: runs LAST on purpose. It deliberately leaves the module-level
// recentAnswer set (asserted above: the answer stays undoable), and that
// retained state would otherwise leak into a later test's premise.
test('an undo that verifiably did not remove the review refunds nothing', async () => {
    // Ctrl+Z consumed some other undoable op (e.g. a note edit): guiUndo
    // "succeeds" but the review row never leaves the revlog. The quota must
    // not be refunded and the reviewer must not be torn down.
    const w = setup({ showing: 1, unfocusedReviewer: true, undoSwallowed: true });

    await answerCard(3, 1);                    // quota 3 -> 4, card 11 shows
    await undoLastAnswer();

    assert.equal(w.store.sessionState.lockdownCardsCompleted, 4, 'no quota refund');
    assert.equal(w.order.includes('deckReview'), false, 'no reviewer rebuild');
    assert.equal(w.shownCards().at(-1), 11, 'screen keeps the current card');
    assert.ok(w.store.lastAnswer, 'the answer stays undoable for a later Ctrl+Z');
});

test('undo with no rating of our own never reaches Anki', async () => {
    // Anki's undo also rolls back note edits and deletions made in Anki
    // itself. With nothing rated here, Ctrl+Z on a page must not send one.
    const w = setup({ showing: 9 });
    delete w.store.answerLog;
    delete w.store.lastAnswer;
    const before = w.order.filter(x => x === 'undo').length;
    await undoLastAnswer();
    assert.equal(w.order.filter(x => x === 'undo').length, before, 'guiUndo was sent blind');
});

test('two ratings can be undone, a third undo is ignored', async () => {
    const w = setup({ showing: 1 });
    w.rated(1); w.rated(2);
    const count = () => w.order.filter(x => x === 'undo').length;
    const start = count();
    w.setUndoTarget(2); await undoLastAnswer();
    w.setUndoTarget(1); await undoLastAnswer();
    assert.equal(count() - start, 2);
    await undoLastAnswer();
    assert.equal(count() - start, 2, 'third undo had nothing of ours left to take back');
});
