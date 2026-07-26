// The "Reset extension state" recovery tool: RESET_SESSION_STATE must unwedge
// every session field and the card queue, clear the session alarms, and tear
// the overlay down — while preserving lockdownDebt (reset is a recovery tool,
// not an Emergency-Unlock bypass) and never touching user settings.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installChromeStub } from './chrome-stub.mjs';

const boot = installChromeStub();
await import('../background/index.js');
const route = boot.chrome.runtime.onMessage._listeners[0];

function dispatch(request) {
    return new Promise((resolve) => {
        const keepOpen = route(request, { tab: { id: 1 } }, resolve);
        assert.equal(keepOpen, true);
    });
}

test('RESET_SESSION_STATE unwedges a stuck session but preserves debt + settings', async () => {
    const { store, calls } = installChromeStub();
    store.sessionState = {
        v: 1,
        isTimerRunning: true,
        lockdownActive: true,
        lockdownCardsCompleted: 2,
        lockdownTotalCards: 5,
        lockedTabId: 9,
        lockdownDebt: true,
        lockdownPauseUsed: true,
        lockdownPauseUntil: Date.now() + 9999,
        blacklistActiveSession: { pattern: 'x.com', durationMinutes: 10, triggeringTabId: 9 },
        scheduleEngaged: true,
        scheduleEmergencyUntil: 0,
    };
    store.cardQueue = [{ cardId: 1 }];
    store.lockdownEnabled = true;
    store.focusSchedule = [[true]];             // a user setting — must survive
    store.selectedDeck = 'MCAT';                // ditto
    store.lockdownDisclosureAcceptedAt = 123;   // consent — must survive

    const resp = await dispatch({ type: 'RESET_SESSION_STATE' });
    assert.equal(resp.ok, true);

    const s = store.sessionState;
    assert.equal(s.isTimerRunning, false);
    assert.equal(s.lockdownActive, false);
    assert.equal(s.lockdownCardsCompleted, 0);
    assert.equal(s.lockdownTotalCards, 0);
    assert.equal(s.lockedTabId, null);
    assert.equal(s.blacklistActiveSession, null);
    assert.equal(s.scheduleEngaged, false);
    assert.equal(s.lockdownPauseUsed, false);
    assert.equal(s.lockdownDebt, true, 'debt survives — reset is not a skip bypass');

    assert.deepEqual(store.cardQueue, [], 'card queue dropped in the same write');
    assert.equal(store.lockdownEnabled, false);
    assert.deepEqual(store.focusSchedule, [[true]], 'settings untouched');
    assert.equal(store.selectedDeck, 'MCAT');
    assert.equal(store.lockdownDisclosureAcceptedAt, 123, 'consent untouched');

    for (const name of ['ankiReviewAlarm', 'ankiLockdownAlarm', 'ankiAutoResumeAlarm']) {
        assert.ok(calls.alarmsCleared.includes(name), `${name} cleared`);
    }
    assert.ok(!calls.alarmsCleared.includes('ankiScheduleAlarm'),
        'the schedule heartbeat must stay armed (reset is not a schedule bypass)');
});
