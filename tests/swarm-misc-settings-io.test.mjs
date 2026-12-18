// settings-io.js — settings export/import, driven through the real click /
// change handlers with a hand-rolled DOM stub (the file is a classic IIFE that
// wires itself to popup.html, so there is nothing to import by name).
//
// What matters here: an import file is attacker-/accident-shaped input that is
// written straight into chrome.storage.local. It must never (a) undo a schedule
// lock, (b) write keys outside the preference allow-list, (c) pollute a
// prototype, or (d) store values the popup's own inputs would have refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installChromeStub } from './chrome-stub.mjs';

let loadCount = 0;

function fakeEl(id) {
    const listeners = {};
    return {
        id, value: '', files: [], style: {}, textContent: '', children: [],
        classList: { add() {}, remove() {} },
        addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
        dispatchEvent(ev) { for (const fn of listeners[ev.type] || []) fn(ev); return true; },
        append(child) { this.children.push(child); },
        click() { return Promise.all((listeners.click || []).map(fn => fn({ type: 'click' }))); },
        fire(type) { return Promise.all((listeners[type] || []).map(fn => fn({ type }))); },
        _listeners: listeners,
    };
}

// Fresh module instance + fresh chrome stub + fresh DOM per call.
async function boot({ confirmAnswer = true } = {}) {
    const stub = installChromeStub();
    const els = {};
    for (const id of ['blacklist-input', 'bl-presets', 'settings-io-status',
        'export-settings-btn', 'import-settings-btn', 'import-settings-file', 'theme-toggle']) {
        els[id] = fakeEl(id);
    }
    const env = { ...stub, els, reloads: 0, confirms: [], blobs: [] };
    globalThis.document = {
        getElementById: (id) => els[id] || null,
        createElement: (tag) => fakeEl(`<${tag}>`),
    };
    globalThis.location = { reload: () => { env.reloads++; } };
    globalThis.confirm = (msg) => { env.confirms.push(msg); return confirmAnswer; };
    const realCreate = URL.createObjectURL;
    URL.createObjectURL = (blob) => { env.blobs.push(blob); return 'blob:fake'; };
    env.restore = () => { URL.createObjectURL = realCreate; };
    await import('../shared/focus-profiles.js');
    await import(`../settings-io.js?boot=${++loadCount}`);

    env.status = () => els['settings-io-status'].textContent;
    env.importText = async (text, name = 'settings.json') => {
        els['import-settings-file'].files = [{ name, text: async () => text }];
        await els['import-settings-file'].fire('change');
    };
    env.importObj = (obj, name) => env.importText(JSON.stringify(obj), name);
    env.exportFile = async () => {
        await els['export-settings-btn'].click();
        return JSON.parse(await env.blobs[env.blobs.length - 1].text());
    };
    return env;
}

const grid = (fill = false) => Array.from({ length: 7 }, () => new Array(48).fill(fill));
const file = (settings) => ({ tabdeck: 1, version: '2.6', settings });

// ---------------------------------------------------------------- export

test('export carries preferences only — no API key, session, lock, debt or logs', async () => {
    const env = await boot();
    Object.assign(env.store, {
        selectedDeck: 'Japanese::Core2k', timerMinutes: '5', darkMode: true,
        ankiApiKey: 'super-secret-key',
        sessionState: { lockdownActive: true, lockdownDebt: true },
        lockdownDebt: true, lockdownActive: true,
        scheduleLocked: true, scheduleLockedUntil: Date.now() + 1e9,
        errorLog: [{ msg: 'boom' }], cardQueue: [{ question: 'capital of France' }],
        blacklistUnlocks: { 'youtube.com': Date.now() + 1e6 },
        lockdownDisclosureAcceptedAt: 1, ankiState: { state: 'CONNECTED' },
        dailyStats: { reviewed: 12 },
    });
    const out = await env.exportFile();
    env.restore();
    assert.equal(out.tabdeck, 1);
    assert.equal(out.version, '2.5');
    assert.deepEqual(Object.keys(out.settings).sort(), ['darkMode', 'selectedDeck', 'timerMinutes']);
    const json = JSON.stringify(out);
    for (const secret of ['super-secret-key', 'capital of France', 'scheduleLocked', 'lockdownDebt', 'blacklistUnlocks']) {
        assert.ok(!json.includes(secret), `export leaked ${secret}`);
    }
});

