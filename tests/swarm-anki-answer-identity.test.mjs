// tests/swarm-anki-answer-identity.test.mjs
//
// A rating must land on the card the user was looking at — never on whatever
// Anki's reviewer happens to hold at that moment.
//
// These run the REAL transport (background/anki/client.js) against a fetch
// mock that simulates AnkiConnect's reviewer. The simulator follows the
// AnkiConnect source (plugin/__init__.py, tag 24.7.25.0), read while writing
// this file:
//   guiCurrentCard  raises 'Gui review is not currently active.' unless
//                   reviewer.card is set and mw.state == 'review'
//   guiShowAnswer   returns True whenever review is active (no card argument)
//   guiAnswerCard   returns False unless reviewer.state == 'answer' and
//                   1 <= ease <= button count; takes NO card id — it rates
//                   reviewer.card, whichever card that is
//   guiDeckReview   True iff the deck exists
// Modelled, NOT verified live: while an answer op is in flight the reviewer
// keeps the rated card (state 'answer') and flips to the next card's question
// only when the op completes (`holdAdvance` + finishPendingAnswer(), so the
// test decides when — no wall-clock races). mirror.js documents the same
// thing ("guiAnswerCard returns as soon as Anki *starts* the operation").
import test from 'node:test';
import assert from 'node:assert/strict';
import { installChromeStub } from './chrome-stub.mjs';

installChromeStub();
const { answerCard, fetchAndShowCard } = await import('../background/session.js');
const { autoplayCardAudio } = await import('../background/audio.js');

function makeCard(id, deck = 'D') {
    return {
        cardId: id, deckName: deck, question: `q${id}`, answer: `a${id}`, css: '',
        fieldOrder: 0, fields: { Front: { value: `q${id}`, order: 0 } },
        buttons: [1, 2, 3, 4], nextReviews: ['<1m', '<10m', '1d', '4d'],
        modelName: 'Basic', template: 'Card 1',
    };
}

function makeAnki({ cardIds, deck = 'D', holdAdvance = false }) {
    const a = {
        windowState: 'deckBrowser',
        card: null,
        side: 'question',
        queue: cardIds.map(id => makeCard(id, deck)),
        revlog: [],                    // { cardId, ease, via: 'api' | 'desktop' }
        calls: [],
    };
    const active = () => a.card !== null && a.windowState === 'review';
    const serveNext = () => {
        a.card = a.queue[0] || null;
        a.side = 'question';
        if (!a.card) a.windowState = 'overview';
    };
    const rate = (ease, via) => {
        const rated = a.card;
        a.revlog.push({ cardId: rated.cardId, ease, via });
        a.queue = a.queue.filter(c => c !== rated);
        if (ease === 1) a.queue.push(rated);   // Again: comes back in this session
        if (holdAdvance && via === 'api') a.pending = true;
        else serveNext();
    };
    // Anki's background answer op completes: the reviewer shows the next card.
    a.finishPendingAnswer = () => { if (a.pending) { a.pending = false; serveNext(); } };
    // The user rating the current card inside Anki's own window.
    a.desktopAnswer = (ease) => { a.side = 'answer'; rate(ease, 'desktop'); };

    const actions = {
        version: () => 6,
        deckNames: () => [deck],
        guiCurrentCard: () => {
            if (!active()) throw new Error('Gui review is not currently active.');
            return { ...a.card };
        },
        guiDeckReview: ({ name }) => {
            if (name !== deck) return false;
            a.windowState = 'review';
            serveNext();
            return true;
        },
        guiShowAnswer: () => {
            if (!active()) return false;
            a.side = 'answer';
            return true;
        },
        guiAnswerCard: ({ ease }) => {
            if (!active()) return false;
            if (a.side !== 'answer') return false;
            if (ease <= 0 || ease > 4) return false;
            rate(ease, 'api');
            return true;
        },
        cardsToNotes: ({ cards }) => cards.map(c => c + 5000),
        notesInfo: ({ notes }) => notes.map(n => ({ noteId: n, tags: [] })),
        retrieveMediaFile: () => 'AAAA',
    };
    a.fetch = async (_url, init) => {
        const { action, params } = JSON.parse(init.body);
        a.calls.push(action);
        let body;
        try {
            if (!actions[action]) throw new Error('unsupported action');
            body = { result: actions[action](params || {}), error: null };
        } catch (e) {
            body = { result: null, error: e.message };
        }
        return { status: 200, json: async () => body };
    };
    return a;
}

// One reviewable tab, a Focus session mid-quota, the simulated Anki behind
// the real client.
function world(ankiOpts) {
    const boot = installChromeStub();
    const tab = { id: 1, url: 'https://example.com/', status: 'complete', active: true };
    boot.chrome.tabs.get = async (id) => {
        if (id !== 1) throw new Error('no such tab');
        return tab;
    };
    boot.chrome.tabs.query = async () => [tab];
    const sent = [];
    boot.chrome.tabs.sendMessage = async (tabId, msg) => { sent.push(msg); };
    const runtimeSent = [];
    boot.chrome.runtime.sendMessage = (msg) => { runtimeSent.push(msg); };

    boot.store.selectedDeck = 'D';
    boot.store.ankiState = { state: 'CONNECTED' };
    boot.store.sessionState = {
        v: 1, isTimerRunning: true, lockdownActive: true,
        lockdownCardsCompleted: 0, lockdownTotalCards: 50, lockedTabId: 1,
        lockdownDebt: false, lockdownPauseUsed: false, lockdownPauseUntil: 0,
        blacklistActiveSession: null, scheduleEngaged: false, scheduleEmergencyUntil: 0,
    };
    boot.store.cardQueue = [];

    const anki = makeAnki(ankiOpts);
    globalThis.fetch = anki.fetch;
    const shown = () => sent.filter(m => m.type === 'SHOW_CARD').map(m => m.card.cardId);
    return { ...boot, anki, sent, runtimeSent, shown };
}

