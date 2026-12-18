// tests/swarm-anki-busy-vs-finished.test.mjs
//
// "Anki answered with an error" is not "the deck is finished".
//
// While Anki has no collection open — File → Switch Profile, the profile
// picker at startup, a full sync (upload/download) — AnkiConnect still answers
// HTTP 200 but every collection action fails:
//   guiDeckReview  → 'collection is not available'   (AnkiConnect source:
//                    collection() raises when mw.col is None)
//   guiCurrentCard → 'Gui review is not currently active.'
// client.js classifies those as action-level errors (classifyError → null), so
// the cached ankiState stays CONNECTED and session.js reads the null card as
// "deck finished".
//
// Not verified against a live Anki (no requests may be sent to it): the exact
// error text guiCurrentCard returns with no profile open. Any api-error takes
// the same path, so the outcome does not depend on it.
//
// Each BUG test takes ~11 s: that is the real retry budget in
// forceDeckReview + doFetchAndShowCard.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installChromeStub } from './chrome-stub.mjs';

installChromeStub();
const { fetchAndShowCard } = await import('../background/session.js');

const CARD = (id) => ({
    cardId: id, deckName: 'D', question: 'q', answer: 'a',
    css: '', ord: 0, nextReviews: [], fields: {}, tags: [],
});

function world({ session = {}, fetchImpl }) {
    const boot = installChromeStub();
    const tab = { id: 1, url: 'https://example.com/', status: 'complete', active: true };
    boot.chrome.tabs.get = async (id) => {
        if (id !== 1) throw new Error('no such tab');
        return tab;
    };
    boot.chrome.tabs.query = async () => [tab];
    const sent = [];
    boot.chrome.tabs.sendMessage = async (tabId, msg) => { sent.push(msg); };

    boot.store.selectedDeck = 'D';
    boot.store.ankiState = { state: 'CONNECTED' };      // session was running fine
    boot.store.cardQueue = [CARD(1)];
    boot.store.sessionState = {
        v: 1, isTimerRunning: true, lockdownActive: true,
        lockdownCardsCompleted: 2, lockdownTotalCards: 10, lockedTabId: 1,
        lockdownDebt: false, lockdownPauseUsed: false, lockdownPauseUntil: 0,
        blacklistActiveSession: null, scheduleEngaged: false, scheduleEmergencyUntil: 0,
        ...session,
    };
    globalThis.fetch = fetchImpl;
    return { ...boot, sent };
}

// Anki is running, AnkiConnect answers, but no collection is open.
const collectionClosed = async (_url, init) => {
    const { action } = JSON.parse(init.body);
    const body = action === 'version'
        ? { result: 6, error: null }
        : { result: null, error: action === 'guiCurrentCard'
            ? 'Gui review is not currently active.' : 'collection is not available' };
    return { status: 200, json: async () => body };
};

test('control: Anki quitting mid-Focus keeps the lock and shows the waiting state', async () => {
    const w = world({ fetchImpl: async () => { throw new TypeError('Failed to fetch'); } });

    await fetchAndShowCard();

    assert.equal(w.store.sessionState.lockdownActive, true, 'Focus must hold');
    assert.ok(w.sent.some(m => m.type === 'ANKI_WAITING'), 'overlay told to wait for Anki');
    assert.ok(!w.sent.some(m => m.type === 'NO_CARDS_FOUND'));
});

test('BUG: collection closed mid-Focus must not end the session as "deck finished"', async () => {
    const w = world({ fetchImpl: collectionClosed });

    await fetchAndShowCard();

    assert.ok(!w.sent.some(m => m.type === 'NO_CARDS_FOUND' && !m.disconnected),
        'user was told the deck is finished while Anki merely had no collection open');
    assert.equal(w.store.sessionState.lockdownActive, true,
        'Focus session ended although no card was ever reported finished');
});

test('BUG: collection closed mid-blacklist-review must not hand out the site unlock', async () => {
    const w = world({
        fetchImpl: collectionClosed,
        session: {
            lockdownTotalCards: 20,
            blacklistActiveSession: { pattern: 'example.com', durationMinutes: 30, triggeringTabId: 1 },
        },
    });

    await fetchAndShowCard();

    // Not the earned 30 minutes. The gate does give its short grace (the same
    // 5 minutes it gives when Anki is closed at the start of a gate) rather
    // than leave a lock on screen that no card can clear.
    const until = (w.store.blacklistUnlocks || {})['example.com'] || 0;
    const grantedMin = Math.max(0, (until - Date.now()) / 60_000);
    assert.ok(grantedMin <= 5.1,
        `blacklisted site unlocked for ${grantedMin.toFixed(0)} min with 18 cards of the quota still owed`);
});