test('export → import round-trips every preference unchanged', async () => {
    const a = await boot();
    const prefs = {
        selectedDeck: 'Dëck::日本語 🎴', createDeck: 'Mining', timerMinutes: '5', timerSeconds: '30',
        cardsPerLockdown: '10', lockdownTimerMinutes: '5', lockdownTimerSeconds: '0',
        focusProfiles: [{ id: 'default', name: 'Focus', cards: 10, minutes: 5, seconds: 0, color: '#2e2e2e' }],
        focusSchedule: grid().map((d, i) => d.map((_, j) => (i === 1 && j < 4 ? 'default' : false))),
        lockdownWhitelist: ['github.com'],
        blacklistEntries: [{ pattern: 'youtube.com', quota: 5, durationMinutes: 30 }],
        showCardTags: true, autoPlayAudio: false, completionChime: false,
        autoResumeLockdown: true, autoResumeDelay: '10', alwaysOnLockdown: false,
        darkMode: true, rendererV2: true, ankiConnectPort: 8766,
    };
    Object.assign(a.store, prefs);
    const exported = await a.exportFile();
    a.restore();

    const b = await boot();
    await b.importObj(exported);
    b.restore();
    assert.deepEqual(b.store, prefs);
    assert.equal(b.reloads, 1);
    assert.match(b.confirms[0], /Replace 20 settings/);
});

// ------------------------------------------------------- malformed files

test('malformed / non-TabDeck files write nothing and say so', async () => {
    const bad = [
        '', '   ', '{', 'not json', 'null', '[]', '"a string"', '42', 'true',
        '{}', '{"tabdeck":1}', '{"tabdeck":1,"settings":null}',
        '{"tabdeck":1,"settings":"x"}', '{"tabdeck":1,"settings":[]}',
        '{"tabdeck":1,"settings":{}}', '{"tabdeck":"1","settings":{"darkMode":true}}',
        '{"tabdeck":2,"settings":{"darkMode":true}}', '{"tabdeck":true,"settings":{"darkMode":true}}',
        '{"settings":{"darkMode":true}}',
        '\uFEFF{"tabdeck":1,"settings":{"darkMode":true}}'.slice(0, 20),
        '{"tabdeck":1,"settings":{"darkMode":true}} trailing',
    ];
    for (const text of bad) {
        const env = await boot();
        env.store.darkMode = false;
        await env.importText(text);
        env.restore();
        assert.deepEqual(env.store, { darkMode: false }, `wrote storage for: ${text}`);
        assert.equal(env.reloads, 0, `reloaded for: ${text}`);
        assert.equal(env.confirms.length, 0, `asked to confirm for: ${text}`);
        assert.ok(env.status().length > 0, `no error shown for: ${text}`);
    }
});

test('no file chosen / confirm declined → nothing happens', async () => {
    const env = await boot({ confirmAnswer: false });
    env.els['import-settings-file'].files = [];
    await env.els['import-settings-file'].fire('change');
    assert.equal(env.status(), '');
    await env.importObj(file({ darkMode: true }));
    env.restore();
    assert.equal(env.confirms.length, 1);
    assert.deepEqual(env.store, {});
    assert.equal(env.reloads, 0);
});

test('a file from an older version only overwrites the keys it has', async () => {
    const env = await boot();
    Object.assign(env.store, { darkMode: true, selectedDeck: 'Keep me', ankiApiKey: 'k' });
    await env.importObj({ tabdeck: 1, settings: { darkMode: false, someRetiredKey: 1 } });
    env.restore();
    assert.deepEqual(env.store, { darkMode: false, selectedDeck: 'Keep me', ankiApiKey: 'k' });
});

