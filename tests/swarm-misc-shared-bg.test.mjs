// The small modules with logic but little or no coverage: shared/messages.js,
// shared/card-menu.js, shared/support.js, background/badge.js (edges),
// background/tabs.js, background/io-menu.js, background/disclosure.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installChromeStub } from './chrome-stub.mjs';

installChromeStub();
const { MSG } = await import('../shared/messages.js');
await import('../shared/card-menu.js');
await import('../shared/support.js');
const { refreshBadge } = await import('../background/badge.js');
const tabsMod = await import('../background/tabs.js');
const ioMenu = await import('../background/io-menu.js');
const { isDisclosureAccepted, DISCLOSURE_KEY } = await import('../background/disclosure.js');
const CardMenu = globalThis.CardMenu;
const Support = globalThis.Support;

const root = new URL('../', import.meta.url);
const src = (p) => readFileSync(new URL(p, root), 'utf8');

// ---------------------------------------------------------------- messages

test('MSG: frozen, value === key, no duplicate wire values', () => {
    assert.ok(Object.isFrozen(MSG));
    const values = Object.values(MSG);
    assert.equal(new Set(values).size, values.length);
    for (const [k, v] of Object.entries(MSG)) assert.equal(k, v);
    assert.throws(() => { 'use strict'; MSG.NEW_ONE = 'x'; }, TypeError);
});

