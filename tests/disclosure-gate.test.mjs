// The Focus-features consent gate (Phase 3): no lockdown/schedule/blacklist
// engagement is possible until disclosure.html sets lockdownDisclosureAcceptedAt.
// Network determinism: tests that pass the gate either use no deck (mirror.js
// short-circuits) or point ankiConnectPort at a dead port (instant refusal).
import test from 'node:test';
import assert from 'node:assert/strict';
import { installChromeStub } from './chrome-stub.mjs';

installChromeStub();
const { engageLockdownSession } = await import('../background/modes/lockdown.js');
const { evaluateSchedule } = await import('../background/modes/schedule.js');
const { startBlacklistReview } = await import('../background/modes/blacklist.js');

const fullGrid = () => Array.from({ length: 7 }, () => new Array(48).fill(true));

test('engageLockdownSession refuses without disclosure (no alarms, no session)', async () => {
    const { store, calls } = installChromeStub();
    store.selectedDeck = 'D';
    store.cardsPerLockdown = 3;

    const engaged = await engageLockdownSession();

    assert.equal(engaged, false);
    assert.ok(!store.sessionState?.lockdownActive, 'no session may start');
    assert.equal(calls.alarmsCreated.length, 0, 'no recheck alarm either — the chain stops');
});

test('engageLockdownSession proceeds once disclosure accepted', async () => {
    const { store, calls } = installChromeStub();
    store.lockdownDisclosureAcceptedAt = Date.now();
    store.selectedDeck = ''; // falsy deck → deckHasCardReady skipped, no network

    const engaged = await engageLockdownSession();

    // Not ready (no deck) → still no session, but the guard demonstrably
    // passed: the 1-minute recheck alarm got armed.
    assert.equal(engaged, false);
    assert.equal(calls.alarmsCreated.length, 1);
    assert.equal(calls.alarmsCreated[0].name, 'ankiLockdownAlarm');
});

test('evaluateSchedule keeps a painted schedule inert without disclosure', async () => {
    const { store } = installChromeStub();
    store.focusSchedule = fullGrid();
    store.selectedDeck = 'D';

    await evaluateSchedule();

    assert.ok(!store.sessionState?.isTimerRunning, 'must not start');
    assert.ok(!store.sessionState?.scheduleEngaged, 'must not engage');
    assert.ok(!store.lockdownEnabled, 'must not flip the lockdown setting');
});

test('evaluateSchedule tears down an engaged session when consent is missing', async () => {
    const { store } = installChromeStub();
    store.focusSchedule = fullGrid();
    store.selectedDeck = 'D';
    store.sessionState = {
        v: 1, isTimerRunning: true, lockdownActive: false,
        lockdownCardsCompleted: 0, lockdownTotalCards: 0, lockedTabId: null,
        lockdownDebt: false, lockdownPauseUsed: false, lockdownPauseUntil: 0,
        blacklistActiveSession: null, scheduleEngaged: true, scheduleEmergencyUntil: 0,
    };

    await evaluateSchedule();

    assert.equal(store.sessionState.scheduleEngaged, false);
    assert.equal(store.sessionState.isTimerRunning, false, 'stopReviewTimer ran');
});

test('evaluateSchedule engages once disclosure accepted', async () => {
    const { store, calls } = installChromeStub();
    store.lockdownDisclosureAcceptedAt = Date.now();
    store.focusSchedule = fullGrid();
    store.selectedDeck = 'D';
    store.ankiConnectPort = 1; // dead port → deck checks refuse instantly

    await evaluateSchedule();

    assert.equal(store.sessionState.scheduleEngaged, true);
    assert.equal(store.lockdownEnabled, true, 'engagement writes the setting via `extra`');
    // The chain reached engageLockdownSession. Anki is unreachable on the dead
    // port, and a scheduled block locks anyway (closing Anki is not a way out)
    // instead of arming a recheck.
    assert.equal(store.sessionState.lockdownActive, true);
    assert.ok(!calls.alarmsCreated.some(a => a.name === 'ankiLockdownAlarm'));
});

test('startBlacklistReview is inert without disclosure (no session, no token)', async () => {
    const { store } = installChromeStub();
    store.selectedDeck = 'D';

    await startBlacklistReview(7, { pattern: 'x.com', quota: 3, durationMinutes: 10 });

    assert.ok(!store.sessionState?.lockdownActive);
    assert.equal(store.blacklistUnlocks, undefined, 'no unlock token pre-consent');
});

test('startBlacklistReview works once accepted (unreachable Anki → grace unlock)', async () => {
    const { store } = installChromeStub();
    store.lockdownDisclosureAcceptedAt = Date.now();
    // No selectedDeck → deckHasAnythingDue(null) short-circuits to null
    // (unknown) without any network → the 5-minute grace path.
    await startBlacklistReview(7, { pattern: 'x.com', quota: 3, durationMinutes: 10 });

    const until = store.blacklistUnlocks?.['x.com'];
    assert.ok(until, 'grace unlock granted — gate passed');
    assert.ok(until > Date.now() && until <= Date.now() + 5 * 60 * 1000 + 500);
    assert.ok(!store.sessionState?.lockdownActive, 'no session on the grace path');
});