// ----------------------------------------------------- hostile content

test('keys outside the allow-list are never written', async () => {
    const env = await boot();
    await env.importObj(file({
        darkMode: true,
        ankiApiKey: 'attacker', sessionState: { lockdownActive: false, lockdownDebt: false },
        lockdownDebt: false, lockdownActive: false, isTimerRunning: false,
        scheduleLocked: false, scheduleLockedUntil: 0, scheduleEmergencyUntil: 9e15,
        lockdownDisclosureAcceptedAt: 1, blacklistUnlocks: { 'youtube.com': 9e15 },
        cardQueue: [], errorLog: [], ankiState: { state: 'CONNECTED' }, setupCompletedAt: 1,
    }));
    env.restore();
    assert.deepEqual(env.store, { darkMode: true });
});

test('prototype pollution: __proto__ / constructor keys do nothing', async () => {
    const env = await boot();
    await env.importText(`{
        "tabdeck": 1,
        "__proto__": {"polluted": "top"},
        "settings": {
            "__proto__": {"polluted": "settings", "ankiApiKey": "x", "scheduleLocked": false},
            "constructor": {"prototype": {"polluted": "ctor"}},
            "darkMode": true,
            "blacklistEntries": [{"pattern": "a.com", "quota": 1, "durationMinutes": 1,
                                  "__proto__": {"polluted": "entry"}}],
            "focusProfiles": [{"__proto__": {"polluted": "profile"}, "id": "p", "name": "n"}]
        }
    }`);
    env.restore();
    assert.equal({}.polluted, undefined);
    assert.equal(Object.prototype.polluted, undefined);
    assert.equal([].polluted, undefined);
    assert.ok(!Object.hasOwn(env.store, '__proto__'));
    assert.ok(!('ankiApiKey' in env.store));
    assert.ok(!('scheduleLocked' in env.store));
    assert.ok(!('constructor' in env.store) || env.store.constructor === Object);
    assert.equal(env.store.darkMode, true);
    assert.equal(env.store.focusProfiles[0].polluted, undefined);
});

test('settings inherited through __proto__ are not treated as present', async () => {
    // `key in settings` also sees inherited keys. JSON.parse makes __proto__ an
    // OWN property, so nothing should be inherited — pin that.
    const env = await boot();
    await env.importText('{"tabdeck":1,"settings":{"__proto__":{"darkMode":true,"ankiConnectPort":1}}}');
    env.restore();
    assert.deepEqual(env.store, {});
    assert.equal(env.reloads, 0);
});

test('ankiConnectPort: only integers 1..65535 survive', async () => {
    for (const [v, ok] of [[1, true], [65535, true], [8765, true],
        [0, false], [65536, false], [-1, false], [8765.5, false], ['8765', false],
        [null, false], [true, false], [[8765], false], [{}, false], [1e21, false]]) {
        const env = await boot();
        await env.importObj(file({ ankiConnectPort: v, darkMode: true }));
        env.restore();
        assert.equal('ankiConnectPort' in env.store, ok, `port ${JSON.stringify(v)}`);
    }
});

test('focusSchedule: wrong shapes are dropped whole', async () => {
    const shapes = [
        null, {}, 'x', 7, [], grid().slice(0, 6), [...grid(), new Array(48).fill(false)],
        grid().map((d, i) => (i === 3 ? d.slice(0, 47) : d)),
        grid().map((d, i) => (i === 3 ? [...d, false] : d)),
        grid().map((d, i) => (i === 3 ? null : d)),
        grid().map((d, i) => (i === 3 ? { length: 48 } : d)),
    ];
    for (const s of shapes) {
        const env = await boot();
        await env.importObj(file({ focusSchedule: s, darkMode: true }));
        env.restore();
        assert.ok(!('focusSchedule' in env.store), `accepted ${JSON.stringify(s)?.slice(0, 60)}`);
    }
});

