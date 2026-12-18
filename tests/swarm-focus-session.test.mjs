// Pre-release audit: Focus / schedule / blacklist session logic under the
// conditions a public user hits — worker restarts, races between the
// heartbeat and an answer, Anki quitting, Emergency Unlock in each mode,
// popup actions during a locked block.
// Tests marked "BUG" are expected to FAIL until the product is fixed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installChromeStub } from './chrome-stub.mjs';

const first = installChromeStub();
await import('../background/index.js');
const route = first.chrome.runtime.onMessage._listeners[0];
const onTabUpdated = first.chrome.tabs.onUpdated._listeners[0];

const { fetchAndShowCard, answerCard } = await import('../background/session.js');
const { evaluateSchedule, emergencyUnlock } = await import('../background/modes/schedule.js');
const { engageLockdownSession } = await import('../background/modes/lockdown.js');
const { getSession } = await import('../background/session-state.js');
const { lockdownAlarmName } = await import('../background/scheduler.js');

const TAB = { id: 1, url: 'https://example.com/', status: 'complete', active: true };
const CARD = (id, deckName = 'D') => ({
    cardId: id, deckName, question: 'q', answer: 'a',
    css: '', fieldOrder: 0, nextReviews: [], fields: {},
});
const session = (over = {}) => ({
    v: 1, isTimerRunning: false, lockdownActive: false,
    lockdownCardsCompleted: 0, lockdownTotalCards: 0, lockedTabId: null,
    lockdownDebt: false, lockdownPauseUsed: false, lockdownPauseUntil: 0,
    blacklistActiveSession: null, scheduleEngaged: false, scheduleEmergencyUntil: 0,
    ...over,
});
// Every half-hour filled → "now" is always inside a block, no clock mocking.
const fullGrid = () => Array.from({ length: 7 }, () => Array(48).fill('default'));
// Filled everywhere EXCEPT today → a schedule exists but "now" is free.
const gridFreeToday = () => {
    const g = fullGrid();
    g[new Date().getDay()] = Array(48).fill(false);
    // Keep the neighbours free too so a test crossing midnight can't flake.
    g[(new Date().getDay() + 1) % 7] = Array(48).fill(false);
    return g;
};

// One world per test: a tab table, alarms that actually persist, a scriptable
// AnkiConnect (deck 'D' has 3 due and the reviewer shows card 2 by default).
function world({ tabs = [TAB], anki = {} } = {}) {
    const boot = installChromeStub();
    const sent = [];
    boot.chrome.tabs.query = async (q = {}) => {
        let out = tabs;
        if (q.active) out = out.filter(t => t.active);
        if (q.url) out = out.filter(t => /^https?:/.test(t.url));
        return out;
    };
    boot.chrome.tabs.get = async (id) => {
        const t = tabs.find(x => x.id === id);
        if (!t) throw new Error('no such tab');
        return t;
    };
    boot.chrome.tabs.sendMessage = async (tabId, msg) => { sent.push({ tabId, msg }); };

    const alarms = new Map();
    boot.chrome.alarms.create = (name, info) => { alarms.set(name, info); boot.calls.alarmsCreated.push({ name, info }); };
    boot.chrome.alarms.clear = async (name) => alarms.delete(name);
    boot.chrome.alarms.get = async (name) => (alarms.has(name) ? { name, ...alarms.get(name) } : undefined);

    boot.store.lockdownDisclosureAcceptedAt = 1;
    boot.store.selectedDeck = 'D';
    boot.store.completionChime = false;
    boot.store.ankiState = { state: 'CONNECTED', checkedAt: Date.now() };

    const handlers = {
        deckNames: async () => ['D', 'Empty'],
        getDeckStats: async ({ decks }) => Object.fromEntries(decks.map((d, i) =>
            [i, { name: d, new_count: d === 'D' ? 3 : 0, learn_count: 0, review_count: 0 }])),
        guiCurrentCard: async () => CARD(2),
        guiDeckReview: async () => true,
        guiAnswerCard: async () => true,
        cardsToNotes: async () => [70],
        notesInfo: async () => [{ noteId: 70, tags: [] }],
        sync: async () => null,
        ...anki,
    };
    globalThis.AnkiClient = {
        invoke: async (action, params) => {
            if (!handlers[action]) return null;
            return handlers[action](params || {});
        },
        noteResult: () => {},
    };
    return { ...boot, sent, alarms, handlers };
}

function dispatch(request) {
    return new Promise((resolve) => route(request, { tab: { id: 1 } }, resolve));
}
const lockMsgs = (sent) => sent.filter(s =>
    s.msg.type === 'ENABLE_LOCKDOWN' || s.msg.type === 'DISABLE_LOCKDOWN').map(s => s.msg.type);

// ---------------------------------------------------------------------
// Baseline behaviour that must keep working (expected to pass)
// ---------------------------------------------------------------------

