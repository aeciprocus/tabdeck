// Focus profiles: the schedule-cell model, the legacy-grid migration, and the
// resolution a session actually runs on (profile when a block owns the slot,
// manual Focus settings otherwise).
import test from 'node:test';
import assert from 'node:assert/strict';
import { installChromeStub } from './chrome-stub.mjs';

installChromeStub();
await import('../shared/focus-profiles.js');
const FP = globalThis.FocusProfiles;
const { activeFocusSettings } = await import('../background/modes/focus-settings.js');

const emptyGrid = () => Array.from({ length: 7 }, () => new Array(48).fill(false));
// 2026-07-15 is a Wednesday (getDay() === 3); 14:45 → slot 29.
const WED_1445 = new Date('2026-07-15T14:45:00');

test('normalizeProfiles seeds from the manual Focus settings on first run', () => {
    const p = FP.normalizeProfiles(null, {
        cardsPerLockdown: '12', lockdownTimerMinutes: '7', lockdownTimerSeconds: '30',
    });
    assert.equal(p.length, 1);
    assert.equal(p[0].cards, 12);
    assert.equal(p[0].minutes, 7);
    assert.equal(p[0].seconds, 30);
    assert.ok(p[0].id && p[0].name);
});

test('sanitize clamps nonsense input instead of trusting it', () => {
    const p = FP.sanitize({ name: '  ', cards: -4, minutes: 'abc', seconds: 999 });
    assert.equal(p.cards, 1, 'cards floor');
    assert.equal(p.minutes, 5, 'unparseable → default');
    assert.equal(p.seconds, 59, 'seconds ceiling');
    assert.match(p.name, /Mode/, 'blank name gets a fallback');
    assert.equal(FP.sanitize({ minutes: 0, seconds: 10 }).minutes, 1, 'break under a minute is raised to 1:00');
    assert.equal(FP.sanitize({ name: 'x'.repeat(80) }).name.length, 24, 'name is capped');
});

test('breakSeconds floors at one minute (a shorter break would re-lock instantly)', () => {
    assert.equal(FP.breakSeconds({ minutes: 0, seconds: 10 }), 60);
    assert.equal(FP.breakSeconds({ minutes: 2, seconds: 30 }), 150);
});

test('migrateSchedule rewrites a pre-profiles boolean grid to the first profile', () => {
    const legacy = emptyGrid();
    legacy[3][29] = true;
    const migrated = FP.migrateSchedule(legacy, 'p1');
    assert.equal(migrated[3][29], 'p1');
    assert.equal(migrated[3][28], false);
    // Already-migrated cells survive a second pass untouched.
    assert.equal(FP.migrateSchedule(migrated, 'other')[3][29], 'p1');
});

test('slotProfileId maps day/half-hour to the owning profile', () => {
    const grid = emptyGrid();
    grid[3][29] = 'deep';
    assert.equal(FP.slotProfileId(grid, WED_1445), 'deep');
    assert.equal(FP.slotProfileId(grid, new Date('2026-07-15T14:15:00')), null, 'earlier half-hour');
    assert.equal(FP.slotProfileId(grid, new Date('2026-07-16T14:45:00')), null, 'next day');
    assert.equal(FP.slotProfileId(undefined, WED_1445), null, 'no schedule');
    // A legacy `true` cell still blocks.
    const legacy = emptyGrid();
    legacy[3][29] = true;
    assert.equal(FP.slotProfileId(legacy, WED_1445), 'default');
});

test('profileById falls back to the first profile for a dangling id', () => {
    const list = [{ id: 'a' }, { id: 'b' }];
    assert.equal(FP.profileById(list, 'b').id, 'b');
    assert.equal(FP.profileById(list, 'gone').id, 'a', 'a deleted profile must still block');
    assert.equal(FP.profileById([], 'a'), null);
});

test('activeFocusSettings: uses the profile owning the current slot', async () => {
    const { store } = installChromeStub();
    const grid = emptyGrid();
    grid[3][29] = 'deep';
    store.focusSchedule = grid;
    store.focusProfiles = [
        { id: 'light', name: 'Light', cards: 5, minutes: 2, seconds: 0, color: '#000' },
        { id: 'deep', name: 'Deep', cards: 20, minutes: 10, seconds: 0, color: '#111' },
    ];
    store.cardsPerLockdown = '3'; // manual settings must NOT win inside a block

    const s = await activeFocusSettings(WED_1445);
    assert.equal(s.cards, 20);
    assert.equal(s.breakSeconds, 600);
    assert.equal(s.profileName, 'Deep');
    assert.equal(s.fromProfile, true);
});

test('activeFocusSettings: different slots run different profiles', async () => {
    const { store } = installChromeStub();
    const grid = emptyGrid();
    grid[3][29] = 'deep';   // Wed 14:30
    grid[3][40] = 'light';  // Wed 20:00
    store.focusSchedule = grid;
    store.focusProfiles = [
        { id: 'deep', name: 'Deep', cards: 20, minutes: 10, seconds: 0, color: '#000' },
        { id: 'light', name: 'Light', cards: 5, minutes: 2, seconds: 0, color: '#111' },
    ];

    assert.equal((await activeFocusSettings(WED_1445)).cards, 20);
    assert.equal((await activeFocusSettings(new Date('2026-07-15T20:10:00'))).cards, 5);
});

test('activeFocusSettings: outside any block, manual Focus settings apply', async () => {
    const { store } = installChromeStub();
    store.focusSchedule = emptyGrid();
    store.focusProfiles = [{ id: 'deep', name: 'Deep', cards: 20, minutes: 10, seconds: 0, color: '#000' }];
    store.cardsPerLockdown = '3';
    store.lockdownTimerMinutes = '4';
    store.lockdownTimerSeconds = '30';

    const s = await activeFocusSettings(WED_1445);
    assert.equal(s.cards, 3);
    assert.equal(s.breakSeconds, 270);
    assert.equal(s.fromProfile, false);
    assert.equal(s.profileName, null);
});

test('activeFocusSettings: a cell pointing at a deleted profile still blocks', async () => {
    const { store } = installChromeStub();
    const grid = emptyGrid();
    grid[3][29] = 'deleted-profile';
    store.focusSchedule = grid;
    store.focusProfiles = [{ id: 'only', name: 'Only', cards: 8, minutes: 3, seconds: 0, color: '#000' }];

    const s = await activeFocusSettings(WED_1445);
    assert.equal(s.fromProfile, true, 'must not silently fall through to manual settings');
    assert.equal(s.cards, 8, 'falls back to the first profile');
});

test('scheduleHasAnyBlock sees profile ids, not just booleans', () => {
    const grid = emptyGrid();
    assert.equal(FP.scheduleHasAnyBlock(grid), false);
    grid[0][0] = 'p1';
    assert.equal(FP.scheduleHasAnyBlock(grid), true);
});