test('MSG: every runtime message literal sent by a classic script is a known type', () => {
    // content.js / popup.js / overlay.js / offscreen.js cannot import MSG and use
    // string literals. A typo or a renamed type there fails silently at runtime.
    const known = new Set(Object.values(MSG));
    const unknown = [];
    for (const f of ['content.js', 'popup.js', 'create.js', 'setup.js', 'disclosure.js',
        'offscreen.js', 'io-editor.js', 'overlay/overlay.js', 'settings-io.js']) {
        const text = src(f);
        const re = /(?:sendMessage|bg)\(\s*\{\s*type:\s*'([A-Z][A-Z0-9_]+)'/g;
        let m;
        while ((m = re.exec(text)) !== null) if (!known.has(m[1])) unknown.push(`${f}: ${m[1]}`);
    }
    assert.deepEqual(unknown, []);
});

test('MSG: every type the worker defines has a handler or a sender somewhere', () => {
    // A constant nobody references is dead protocol surface (or a missed rename).
    const files = ['content.js', 'popup.js', 'create.js', 'setup.js', 'offscreen.js', 'overlay/overlay.js',
        'background/index.js', 'background/session.js', 'background/audio.js', 'background/maintenance.js',
        'background/shell-port.js', 'background/modes/lockdown.js', 'background/modes/blacklist.js',
        'background/modes/schedule.js', 'background/anki/card-actions.js', 'shared/diagnostics.js',
        'disclosure.js', 'io-editor.js'];
    const all = files.map(src).join('\n');
    const dead = Object.keys(MSG).filter(k => !all.includes(`MSG.${k}`) && !all.includes(`'${k}'`) && !all.includes(`"${k}"`));
    assert.deepEqual(dead, []);
});

// --------------------------------------------------------------- card menu

const key = (k, mods = {}) => ({ key: k, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods });

test('CardMenu: every advertised shortcut resolves to its own item', () => {
    for (const item of CardMenu.ITEMS.filter(i => i.kbd)) {
        assert.equal(CardMenu.actionForKey(key(item.kbd)), item.id, item.kbd);
        assert.equal(CardMenu.actionForKey(key(item.kbd.toLowerCase())), item.id, item.kbd);
    }
    const ids = CardMenu.ITEMS.map(i => i.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const id of [...Object.keys(CardMenu.CONFIRM), ...Object.keys(CardMenu.PROMPT)]) {
        assert.ok(ids.includes(id), `${id} has copy but no menu item`);
    }
});

test('CardMenu: review keys and modified keys never trigger an action', () => {
    for (const k of ['1', '2', '3', '4', ' ', 'Enter', 'n', 'N', ',', 'e', 'E', 'z', '8', '0', '9',
        'Escape', 'Tab', 'Shift', 'Dead', 'Process', 'Unidentified', '', 'ı', 'İ']) {
        assert.equal(CardMenu.actionForKey(key(k)), null, JSON.stringify(k));
    }
    for (const mods of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
        for (const k of ['r', 'R', 'i', '@', '!', '*', '5', '6', '7']) {
            assert.equal(CardMenu.actionForKey(key(k, mods)), null, `${JSON.stringify(mods)}+${k}`);
        }
    }
    assert.equal(CardMenu.actionForKey({}), null);
    assert.equal(CardMenu.actionForKey({ key: undefined }), null);
    assert.equal(CardMenu.actionForKey({ key: null }), null);
});

test('CardMenu.FLAGS: Anki\'s 7 flags plus clear, unique numbers', () => {
    assert.deepEqual(CardMenu.FLAGS.map(f => f.n).sort(), [0, 1, 2, 3, 4, 5, 6, 7]);
});

test('CardMenu.cardInfoRows: empty / sparse input', () => {
    assert.deepEqual(CardMenu.cardInfoRows(null), []);
    assert.deepEqual(CardMenu.cardInfoRows(undefined), []);
    const rows = Object.fromEntries(CardMenu.cardInfoRows({}));
    assert.equal(rows.Card, '#1');
    assert.equal(rows.Reviews, '0');
    assert.equal(rows.Flag, 'None');
    assert.equal(rows.Interval, '-');
    assert.equal(rows.Ease, '-');
    assert.equal(rows.Modified, '-');
    assert.equal(rows['Card ID'], '-');
    for (const [, v] of CardMenu.cardInfoRows({ deckName: 'D', modelName: 'M' })) {
        assert.notEqual(v, 'undefined');
        assert.notEqual(v, 'NaN');
    }
});

test('CardMenu.cardInfoRows: a typical review card', () => {
    const rows = Object.fromEntries(CardMenu.cardInfoRows({
        deckName: '日本語::語彙', modelName: 'Basic', ord: 1, type: 2, due: 2000, interval: 1,
        factor: 2500, reps: 12, lapses: 1, flags: 4, note: 111, cardId: 222, mod: 1750000000,
    }));
    assert.equal(rows.Deck, '日本語::語彙');
    assert.equal(rows.Card, '#2');
    assert.equal(rows.Interval, '1 day');
    assert.equal(rows.Ease, '250%');
    assert.equal(rows.Flag, 'Blue');
    assert.notEqual(rows.Modified, '-');
});

test('CardMenu.cardInfoRows: a learning card does not show a negative-day interval', () => {
    // Anki stores learning-step intervals as NEGATIVE SECONDS (cardsInfo
    // returns the raw value): -600 is a 10-minute step, not "-600 days".
    const rows = Object.fromEntries(CardMenu.cardInfoRows({ type: 1, interval: -600, due: 1750000000 }));
    assert.doesNotMatch(rows.Interval, /^-\d+ days?$/);
});

test('CardMenu.cardInfoRows: Due is something a person can read', () => {
    // cardsInfo.due is a day ordinal for review cards and epoch seconds for
    // learning cards; printing the raw integer tells the user nothing.
    const review = Object.fromEntries(CardMenu.cardInfoRows({ type: 2, due: 2000, interval: 30 }));
    const learning = Object.fromEntries(CardMenu.cardInfoRows({ type: 1, due: 1750000000, interval: -600 }));
    assert.notEqual(review.Due, '2000');
    assert.notEqual(learning.Due, '1750000000');
});

// ----------------------------------------------------------------- support

test('Support: contact points are well-formed and nothing is a dead link', () => {
    assert.match(Support.EMAIL, /^[^@\s]+@[^@\s]+\.[^@\s]+$/);
    assert.equal(new URL(Support.PRIVACY_URL).protocol, 'https:');
    assert.equal(new URL(Support.bugReportHref()).protocol, 'https:');
});

test('Support.bugReportHref: form → mailto → nothing, with safe encoding', () => {
    const saved = { ...Support };
    try {
        Support.BUG_REPORT_URL = '';
        const href = Support.bugReportHref('Bug: 100% broken & "weird" ünïcode\n?subject=x');
        const u = new URL(href);
        assert.equal(u.protocol, 'mailto:');
        assert.equal(u.pathname, Support.EMAIL);
        assert.equal(u.searchParams.get('subject'), 'Bug: 100% broken & "weird" ünïcode\n?subject=x');
        assert.match(u.searchParams.get('body'), /paste your diagnostics/);
        assert.ok(href.length < 2000, 'mailto must stay under the ~2 KB URL cap');
        assert.equal(new URL(Support.bugReportHref()).searchParams.get('subject'), 'Bug report');
        Support.EMAIL = '';
        assert.equal(Support.bugReportHref(), '');
    } finally { Object.assign(Support, saved); }
});

// ------------------------------------------------------------- badge edges

function painted(calls) {
    const out = {};
    for (const [k, v] of calls.badge) out[k] = v;
    return out;
}
const session = (over = {}) => ({
    v: 1, isTimerRunning: true, lockdownActive: false, lockdownCardsCompleted: 0, lockdownTotalCards: 0,
    lockedTabId: null, lockdownDebt: false, lockdownPauseUsed: false, lockdownPauseUntil: 0,
    blacklistActiveSession: null, scheduleEngaged: false, scheduleEmergencyUntil: 0, ...over,
});

test('badge: over-completed or corrupt counters clamp at 0, singular wording at 1', async () => {
    let boot = installChromeStub();
    boot.store.sessionState = session({ lockdownActive: true, lockdownCardsCompleted: 9, lockdownTotalCards: 5 });
    await refreshBadge();
    assert.equal(painted(boot.calls).text, '0');

    boot = installChromeStub();
    boot.store.sessionState = session({ lockdownActive: true, lockdownCardsCompleted: 4, lockdownTotalCards: 5 });
    await refreshBadge();
    assert.match(painted(boot.calls).title, /1 card left/);

    boot = installChromeStub();
    boot.store.sessionState = session({ lockdownActive: true, lockdownCardsCompleted: null, lockdownTotalCards: undefined });
    await refreshBadge();
    assert.equal(painted(boot.calls).text, '0');
});

test('badge: countdown boundaries (overdue, <1m, exactly 1m, just over)', async () => {
    const realNow = Date.now;
    try {
        Date.now = () => 10_000_000;
        for (const [msLeft, text] of [[-5000, '<1m'], [0, '<1m'], [59_999, '<1m'], [60_000, '1m'],
            [60_001, '2m'], [119_999, '2m'], [120_000, '2m'], [3_600_000, '60m']]) {
            const boot = installChromeStub();
            boot.store.sessionState = session();
            boot.chrome.alarms.get = async (name) =>
                (name === 'ankiReviewAlarm' || name === 'ankiLockdownAlarm')
                    ? { scheduledTime: 10_000_000 + msLeft } : undefined;
            await refreshBadge();
            assert.equal(painted(boot.calls).text, text, `msLeft=${msLeft}`);
            // Any self-scheduled repaint must be in the future and before the alarm.
            for (const a of boot.calls.alarmsCreated) {
                assert.ok(a.info.when > 10_000_000, `tick in the past for msLeft=${msLeft}`);
                assert.ok(a.info.when <= 10_000_000 + msLeft + 1000, `tick after the alarm for msLeft=${msLeft}`);
            }
        }
    } finally { Date.now = realNow; }
});

test('badge: running with no alarm shows the re-arming state, not a blank', async () => {
    const boot = installChromeStub();
    boot.store.sessionState = session();
    await refreshBadge();
    assert.equal(painted(boot.calls).text, '…');
});

test('badge: connection states — profile picker is not "unreachable", everything else is', async () => {
    for (const [state, bang] of [['CONNECTED', false], ['PROFILE_NOT_OPEN', false], ['UNREACHABLE', true],
        ['TIMEOUT', true], ['ORIGIN_BLOCKED', true], ['APIKEY_REQUIRED', true], ['FOREIGN_SERVICE', true]]) {
        const boot = installChromeStub();
        boot.store.sessionState = session({ lockdownActive: true, lockdownTotalCards: 5 });
        boot.store.ankiState = { state };
        await refreshBadge();
        assert.equal(painted(boot.calls).text === '!', bang, state);
    }
});

test('badge: a throwing chrome.action never rejects; a missing one is a no-op', async () => {
    let boot = installChromeStub();
    boot.chrome.action.setBadgeText = async () => { throw new Error('No tab with id'); };
    await assert.doesNotReject(refreshBadge());
    boot = installChromeStub();
    delete boot.chrome.action;
    await assert.doesNotReject(refreshBadge());
});

// -------------------------------------------------------------------- tabs

test('tabs.sendMessage swallows a dead tab; broadcast reaches every tab', async () => {
    const { chrome } = installChromeStub();
    const sent = [];
    chrome.tabs.sendMessage = async (id, m) => {
        sent.push([id, m.type]);
        if (id === 2) throw new Error('Receiving end does not exist');
    };
    chrome.tabs.query = async () => [{ id: 1 }, { id: 2 }, { id: 3 }];
    await assert.doesNotReject(tabsMod.sendMessage(2, { type: 'X' }));
    sent.length = 0;
    await tabsMod.broadcastMessageToAllTabs({ type: 'HIDE_CARD' });
    await new Promise(r => setImmediate(r));
    assert.deepEqual(sent, [[1, 'HIDE_CARD'], [2, 'HIDE_CARD'], [3, 'HIDE_CARD']]);
});

test('tabs.broadcast only targets web pages', async () => {
    const { chrome } = installChromeStub();
    let q;
    chrome.tabs.query = async (query) => { q = query; return []; };
    await tabsMod.broadcastMessageToAllTabs({ type: 'X' });
    assert.deepEqual(q.url, ['http://*/*', 'https://*/*']);
});

test('tabs.waitForTabComplete: already complete / missing tab resolve at once', async () => {
    const { chrome } = installChromeStub();
    chrome.tabs.get = async () => ({ status: 'complete' });
    assert.equal(await tabsMod.waitForTabComplete(1, 10_000), true);
    chrome.tabs.get = async () => { throw new Error('No tab with id: 1'); };
    assert.equal(await tabsMod.waitForTabComplete(1, 10_000), false);
    assert.equal(chrome.tabs.onUpdated._listeners.length, 0);
});

test('tabs.waitForTabComplete: resolves on the right tab\'s completion and cleans up', async () => {
    const { chrome } = installChromeStub();
    chrome.tabs.get = async () => ({ status: 'loading' });
    const p = tabsMod.waitForTabComplete(7, 5_000);
    await new Promise(r => setImmediate(r));
    const [listener] = chrome.tabs.onUpdated._listeners;
    assert.ok(listener, 'listener registered');
    let done = false;
    p.then(() => { done = true; });
    listener(8, { status: 'complete' });          // another tab
    listener(7, { status: 'loading' });           // same tab, not there yet
    listener(7, { title: 'x' });                  // unrelated update
    await new Promise(r => setImmediate(r));
    assert.equal(done, false);
    listener(7, { status: 'complete' });
    assert.equal(await p, true);
    assert.equal(chrome.tabs.onUpdated._listeners.length, 0);
});

test('tabs.waitForTabComplete: times out false and removes its listener', async () => {
    const { chrome } = installChromeStub();
    chrome.tabs.get = async () => ({ status: 'loading' });
    assert.equal(await tabsMod.waitForTabComplete(7, 20), false);
    assert.equal(chrome.tabs.onUpdated._listeners.length, 0);
});

test('tabs.waitForTabComplete: many concurrent waiters on one tab all resolve', async () => {
    const { chrome } = installChromeStub();
    chrome.tabs.get = async () => ({ status: 'loading' });
    const ps = Array.from({ length: 20 }, () => tabsMod.waitForTabComplete(7, 5_000));
    await new Promise(r => setImmediate(r));
    for (const l of [...chrome.tabs.onUpdated._listeners]) l(7, { status: 'complete' });
    assert.deepEqual(await Promise.all(ps), new Array(20).fill(true));
    assert.equal(chrome.tabs.onUpdated._listeners.length, 0);
});

// ------------------------------------------------------------- disclosure

test('disclosure: only a truthy stored value counts as consent', async () => {
    for (const [v, ok] of [[undefined, false], [0, false], ['', false], [null, false], [false, false],
        [1750000000000, true], [true, true]]) {
        const { store } = installChromeStub();
        if (v !== undefined) store[DISCLOSURE_KEY] = v;
        assert.equal(await isDisclosureAccepted(), ok, String(v));
    }
});

// ---------------------------------------------------------------- io-menu

function ioBoot() {
    const boot = installChromeStub();
    boot.created = { tabs: [], windows: [], menus: [] };
    boot.chrome.tabs.create = async (o) => { boot.created.tabs.push(o); return {}; };
    boot.chrome.windows = { create: async (o) => { boot.created.windows.push(o); return {}; } };
    boot.chrome.contextMenus.create = (o) => { boot.created.menus.push(o); };
    return boot;
}
const realFetch = globalThis.fetch;
function stubFetch(impl) { globalThis.fetch = impl; return () => { globalThis.fetch = realFetch; }; }

test('io-menu: registers three menus with distinct ids; no-ops without the API', () => {
    const boot = ioBoot();
    ioMenu.setupContextMenus();
    assert.equal(boot.created.menus.length, 3);
    assert.equal(new Set(boot.created.menus.map(m => m.id)).size, 3);
    assert.deepEqual(boot.created.menus.map(m => m.contexts[0]).sort(), ['image', 'page', 'selection']);
    delete boot.chrome.contextMenus;
    assert.doesNotThrow(() => ioMenu.setupContextMenus());
});

test('io-menu: selection → trimmed text handed to Create; blank selection does nothing', async () => {
    const boot = ioBoot();
    let popups = 0;
    boot.chrome.action.openPopup = async () => { popups++; };
    await ioMenu.handleIoMenuClick({ menuItemId: 'anki-add-from-selection', selectionText: '  日本語 <b>x</b>  ' }, { id: 1 });
    assert.equal(boot.sessionStore.createHandoff.text, '日本語 <b>x</b>');
    assert.equal(popups, 1);
    for (const selectionText of ['', '   \n\t', undefined]) {
        const b = ioBoot();
        await ioMenu.handleIoMenuClick({ menuItemId: 'anki-add-from-selection', selectionText }, { id: 1 });
        assert.deepEqual(b.sessionStore, {});
    }
});

test('io-menu: selection falls back to a popup window when openPopup is unavailable', async () => {
    const boot = ioBoot();      // stub has no chrome.action.openPopup → TypeError path
    await ioMenu.handleIoMenuClick({ menuItemId: 'anki-add-from-selection', selectionText: 'hello' }, { id: 1 });
    assert.equal(boot.created.windows.length, 1);
    assert.match(boot.created.windows[0].url, /popup\.html#create$/);
    boot.chrome.action.openPopup = async () => { throw new Error('Could not find an active browser window'); };
    await ioMenu.handleIoMenuClick({ menuItemId: 'anki-add-from-selection', selectionText: 'hello' }, { id: 1 });
    assert.equal(boot.created.windows.length, 2);
});

test('io-menu: a data: image is handed over without any network fetch', async () => {
    const boot = ioBoot();
    const restore = stubFetch(async () => { throw new Error('fetch must not be called'); });
    try {
        await ioMenu.handleIoMenuClick(
            { menuItemId: 'anki-io-from-image', srcUrl: 'data:image/png;base64,AAAA' },
            { id: 1, url: 'https://example.com/page' });
    } finally { restore(); }
    const p = boot.sessionStore.ioEditorPayload;
    assert.equal(p.dataUrl, 'data:image/png;base64,AAAA');
    assert.equal(p.needsCrop, false);
    assert.equal(p.error, undefined);
    assert.equal(boot.created.tabs.length, 1);
    assert.match(boot.created.tabs[0].url, /io-editor\.html$/);
    assert.deepEqual(boot.store, {}, 'handoff must stay out of persistent storage');
});

test('io-menu: remote image bytes are base64-encoded intact (binary, >32 KB chunking)', async () => {
    const boot = ioBoot();
    const bytes = new Uint8Array(100_003).map((_, i) => (i * 31 + 7) & 255);
    const restore = stubFetch(async () => new Response(bytes, { status: 200, headers: { 'content-type': 'image/webp' } }));
    try {
        await ioMenu.handleIoMenuClick({ menuItemId: 'anki-io-from-image', srcUrl: 'https://img.example/x.webp' }, { id: 1 });
    } finally { restore(); }
    const { dataUrl } = boot.sessionStore.ioEditorPayload;
    assert.ok(dataUrl.startsWith('data:image/webp;base64,'));
    assert.deepEqual(new Uint8Array(Buffer.from(dataUrl.split(',')[1], 'base64')), bytes);
});

test('io-menu: HTTP error / network failure still opens the editor with an error note', async () => {
    for (const impl of [async () => new Response('nope', { status: 403 }),
        async () => { throw new TypeError('Failed to fetch'); }]) {
        const boot = ioBoot();
        const restore = stubFetch(impl);
        const realErr = console.error; console.error = () => {};
        try {
            await ioMenu.handleIoMenuClick({ menuItemId: 'anki-io-from-image', srcUrl: 'https://img.example/x.png' },
                { id: 1, url: 'https://example.com/p' });
        } finally { restore(); console.error = realErr; }
        const p = boot.sessionStore.ioEditorPayload;
        assert.equal(p.dataUrl, null);
        assert.ok(p.error && p.error.length > 0);
        assert.equal(boot.created.tabs.length, 1);
    }
});

test('io-menu: an oversized image that cannot be shrunk degrades to the paste hint', async () => {
    // No createImageBitmap / OffscreenCanvas under node → the shrink throws,
    // which is the same path as a failed re-encode in the worker.
    const boot = ioBoot();
    const big = 'data:image/png;base64,' + 'A'.repeat(8 * 1024 * 1024 + 16);
    await ioMenu.handleIoMenuClick({ menuItemId: 'anki-io-from-image', srcUrl: big }, { id: 1 });
    const p = boot.sessionStore.ioEditorPayload;
    assert.equal(p.dataUrl, null);
    assert.match(p.error, /too large/);
    assert.equal(boot.created.tabs.length, 1);
});

test('io-menu: page screenshot → crop mode; failure → error note; unknown id → nothing', async () => {
    let boot = ioBoot();
    await ioMenu.handleIoMenuClick({ menuItemId: 'anki-io-from-page' }, { id: 1, windowId: 3, url: 'https://example.com/' });
    assert.equal(boot.sessionStore.ioEditorPayload.needsCrop, true);

    boot = ioBoot();
    boot.chrome.tabs.captureVisibleTab = async () => { throw new Error('Cannot access contents of the page'); };
    const realErr = console.error; console.error = () => {};
    try {
        await ioMenu.handleIoMenuClick({ menuItemId: 'anki-io-from-page' }, { id: 1, windowId: 3 });
    } finally { console.error = realErr; }
    assert.match(boot.sessionStore.ioEditorPayload.error, /Cannot access/);

    boot = ioBoot();
    await ioMenu.handleIoMenuClick({ menuItemId: 'something-else' }, { id: 1 });
    await ioMenu.handleIoMenuClick({ menuItemId: 'anki-io-from-image' }, { id: 1 });      // no srcUrl
    await ioMenu.handleIoMenuClick({ menuItemId: 'anki-io-from-page' }, undefined);       // no tab
    assert.deepEqual(boot.sessionStore, {});
    assert.equal(boot.created.tabs.length, 0);
});