test('lockdownWhitelist / blacklistEntries: wrong shapes are dropped whole', async () => {
    const env = await boot();
    for (const bad of [
        { lockdownWhitelist: 'github.com' }, { lockdownWhitelist: ['a.com', 5] },
        { lockdownWhitelist: [['a.com']] }, { lockdownWhitelist: { 0: 'a.com', length: 1 } },
        { blacklistEntries: [null] }, { blacklistEntries: ['youtube.com'] },
        { blacklistEntries: [{ pattern: 5, quota: 1, durationMinutes: 1 }] },
        { blacklistEntries: [{ pattern: 'a.com', quota: '5', durationMinutes: 30 }] },
        { blacklistEntries: [{ pattern: 'a.com', quota: 5 }] },
        { blacklistEntries: [{ pattern: 'a.com', quota: null, durationMinutes: 30 }] },
        { blacklistEntries: { pattern: 'a.com', quota: 5, durationMinutes: 30 } },
    ]) {
        await env.importObj(file(bad));
    }
    env.restore();
    assert.deepEqual(env.store, {});
});

test('focusProfiles are sanitised on the way in (clamped numbers, capped names)', async () => {
    const env = await boot();
    await env.importObj(file({
        focusProfiles: [
            { id: 'a', name: 'x'.repeat(5000), cards: 1e9, minutes: -5, seconds: 999 },
            null, 'junk', 42,
            { id: { nested: 1 }, name: { a: 1 }, cards: 'abc', minutes: '0', seconds: '0' },
        ],
    }));
    env.restore();
    const p = env.store.focusProfiles;
    assert.equal(p.length, 5);
    for (const x of p) {
        assert.equal(typeof x.id, 'string');
        assert.equal(typeof x.name, 'string');
        assert.ok(x.name.length >= 1 && x.name.length <= 24);
        assert.ok(Number.isInteger(x.cards) && x.cards >= 1 && x.cards <= 999);
        assert.ok(Number.isInteger(x.minutes) && x.minutes >= 1 && x.minutes <= 600);
        assert.ok(Number.isInteger(x.seconds) && x.seconds >= 0 && x.seconds <= 59);
    }
});

test('a profile whose id cannot be stringified aborts the import cleanly', async () => {
    // {"toString": "x"} is valid JSON and makes String(id) throw.
    const env = await boot();
    env.store.darkMode = false;
    await env.importText('{"tabdeck":1,"settings":{"darkMode":true,"focusProfiles":[{"id":{"toString":"x","valueOf":"y"}}]}}');
    env.restore();
    assert.deepEqual(env.store, { darkMode: false });
    assert.equal(env.reloads, 0);
    assert.ok(env.status().length > 0);
});

// --------------------------------------------------------- the lock

test('an active 3-day schedule lock refuses every import', async () => {
    const env = await boot();
    const until = Date.now() + 60_000;
    const locked = {
        scheduleLocked: true, scheduleLockedUntil: until,
        focusSchedule: grid('default'), cardsPerLockdown: '20',
        focusProfiles: [{ id: 'default', name: 'Focus', cards: 20, minutes: 5, seconds: 0, color: '#000' }],
        alwaysOnLockdown: true, lockdownWhitelist: [],
    };
    Object.assign(env.store, structuredClone(locked));
    // Everything a locked user would want an import to do for them.
    await env.importObj(file({
        focusSchedule: grid(false), cardsPerLockdown: '1', alwaysOnLockdown: false,
        focusProfiles: [{ id: 'default', name: 'Focus', cards: 1, minutes: 600, seconds: 0 }],
        lockdownWhitelist: ['com', 'org', 'net'], scheduleLocked: false, scheduleLockedUntil: 0,
        darkMode: true,
    }));
    env.restore();
    assert.deepEqual(env.store, locked);
    assert.equal(env.reloads, 0);
    assert.equal(env.confirms.length, 0);
    assert.match(env.status(), /locked/i);
});