test('skip debt doubles the next quota and is paid off only by finishing it', async () => {
    const w = world();
    w.store.cardsPerLockdown = '3';
    w.store.lockdownTimerMinutes = '2';
    w.store.lockdownTimerSeconds = '0';
    w.store.sessionState = session({ isTimerRunning: true, lockdownDebt: true });

    assert.equal(await engageLockdownSession(), true);
    let s = await getSession();
    assert.equal(s.lockdownTotalCards, 6, '2× of 3');

    // Finish the penalty session: last card of six.
    w.store.sessionState = { ...s, lockdownCardsCompleted: 5 };
    w.store.cardQueue = [CARD(2)];
    await answerCard(3, 2);
    s = await getSession();
    assert.equal(s.lockdownActive, false);
    assert.equal(s.lockdownDebt, false, 'debt cleared on completion');
    assert.equal(w.alarms.get(lockdownAlarmName)?.delayInMinutes, 2, 'break armed from settings');
});

test('worker restart mid-block: flag says running, no alarm, no session → heartbeat re-engages', async () => {
    const w = world();
    w.store.focusSchedule = fullGrid();
    w.store.sessionState = session({ isTimerRunning: true, scheduleEngaged: true });

    await evaluateSchedule();

    const s = await getSession();
    assert.equal(s.lockdownActive, true, 'stranded block was re-locked');
    assert.ok(w.sent.some(m => m.msg.type === 'ENABLE_LOCKDOWN'));
});

test('Emergency Unlock inside a block: one break, heartbeat leaves it alone, next cycle is 2×', async () => {
    const w = world();
    w.store.focusSchedule = fullGrid();
    w.store.focusProfiles = [{ id: 'default', name: 'F', cards: 4, minutes: 3, seconds: 0 }];
    w.store.sessionState = session({
        isTimerRunning: true, scheduleEngaged: true, lockdownActive: true, lockdownTotalCards: 4,
    });

    await emergencyUnlock();
    await evaluateSchedule(); // heartbeat during the break
    let s = await getSession();
    assert.equal(s.lockdownActive, false, 'break is respected');
    assert.equal(w.alarms.get(lockdownAlarmName)?.delayInMinutes, 3, 'break length from the profile');

    await engageLockdownSession(); // break alarm fires
    s = await getSession();
    assert.equal(s.lockdownTotalCards, 8);

    await emergencyUnlock(); // chained skip
    assert.equal((await getSession()).lockdownActive, true, 'second skip refused');
});

test('block ends while a session is open: torn down, debt survives', async () => {
    const w = world();
    w.store.focusSchedule = gridFreeToday();
    w.store.sessionState = session({
        isTimerRunning: true, scheduleEngaged: true, lockdownActive: true,
        lockdownTotalCards: 10, lockdownCardsCompleted: 2, lockdownDebt: true,
    });

    await evaluateSchedule();

    const s = await getSession();
    assert.equal(s.lockdownActive, false);
    assert.equal(s.scheduleEngaged, false);
    assert.equal(s.lockdownDebt, true);
    assert.equal(lockMsgs(w.sent).at(-1), 'DISABLE_LOCKDOWN');
});

test('STOP_TIMER is refused inside a block and honoured outside one', async () => {
    let w = world();
    w.store.focusSchedule = fullGrid();
    w.store.sessionState = session({ isTimerRunning: true, scheduleEngaged: true, lockdownActive: true, lockdownTotalCards: 5 });
    await dispatch({ type: 'STOP_TIMER' });
    assert.equal((await getSession()).lockdownActive, true);

    w = world();
    w.store.focusSchedule = gridFreeToday();
    w.store.sessionState = session({ isTimerRunning: true, lockdownActive: true, lockdownTotalCards: 5 });
    await dispatch({ type: 'STOP_TIMER' });
    assert.equal((await getSession()).lockdownActive, false);
});

test('scheduled block locks even with Anki closed; a manual session does not', async () => {
    const dead = { deckNames: async () => { throw new Error('down'); }, guiCurrentCard: async () => { throw new Error('down'); } };
    let w = world({ anki: dead });
    w.store.ankiState = { state: 'UNREACHABLE' };
    w.store.sessionState = session({ isTimerRunning: true, scheduleEngaged: true });
    assert.equal(await engageLockdownSession(), true);
    assert.ok(w.sent.some(m => m.msg.type === 'ANKI_WAITING'), 'waiting overlay shown');

    w = world({ anki: dead });
    w.store.ankiState = { state: 'UNREACHABLE' };
    w.store.sessionState = session({ isTimerRunning: true });
    assert.equal(await engageLockdownSession(), false);
    assert.ok(w.alarms.has(lockdownAlarmName), 'recheck armed instead');
});

