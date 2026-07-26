// Toolbar badge: idle = empty; Focus session = cards-left on red; running
// between sessions = minutes on amber; unreachable Anki during activity = '!'.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installChromeStub } from './chrome-stub.mjs';

installChromeStub();
const { refreshBadge } = await import('../background/badge.js');

// The stub records every chrome.action call; reduce to the final painted state.
function painted(calls) {
    const out = {};
    for (const [k, v] of calls.badge) out[k] = v;
    return out;
}

test('idle → empty badge', async () => {
    const { calls } = installChromeStub();
    await refreshBadge();
    assert.equal(painted(calls).text, '');
});

test('Focus session → cards-left on red', async () => {
    const { store, calls } = installChromeStub();
    store.sessionState = {
        v: 1, isTimerRunning: true, lockdownActive: true,
        lockdownCardsCompleted: 2, lockdownTotalCards: 5, lockedTabId: 1,
        lockdownDebt: false, lockdownPauseUsed: false, lockdownPauseUntil: 0,
        blacklistActiveSession: null, scheduleEngaged: false, scheduleEmergencyUntil: 0,
    };
    await refreshBadge();
    const b = painted(calls);
    assert.equal(b.text, '3');
    assert.equal(b.color, '#d44c47');
    assert.match(b.title, /3 cards left/);
});

test('break countdown → minutes on amber', async () => {
    const boot = installChromeStub();
    boot.store.sessionState = {
        v: 1, isTimerRunning: true, lockdownActive: false,
        lockdownCardsCompleted: 0, lockdownTotalCards: 0, lockedTabId: null,
        lockdownDebt: false, lockdownPauseUsed: false, lockdownPauseUntil: 0,
        blacklistActiveSession: null, scheduleEngaged: false, scheduleEmergencyUntil: 0,
    };
    boot.chrome.alarms.get = async (name) =>
        name === 'ankiLockdownAlarm' ? { scheduledTime: Date.now() + 3 * 60000 } : undefined;

    await refreshBadge();
    const b = painted(boot.calls);
    assert.equal(b.text, '3m');
    assert.equal(b.color, '#e0ac00');
    assert.match(b.title, /Focus break/);
});

test('running but Anki unreachable → "!" overrides everything', async () => {
    const boot = installChromeStub();
    boot.store.sessionState = {
        v: 1, isTimerRunning: true, lockdownActive: true,
        lockdownCardsCompleted: 0, lockdownTotalCards: 5, lockedTabId: 1,
        lockdownDebt: false, lockdownPauseUsed: false, lockdownPauseUntil: 0,
        blacklistActiveSession: null, scheduleEngaged: false, scheduleEmergencyUntil: 0,
    };
    boot.store.ankiState = { state: 'UNREACHABLE', checkedAt: Date.now() };

    await refreshBadge();
    const b = painted(boot.calls);
    assert.equal(b.text, '!');
    assert.match(b.title, /Anki unreachable/);
});

test('idle + stale UNREACHABLE cache → still empty (no alarm fatigue when not running)', async () => {
    const { store, calls } = installChromeStub();
    store.ankiState = { state: 'UNREACHABLE', checkedAt: Date.now() };
    await refreshBadge();
    assert.equal(painted(calls).text, '');
});
