// The answer → next-card pipeline must be fast WITHOUT ever re-serving or
// re-rating the wrong card. The reported bug: rating a card in a Focus
// session made the SAME card flash back before the next one appeared. Cause:
// answerCard broadcast the quota progress before replacing cardQueue, the v2
// shell re-pulls GET_CURRENT_CARD on that poke, and queue[0] was still the
// just-rated card (the shell's own currentCard is cleared on answer, so
// nothing recognised it as stale). These tests pin the ordering and the
// guards that keep rapid answering safe:
//   • the queue is emptied the moment the rating lands, before any broadcast
//   • a second ANSWER_CARD mid-advance is dropped, not run concurrently
//   • an answer carrying a cardId that is no longer current is dropped
//   • undo still restores the just-rated card without the stale-grace delay
import test from 'node:test';
import assert from 'node:assert/strict';
import { installChromeStub } from './chrome-stub.mjs';

installChromeStub();
const { answerCard, undoLastAnswer } = await import('../background/session.js');

const focusSession = (over = {}) => ({
    v: 1, isTimerRunning: true, lockdownActive: true,
    lockdownCardsCompleted: 0, lockdownTotalCards: 5, lockedTabId: 1,
    lockdownDebt: false, lockdownPauseUsed: false, lockdownPauseUntil: 0,
    blacklistActiveSession: null, scheduleEngaged: false, scheduleEmergencyUntil: 0,
    ...over,
});

const CARD = (id) => ({
    cardId: id, deckName: 'D', question: 'q', answer: 'a',
    css: '', fieldOrder: 0, nextReviews: [], fields: {},
});

// Fresh world per test: one reviewable tab, a Focus session mid-quota, and a
// scriptable AnkiConnect where `guiCurrentCard` serves from a queue of
// responses (last one repeats, mimicking a settled reviewer).
function setup({ queueCard = 1, reviewer = [CARD(2)] } = {}) {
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
    if (queueCard != null) boot.store.cardQueue = [CARD(queueCard)];
    else boot.store.cardQueue = [];

    const invoked = [];             // [action, snapshot-of-queue-length]
    const responses = [...reviewer];
    // Until a rating lands, Anki's reviewer holds the card that is on screen
    // here: the answer path asks for it first and refuses to rate anything else.
    let rated = queueCard == null;
    const handlers = {
        guiAnswerCard: async () => true,
        guiUndo: async () => true,
        guiCurrentCard: async () => {
            if (!rated) return CARD(queueCard);
            return responses.length > 1 ? responses.shift() : responses[0] ?? null;
        },
        cardsToNotes: async () => [70],
        notesInfo: async () => [{ noteId: 70, tags: [] }],
    };
    globalThis.AnkiClient = {
        invoke: async (action, params) => {
            invoked.push({ action, rated, queueLen: (boot.store.cardQueue || []).length });
            if (action === 'guiAnswerCard') rated = true;
            return handlers[action] ? handlers[action](params) : null;
        },
        noteResult: () => {},
    };
    const count = (action) => invoked.filter(i => i.action === action).length;
    return { ...boot, sent, invoked, handlers, count };
}

test('rating empties the queue before anything can re-pull it', async () => {
    const w = setup();

    await answerCard(3, 1);

    // Every guiCurrentCard poll (the next-card fetch) must have seen an EMPTY
    // queue — the just-rated card was unservable from the moment it was rated.
    // (The one poll BEFORE the rating is the identity check, not a fetch.)
    const polls = w.invoked.filter(i => i.action === 'guiCurrentCard' && i.rated);
    assert.ok(polls.length >= 1, 'fetched the next card');
    for (const p of polls) assert.equal(p.queueLen, 0, 'rated card still in the queue during fetch');

    assert.equal(w.store.cardQueue[0]?.cardId, 2, 'queue holds the next card');
    assert.equal(w.store.sessionState.lockdownCardsCompleted, 1, 'quota advanced once');
    const shows = w.sent.filter(s => s.msg.type === 'SHOW_CARD');
    assert.equal(shows.at(-1)?.msg.card.cardId, 2, 'next card was pushed to the tab');
    assert.equal(shows.at(-1)?.msg.lockdown, true,
        'SHOW_CARD carries the session mode (v2 shell mounts Focus, not passive)');
});

test('a second answer mid-advance is dropped, never rates the unseen next card', async () => {
    const w = setup();
    let release;
    w.handlers.guiAnswerCard = () => new Promise(r => { release = () => r(true); });

    const first = answerCard(3, 1);
    await new Promise(r => setTimeout(r, 0));      // let the first reach the gate
    const second = answerCard(3, 1);               // duplicate press
    await second;
    assert.equal(w.count('guiAnswerCard'), 1, 'duplicate must not reach Anki');

    release();
    await first;
    assert.equal(w.count('guiAnswerCard'), 1);
    assert.equal(w.store.sessionState.lockdownCardsCompleted, 1, 'quota counted once');
    assert.equal(w.store.cardQueue[0]?.cardId, 2);
});

test('an answer for a card that is no longer current is dropped', async () => {
    const w = setup();

    await answerCard(3, 99);                       // shell was showing card 99? not current

    assert.equal(w.count('guiAnswerCard'), 0, 'must not rate whatever Anki shows now');
    assert.equal(w.store.cardQueue[0]?.cardId, 1, 'current card untouched');
    assert.equal(w.store.sessionState.lockdownCardsCompleted, 0);
});

test('an answer with no current card at all is dropped', async () => {
    const w = setup({ queueCard: null });

    await answerCard(3);                           // classic sends no cardId

    assert.equal(w.count('guiAnswerCard'), 0);
    assert.equal(w.store.sessionState.lockdownCardsCompleted, 0);
});

test('undo right after answering restores the card without the stale-grace stall', async () => {
    const w = setup({ queueCard: 2, reviewer: [CARD(3)] });

    await answerCard(3, 2);                        // rate card 2 → card 3 shows
    assert.equal(w.store.cardQueue[0]?.cardId, 3);
    const pollsBefore = w.count('guiCurrentCard');

    // Undo: reviewer returns to card 2 — the card recentAnswer points at. If
    // the undo path didn't clear that marker, the re-fetch would treat card 2
    // as "reviewer not advanced yet" and burn the whole grace poll (~1s of
    // 150ms sleeps) before accepting it.
    w.handlers.guiCurrentCard = async () => CARD(2);
    await undoLastAnswer();

    assert.equal(w.store.cardQueue[0]?.cardId, 2, 'rated card came back');
    assert.equal(w.store.sessionState.lockdownCardsCompleted, 0, 'quota point refunded');
    assert.ok(w.count('guiCurrentCard') - pollsBefore <= 3,
        'no grace-poll stall on the restored card');
});