test('blacklist unlock token: honoured until it expires, then the gate returns', async () => {
    const entries = [{ pattern: 'youtube.com', quota: 2, durationMinutes: 30 }];
    let w = world();
    w.store.blacklistEntries = entries;
    w.store.blacklistUnlocks = { 'youtube.com': Date.now() + 60_000 };
    await onTabUpdated(1, { status: 'complete' }, { url: 'https://www.youtube.com/' });
    assert.equal((await getSession()).lockdownActive, false, 'token valid → no gate');

    w = world();
    w.store.blacklistEntries = entries;
    w.store.blacklistUnlocks = { 'youtube.com': Date.now() - 1 };
    await onTabUpdated(1, { status: 'complete' }, { url: 'https://www.youtube.com/' });
    const s = await getSession();
    assert.equal(s.lockdownActive, true, 'expired token → gate');
    assert.equal(s.lockdownTotalCards, 2);
    assert.equal(s.blacklistActiveSession.pattern, 'youtube.com');
});

test('blacklist quota met: token granted for the configured duration, no Focus cycle armed', async () => {
    const w = world();
    w.store.cardQueue = [CARD(2)];
    w.store.sessionState = session({
        lockdownActive: true, lockdownTotalCards: 1, lockedTabId: 1,
        blacklistActiveSession: { pattern: 'youtube.com', durationMinutes: 30, triggeringTabId: 1 },
    });
    await answerCard(3, 2);
    const s = await getSession();
    assert.equal(s.lockdownActive, false);
    assert.equal(s.blacklistActiveSession, null);
    const until = w.store.blacklistUnlocks['youtube.com'];
    assert.ok(Math.abs(until - (Date.now() + 30 * 60_000)) < 5000);
    assert.equal(w.alarms.has(lockdownAlarmName), false);
});

// ---------------------------------------------------------------------
// Bugs (expected to FAIL)
// ---------------------------------------------------------------------

test('BUG Emergency Unlock on a blacklist gate must not switch the user into Focus mode', async () => {
    // A blacklist-only user (never started Focus) hits the gate and presses
    // the overlay's Emergency Unlock.
    const w = world();
    w.store.lockdownEnabled = false;
    w.store.sessionState = session({
        lockdownActive: true, lockdownTotalCards: 5, lockedTabId: 1,
        blacklistActiveSession: { pattern: 'youtube.com', durationMinutes: 30, triggeringTabId: 1 },
    });

    await emergencyUnlock();

    const s = await getSession();
    assert.equal(s.lockdownActive, false, 'gate dropped');
    assert.equal(w.alarms.has(lockdownAlarmName), false,
        'a Focus session is now scheduled to lock the whole browser after the break');
    assert.equal(s.isTimerRunning, false, 'Focus timer was started for a user who never asked for it');
    assert.notEqual(w.store.lockdownEnabled, true, 'mode was flipped to Focus');
});

test('BUG quitting Anki mid blacklist gate must not hand out the full unlock', async () => {
    // startBlacklistReview grants only a 5-minute grace when Anki is down at
    // the START of a gate. Quitting Anki once the gate is up should not be
    // worth more than that.
    const down = async () => { throw new Error('ECONNREFUSED'); };
    const w = world({ anki: { guiCurrentCard: down, guiDeckReview: down, deckNames: down, getDeckStats: down } });
    w.store.ankiState = { state: 'UNREACHABLE' };
    w.store.sessionState = session({
        lockdownActive: true, lockdownTotalCards: 5, lockedTabId: 1,
        blacklistActiveSession: { pattern: 'youtube.com', durationMinutes: 120, triggeringTabId: 1 },
    });

    await fetchAndShowCard(); // overlay retry / failed answer refresh

    const until = (w.store.blacklistUnlocks || {})['youtube.com'] || 0;
    const grantedMin = Math.max(0, (until - Date.now()) / 60_000);
    assert.ok(grantedMin <= 5.1,
        `0 cards reviewed, Anki closed → site unlocked for ${grantedMin.toFixed(0)} min`);
});

test('BUG popup Start (passive) during a blacklist gate must not drop the gate and disable the blacklist', async () => {
    const w = world();
    w.store.lockdownEnabled = false;
    w.store.timerMinutes = '5';
    w.store.timerSeconds = '0';
    w.store.blacklistEntries = [{ pattern: 'youtube.com', quota: 5, durationMinutes: 30 }];
    w.store.sessionState = session({
        lockdownActive: true, lockdownTotalCards: 5, lockedTabId: 1,
        blacklistActiveSession: { pattern: 'youtube.com', durationMinutes: 30, triggeringTabId: 1 },
    });

    await dispatch({ type: 'START_TIMER' });
    // No cards were reviewed and no token exists; the next visit must gate.
    await onTabUpdated(1, { status: 'complete' }, { url: 'https://www.youtube.com/' });

    const s = await getSession();
    assert.equal(w.store.blacklistUnlocks, undefined, 'no token was earned');
    assert.equal(s.lockdownActive, true,
        `gate gone and never re-arms (blacklistActiveSession stuck: ${JSON.stringify(s.blacklistActiveSession)})`);
});

