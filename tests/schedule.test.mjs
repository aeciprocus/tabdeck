// Focus schedule + Emergency Unlock debt mechanics — the riskiest state logic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installChromeStub } from './chrome-stub.mjs';

installChromeStub();
const { currentSlotIsBlack, emergencyUnlock, evaluateSchedule } =
    await import('../background/modes/schedule.js');
const { getSession, updateSession } = await import('../background/session-state.js');
const { lockdownAlarmName } = await import('../background/scheduler.js');

function emptyGrid() {
    return Array.from({ length: 7 }, () => Array(48).fill(false));
}

test('currentSlotIsBlack maps day/half-hour correctly', () => {
    const grid = emptyGrid();
    // 2026-07-15 is a Wednesday (getDay() === 3); 14:45 → slot 14*2+1 = 29.
    grid[3][29] = true;
    assert.equal(currentSlotIsBlack(grid, new Date('2026-07-15T14:45:00')), true);
    assert.equal(currentSlotIsBlack(grid, new Date('2026-07-15T14:15:00')), false, 'earlier half-hour');
    assert.equal(currentSlotIsBlack(grid, new Date('2026-07-16T14:45:00')), false, 'next day');
    assert.equal(currentSlotIsBlack(undefined, new Date()), false, 'no schedule');
    assert.equal(currentSlotIsBlack([], new Date()), false, 'malformed schedule');
});

test('emergencyUnlock: frees the cycle, records 2× debt, arms one break alarm', async () => {
    const { store, calls } = installChromeStub();
    store.lockdownTimerMinutes = 2;
    store.lockdownTimerSeconds = 0;
    await updateSession({ lockdownActive: true, lockdownCardsCompleted: 1, lockdownTotalCards: 5 });

    await emergencyUnlock();

    const s = await getSession();
    assert.equal(s.lockdownActive, false, 'session torn down');
    assert.equal(s.lockdownDebt, true, 'debt recorded');
    assert.equal(s.isTimerRunning, true, 'mode still armed for the next cycle');
    assert.equal(store.lockdownEnabled, true, 'stays in Focus, not Passive');

    const breaks = calls.alarmsCreated.filter(a => a.name === lockdownAlarmName);
    assert.equal(breaks.length, 1, 'exactly one break alarm');
    assert.equal(breaks[0].info.delayInMinutes, 2, 'break = configured lockdown timer');
});

test('emergencyUnlock cannot be chained while debt is owed', async () => {
    const { calls } = installChromeStub();
    await updateSession({ lockdownActive: true, lockdownDebt: true });

    await emergencyUnlock();

    const s = await getSession();
    assert.equal(s.lockdownActive, true, 'no-op: session untouched');
    assert.equal(calls.alarmsCreated.length, 0, 'no alarm armed');
});

test('evaluateSchedule disengages when the schedule is gone', async () => {
    installChromeStub();
    await updateSession({ scheduleEngaged: true, isTimerRunning: true });
    // No focusSchedule / selectedDeck in store → must tear down.

    await evaluateSchedule();

    const s = await getSession();
    assert.equal(s.scheduleEngaged, false);
    assert.equal(s.isTimerRunning, false, 'stopReviewTimer ran');
});
