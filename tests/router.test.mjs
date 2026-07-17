// Background message router: the v2 overlay's authoritative pull endpoint and
// the pause arbitration it depends on.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installChromeStub } from './chrome-stub.mjs';

const boot = installChromeStub();
await import('../background/index.js');
// The router registered exactly one onMessage listener during import.
const route = boot.chrome.runtime.onMessage._listeners[0];
assert.equal(typeof route, 'function');

function dispatch(request) {
    return new Promise((resolve) => {
        const keepOpen = route(request, { tab: { id: 1 } }, resolve);
        assert.equal(keepOpen, true, 'router must keep the port open for async responses');
    });
}

test('GET_CURRENT_CARD returns card + lockdown snapshot', async () => {
    const { store } = installChromeStub();
    store.cardQueue = [{ cardId: 77, question: 'Q', answer: 'A', deckName: 'Test' }];
    store.sessionState = {
        v: 1, isTimerRunning: true, lockdownActive: true,
        lockdownCardsCompleted: 2, lockdownTotalCards: 5,
        lockedTabId: 1, lockdownDebt: false, lockdownPauseUsed: false,
        lockdownPauseUntil: 0, blacklistActiveSession: null,
        scheduleEngaged: false, scheduleEmergencyUntil: 0,
    };

    const resp = await dispatch({ type: 'GET_CURRENT_CARD' });
    assert.equal(resp.card.cardId, 77);
    assert.equal(resp.lockdown.active, true);
    assert.equal(resp.lockdown.completed, 2);
    assert.equal(resp.lockdown.total, 5);
});

test('GET_CURRENT_CARD with empty queue returns null card', async () => {
    installChromeStub();
    const resp = await dispatch({ type: 'GET_CURRENT_CARD' });
    assert.equal(resp.card, null);
    assert.equal(resp.lockdown.active, false);
});

test('REQUEST_LOCKDOWN_PAUSE grants once, then denies', async () => {
    const { store } = installChromeStub();

    const first = await dispatch({ type: 'REQUEST_LOCKDOWN_PAUSE' });
    assert.equal(first.granted, true);
    assert.ok(first.until > Date.now());
    assert.equal(store.sessionState.lockdownPauseUsed, true);
    assert.equal(store.lockdownPauseUntil, first.until, 'mirror written atomically');

    const second = await dispatch({ type: 'REQUEST_LOCKDOWN_PAUSE' });
    assert.equal(second.granted, false);
});