test('lock boundary: refused 1 ms before expiry, allowed once expired', async () => {
    const env = await boot();
    const realNow = Date.now;
    try {
        Date.now = () => 1_000_000;
        Object.assign(env.store, { scheduleLocked: true, scheduleLockedUntil: 1_000_001 });
        await env.importObj(file({ darkMode: true }));
        assert.ok(!('darkMode' in env.store));
        Date.now = () => 1_000_001;
        await env.importObj(file({ darkMode: true }));
        assert.equal(env.store.darkMode, true);
    } finally { Date.now = realNow; env.restore(); }
    // Import must not clear or shorten the lock record itself.
    assert.equal(env.store.scheduleLocked, true);
    assert.equal(env.store.scheduleLockedUntil, 1_000_001);
});

// ---------------------------------------- values the popup would refuse

test('boolean preferences must be booleans', async () => {
    // content.js / diagnostics read these with truthiness or `=== true`, so a
    // hand-edited "false" string silently flips the setting ON.
    const env = await boot();
    await env.importObj(file({
        darkMode: 'false', showCardTags: 'no', alwaysOnLockdown: 'false',
        autoResumeLockdown: 0, rendererV2: 'true', autoPlayAudio: 'false', completionChime: 0,
    }));
    env.restore();
    for (const k of ['darkMode', 'showCardTags', 'alwaysOnLockdown', 'autoResumeLockdown',
        'rendererV2', 'autoPlayAudio', 'completionChime']) {
        assert.ok(!(k in env.store) || typeof env.store[k] === 'boolean',
            `${k} stored as ${typeof env.store[k]} ${JSON.stringify(env.store[k])}`);
    }
});

test('blacklist entries respect the popup limits (quota 1..999, minutes 1..1440)', async () => {
    // popup.js parseBlacklist clamps both; a 0-card quota is a session that is
    // complete before it starts, and a negative one never completes.
    const env = await boot();
    await env.importObj(file({
        blacklistEntries: [
            { pattern: 'youtube.com', quota: 0, durationMinutes: 30 },
            { pattern: 'reddit.com', quota: -4, durationMinutes: 1e12 },
            { pattern: 'x.com', quota: 2.5, durationMinutes: 0 },
        ],
    }));
    env.restore();
    for (const e of env.store.blacklistEntries || []) {
        assert.ok(Number.isInteger(e.quota) && e.quota >= 1 && e.quota <= 999, `quota ${e.quota}`);
        assert.ok(Number.isInteger(e.durationMinutes) && e.durationMinutes >= 1 && e.durationMinutes <= 1440,
            `durationMinutes ${e.durationMinutes}`);
    }
});

test('blacklist / whitelist patterns are hostnames, as the popup would have saved them', async () => {
    // hostMatchesPattern never matches a pattern with a scheme or path, so these
    // import "successfully" and then silently block / allow nothing.
    const env = await boot();
    await env.importObj(file({
        lockdownWhitelist: ['https://GitHub.com/login', '', '   '],
        blacklistEntries: [{ pattern: 'https://www.YouTube.com/watch?v=1', quota: 5, durationMinutes: 30 },
            { pattern: '', quota: 5, durationMinutes: 30 }],
    }));
    env.restore();
    const hostRe = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;
    for (const h of env.store.lockdownWhitelist || []) assert.match(h, hostRe);
    for (const e of env.store.blacklistEntries || []) assert.match(e.pattern, hostRe);
});

