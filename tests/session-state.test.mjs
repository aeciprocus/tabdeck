// session-state: migration, atomicity, mirror discipline, write serialization.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installChromeStub } from './chrome-stub.mjs';

// Install a stub before the module under test is loaded. Each test re-installs
// to get a fresh store; the module reads globalThis.chrome at call time.
installChromeStub();
const { getSession, updateSession, SESSION_DEFAULTS } = await import('../background/session-state.js');

test('migrates legacy loose keys into the doc, preserving values', async () => {
    const { store } = installChromeStub();
    store.lockdownActive = true;
    store.lockdownCardsCompleted = 3;
    store.lockdownDebt = true;
    store.blacklistActiveSession = { pattern: 'youtube.com', durationMinutes: 30 };

    const s = await getSession();
    assert.equal(s.lockdownActive, true);
    assert.equal(s.lockdownCardsCompleted, 3);
    assert.equal(s.lockdownDebt, true);
    assert.deepEqual(s.blacklistActiveSession, { pattern: 'youtube.com', durationMinutes: 30 });
    // Unset legacy keys got defaults.
    assert.equal(s.isTimerRunning, SESSION_DEFAULTS.isTimerRunning);
    // Doc landed in storage and mirrors are consistent with it.
    assert.equal(store.sessionState.lockdownCardsCompleted, 3);
    assert.equal(store.lockdownCardsCompleted, 3);
});

test('updateSession writes doc + patched mirrors in ONE set() call', async () => {
    const { store, calls } = installChromeStub();
    await getSession();                    // migration write
    const before = calls.storageSet;

    await updateSession({ lockdownActive: true, lockdownTotalCards: 7 });

    assert.equal(calls.storageSet, before + 1, 'exactly one set() per transition');
    assert.equal(store.sessionState.lockdownActive, true);
    assert.equal(store.sessionState.lockdownTotalCards, 7);
    // Mirrors updated in the same write.
    assert.equal(store.lockdownActive, true);
    assert.equal(store.lockdownTotalCards, 7);
});

test('extra keys ride in the same atomic write', async () => {
    const { store, calls } = installChromeStub();
    await getSession();
    const before = calls.storageSet;

    await updateSession(
        { blacklistActiveSession: null, lockdownActive: false },
        { blacklistUnlocks: { 'youtube.com': 123 } },
    );

    assert.equal(calls.storageSet, before + 1);
    assert.deepEqual(store.blacklistUnlocks, { 'youtube.com': 123 });
    assert.equal(store.sessionState.blacklistActiveSession, null);
});

test('rejects keys that are not session fields', async () => {
    installChromeStub();
    await assert.rejects(
        () => updateSession({ selectedDeck: 'Oops' }),
        /not a session field/,
    );
});

test('concurrent patches are serialized — neither is lost', async () => {
    const { store } = installChromeStub();
    await getSession();

    await Promise.all([
        updateSession({ lockdownCardsCompleted: 4 }),
        updateSession({ lockdownDebt: true }),
        updateSession({ lockedTabId: 42 }),
    ]);

    const s = await getSession();
    assert.equal(s.lockdownCardsCompleted, 4);
    assert.equal(s.lockdownDebt, true);
    assert.equal(s.lockedTabId, 42);
    assert.equal(store.lockdownCardsCompleted, 4);
    assert.equal(store.lockdownDebt, true);
    assert.equal(store.lockedTabId, 42);
});