test('BUG 3-day-locked block: switching the popup deck to an empty deck must not free the block', async () => {
    // popup.js deckSelector 'change' → storage.set({selectedDeck}) → START_TIMER.
    const w = world({ anki: { guiCurrentCard: async () => CARD(2, 'D') } });
    w.store.focusSchedule = fullGrid();
    w.store.scheduleLocked = true;
    w.store.scheduleLockedUntil = Date.now() + 3 * 86_400_000;
    w.store.lockdownEnabled = true;
    w.store.sessionState = session({
        isTimerRunning: true, scheduleEngaged: true, lockdownActive: true,
        lockdownTotalCards: 20, lockdownCardsCompleted: 1, lockedTabId: 1,
    });

    w.store.blockDeck = 'D'; // recorded by the heartbeat when the block engaged
    w.store.selectedDeck = 'Empty';
    await dispatch({ type: 'START_TIMER' });
    await evaluateSchedule(); // next heartbeat

    assert.equal((await getSession()).lockdownActive, true,
        'block is no longer enforced for as long as the empty deck stays selected');
});

test('BUG heartbeat landing between "quota met" and the break alarm must not re-lock the break', async () => {
    // answerCard clears lockdownActive, then awaits the chime (offscreen
    // document creation) BEFORE arming the break alarm. A heartbeat in that
    // window sees "in block, no session, no alarm" and starts a new session.
    // Anki's reviewer holds the on-screen card until it is rated (the answer
    // path checks that before rating), then moves to the next one.
    let rated = false;
    const w = world({ anki: {
        guiCurrentCard: async () => CARD(rated ? 2 : 1),
        guiAnswerCard: async () => { rated = true; return true; },
    } });
    w.store.completionChime = true;
    w.store.focusSchedule = fullGrid();
    w.store.focusProfiles = [{ id: 'default', name: 'F', cards: 5, minutes: 5, seconds: 0 }];
    w.store.cardQueue = [CARD(1)];
    w.store.sessionState = session({
        isTimerRunning: true, scheduleEngaged: true, lockdownActive: true,
        lockdownTotalCards: 5, lockdownCardsCompleted: 4, lockedTabId: 1,
    });
    let chimeStarted, releaseChime;
    const started = new Promise(r => { chimeStarted = r; });
    const gate = new Promise(r => { releaseChime = r; });
    w.chrome.offscreen.createDocument = async () => { chimeStarted(); await gate; };

    const answering = answerCard(3, 1);   // 5/5 → quota met
    await started;                        // parked inside playChime
    await evaluateSchedule();             // the 1-minute heartbeat
    releaseChime();
    await answering;

    const s = await getSession();
    const types = w.sent.map(m => m.msg.type);
    const afterUnlock = types.slice(types.lastIndexOf('DISABLE_LOCKDOWN') + 1);
    assert.ok(w.alarms.has(lockdownAlarmName), 'break alarm armed');
    assert.ok(!afterUnlock.includes('ENABLE_LOCKDOWN'),
        `tabs were re-locked right after the quota was met (session says lockdownActive=${s.lockdownActive})`);
});

test('scheduled block: a site added to the whitelist mid-block is taken back out', async () => {
    const { enforceBlockSettings } = await import('../background/modes/schedule.js');
    const w = world();
    w.store.focusSchedule = fullGrid();
    w.store.blockDeck = 'D';
    w.store.blockWhitelist = ['docs.example'];
    w.store.lockdownWhitelist = ['docs.example', 'youtube.com'];
    w.store.sessionState = session({ isTimerRunning: true, scheduleEngaged: true, lockdownActive: true });

    assert.equal(await enforceBlockSettings(), true);
    assert.deepEqual(w.store.lockdownWhitelist, ['docs.example']);

    // Removing a site only makes the block stricter, so that stands.
    w.store.lockdownWhitelist = [];
    assert.equal(await enforceBlockSettings(), false);
    assert.deepEqual(w.store.lockdownWhitelist, []);
});

test('outside a block the deck and whitelist are the user\'s to change', async () => {
    const { enforceBlockSettings } = await import('../background/modes/schedule.js');
    const w = world();
    w.store.blockDeck = 'D';                 // stale record, no schedule painted
    w.store.blockWhitelist = [];
    w.store.selectedDeck = 'Empty';
    w.store.lockdownWhitelist = ['youtube.com'];

    assert.equal(await enforceBlockSettings(), false);
    assert.equal(w.store.selectedDeck, 'Empty');
    assert.deepEqual(w.store.lockdownWhitelist, ['youtube.com']);
});