test('control: a normal answer rates the displayed card once and advances', async () => {
    const w = world({ cardIds: [101, 102, 103] });

    await fetchAndShowCard();
    assert.equal(w.store.cardQueue[0]?.cardId, 101, 'first card displayed');

    await answerCard(3, 101);

    assert.deepEqual(w.anki.revlog, [{ cardId: 101, ease: 3, via: 'api' }]);
    assert.equal(w.store.cardQueue[0]?.cardId, 102, 'next card displayed');
    assert.equal(w.store.sessionState.lockdownCardsCompleted, 1);
});

// The user has card 201 on the page, then rates it in Anki's own window (or
// anything else moves the reviewer: a second device's sync, another
// AnkiConnect client, switching decks). Anki now shows 202, question side.
// Pressing "Good" on the stale overlay card must NOT rate 202.
test('BUG: answering after Anki moved on must not blind-rate the card Anki shows now', async () => {
    const w = world({ cardIds: [201, 202, 203] });

    await fetchAndShowCard();
    assert.equal(w.store.cardQueue[0]?.cardId, 201, 'overlay shows 201');

    w.anki.desktopAnswer(3);
    assert.equal(w.anki.card.cardId, 202, 'Anki reviewer is on 202 now');

    await answerCard(3, 201);

    const blind = w.anki.revlog.filter(r => r.via === 'api' && r.cardId !== 201);
    assert.deepEqual(blind, [],
        'the extension rated a card the user never saw (answerViaGui falls back to ' +
        'guiShowAnswer + guiAnswerCard without checking which card the reviewer holds)');
});

// Same root cause, reached without the user touching Anki: Anki's answer op
// takes longer than the ~900 ms stale-card grace (STALE_CARD_TRIES), so the
// just-rated card is accepted as "the next card" and re-displayed. By the time
// the user rates it again, the reviewer has moved to 302.
test('BUG: slow answer op → rated card re-served → second rating lands on an unseen card', async () => {
    const w = world({ cardIds: [301, 302, 303], holdAdvance: true });

    await fetchAndShowCard();
    assert.equal(w.store.cardQueue[0]?.cardId, 301);

    await answerCard(3, 301);
    // Precondition of the scenario (documented behaviour of the grace poll).
    assert.equal(w.store.cardQueue[0]?.cardId, 301,
        'scenario precondition: the stale card was accepted and re-displayed');

    w.anki.finishPendingAnswer();                    // Anki finishes; reviewer → 302
    assert.equal(w.anki.card.cardId, 302);
    const shownBefore = new Set(w.shown());          // what the user has seen so far

    await answerCard(3, 301);                        // user rates what they see: 301

    const unseen = w.anki.revlog.filter(r => !shownBefore.has(r.cardId));
    assert.deepEqual(unseen, [], 'a card was rated before it was ever displayed');
});

// "Again" on a card whose answer side adds no new audio: the card comes back
// (immediately when it is the last one, or a minute later after cards with no
// audio). The autoplay dedupe key is still `${cardId}:question`, so the
// re-shown card is silent. Anki replays it.
test('BUG: a card re-shown after being answered autoplays its audio again', async () => {
    const w = world({ cardIds: [401] });

    await fetchAndShowCard();
    assert.equal(w.store.cardQueue[0]?.cardId, 401);
    await autoplayCardAudio(401, 'question', ['word.mp3']);
    const plays = () => w.runtimeSent.filter(m => m.type === 'PLAY_AUDIO').length;
    assert.equal(plays(), 1, 'first showing autoplays');

    await answerCard(1, 401);                        // Again → Anki re-serves 401
    assert.equal(w.store.cardQueue[0]?.cardId, 401, 'same card served again');
    assert.deepEqual(w.anki.revlog.map(r => r.cardId), [401]);

    await autoplayCardAudio(401, 'question', ['word.mp3']);
    assert.equal(plays(), 2, 'second showing of the card stayed silent');
});

// Live Anki (2026-12-18): guiAnswerCard on the question side returns false and
// the card stays, so the show-then-rate retry is right there. But a rating
// that reports failure after landing must not be retried onto the next card.
test('a "failed" rating that actually landed is not retried onto the next card', async () => {
    const { answerViaGui } = await import('../background/anki/mirror.js');
    const calls = [];
    let current = 1;
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
        const { action } = JSON.parse(init.body);
        calls.push(action);
        let result = null;
        if (action === 'guiCurrentCard') result = { cardId: current };
        else if (action === 'guiAnswerCard') { current = 2; result = null; } // landed, reported nothing
        else if (action === 'guiShowAnswer') result = true;
        return { status: 200, json: async () => ({ result, error: null }) };
    };
    try {
        assert.equal(await answerViaGui(3, 1), true);
        assert.equal(calls.filter(a => a === 'guiAnswerCard').length, 1);
        assert.ok(!calls.includes('guiShowAnswer'));
    } finally {
        globalThis.fetch = prevFetch;
    }
});