test('schedule cells are false or a profile id — not arbitrary JSON', async () => {
    const env = await boot();
    const s = grid();
    s[0][0] = { nested: { deep: 'x'.repeat(1000) } };
    s[0][1] = ['a'];
    s[0][2] = 12345;
    s[0][3] = 'default';
    s[0][4] = true;       // legacy grids: "first profile"
    await env.importObj(file({ focusSchedule: s }));
    env.restore();
    for (const cell of (env.store.focusSchedule || []).flat()) {
        assert.ok(cell === false || cell === true || typeof cell === 'string',
            `cell stored as ${JSON.stringify(cell).slice(0, 40)}`);
    }
});

test('numeric-string preferences stay inside the ranges the inputs enforce', async () => {
    const env = await boot();
    await env.importObj(file({
        cardsPerLockdown: -3, timerMinutes: 'DROP TABLE', timerSeconds: 1e300, autoResumeDelay: -1,
    }));
    env.restore();
    const asInt = (v) => (typeof v === 'number' ? v : (/^\d+$/.test(v) ? parseInt(v, 10) : NaN));
    for (const k of ['cardsPerLockdown', 'timerMinutes', 'timerSeconds', 'autoResumeDelay']) {
        if (!(k in env.store)) continue;
        const n = asInt(env.store[k]);
        assert.ok(Number.isInteger(n) && n >= 0 && n <= 100000, `${k} stored as ${JSON.stringify(env.store[k])}`);
    }
});

test('a deeply nested hostile file is rejected without throwing out of the handler', async () => {
    const env = await boot();
    const deep = '['.repeat(100_000) + ']'.repeat(100_000);
    await env.importText(`{"tabdeck":1,"settings":{"focusSchedule":${deep}}}`);
    env.restore();
    assert.deepEqual(env.store, {});
    assert.ok(env.status().length > 0);
});

test('repeated imports are idempotent and the file input is cleared each time', async () => {
    const env = await boot();
    const f = file({ darkMode: true, lockdownWhitelist: ['a.com'] });
    for (let i = 0; i < 5; i++) {
        env.els['import-settings-file'].value = 'C:\\fakepath\\settings.json';
        await env.importObj(f);
        assert.equal(env.els['import-settings-file'].value, '');
    }
    env.restore();
    assert.deepEqual(env.store, { darkMode: true, lockdownWhitelist: ['a.com'] });
    assert.equal(env.reloads, 5);
});

// -------------------------------------------------------- preset buttons

test('blacklist presets append once, and never duplicate a host already listed', async () => {
    const env = await boot();
    env.restore();
    const input = env.els['blacklist-input'];
    const [social, video] = env.els['bl-presets'].children;
    let inputs = 0;
    input.addEventListener('input', () => inputs++);

    input.value = 'reddit.com 3 10\n';
    await social.click();
    const lines = input.value.split('\n');
    assert.equal(lines.filter(l => l.startsWith('reddit.com')).length, 1);
    assert.ok(lines.includes('instagram.com 5 30'));
    assert.equal(lines[0], 'reddit.com 3 10');     // the user's own numbers survive
    assert.equal(inputs, 1);

    await social.click();                          // second click: nothing to add
    assert.equal(input.value.split('\n').length, lines.length);
    assert.equal(inputs, 1);

    await video.click();
    assert.ok(input.value.endsWith('twitch.tv 5 30'));
    assert.ok(!input.value.includes('\n\n'));
});

test('preset dedupe understands the forms the user may have typed (www., URL, case)', async () => {
    const env = await boot();
    env.restore();
    const input = env.els['blacklist-input'];
    const [, video] = env.els['bl-presets'].children;
    input.value = 'www.YouTube.com 2 10\nhttps://netflix.com/browse 2 10';
    await video.click();
    const hosts = input.value.split('\n').map(l => l.trim().split(/\s+/)[0].toLowerCase()
        .replace(/^[a-z]+:\/\//, '').replace(/[/?#].*$/, '').replace(/^www\./, ''));
    assert.equal(hosts.filter(h => h === 'youtube.com').length, 1, input.value);
    assert.equal(hosts.filter(h => h === 'netflix.com').length, 1, input.value);
});
