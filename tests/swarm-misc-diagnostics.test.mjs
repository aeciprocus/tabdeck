// shared/diagnostics.js — beyond tests/diagnostics.test.mjs: the scrubbers'
// blind spots, the error log under abuse, and collect() over storage that is
// empty, corrupt, or full of private keys the report must never mention.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installChromeStub } from './chrome-stub.mjs';

installChromeStub();
await import('../shared/diagnostics.js');
const D = globalThis.Diagnostics;

// ------------------------------------------------------------------ scrub

test('scrub: non-string and empty input never throws', () => {
    assert.equal(D.scrub(null), '');
    assert.equal(D.scrub(undefined), '');
    assert.equal(D.scrub(''), '');
    assert.equal(D.scrub(0), '0');
    assert.equal(D.scrub(false), 'false');
    assert.equal(D.scrub({ a: 1 }), '[object Object]');
    assert.equal(D.scrub(Symbol('x')), 'Symbol(x)');
});

test('scrub: URL forms that do get redacted', () => {
    for (const s of [
        'HTTPS://Example.COM/A?q=secret', 'http://user:pw@example.com/', 'http://192.168.1.20:8765/x',
        'http://[::1]:8765/x', 'https://münchen.de/straße', 'https://example.com/日本語',
    ]) {
        assert.equal(D.scrub(s), '<url>', s);
    }
    assert.equal(D.scrub('a https://a.com/1 b https://b.com/2 c'), 'a <url> b <url> c');
    assert.equal(D.scrub('file:///Users/alice/secret.html'), '<path>');
    assert.equal(D.scrub('/home/alice/x and /Users/bob/y'), '<path>/x and <path>/y');
});

test('scrub: an OS account name containing a space is fully redacted', () => {
    // macOS and Windows both allow "John Smith" as the home folder name.
    assert.ok(!D.scrub('at /Users/John Smith/Desktop/ext/x.js:1').includes('Smith'));
    assert.ok(!D.scrub('at C:\\Users\\John Smith\\ext\\x.js:1').includes('Smith'));
});

test('scrub: only real loopback hosts are exempt from URL redaction', () => {
    // The exemption is `localhost\b` / `127.0.0.1\b`; "." is a word boundary,
    // so any host that merely STARTS with a loopback name sails through.
    for (const s of ['http://localhost.example.com/inbox/private', 'http://127.0.0.1.example.com/inbox/private',
        'https://localhost-mail.example.com/private']) {
        assert.ok(!D.scrub(`fetch ${s} failed`).includes('private'), D.scrub(s));
    }
});

test('scrub: browsing URLs on other schemes are redacted too', () => {
    for (const s of ['wss://chat.example.com/room/42', 'ftp://files.example.com/x', 'chrome://history/?q=secret']) {
        assert.ok(!/example\.com|secret/.test(D.scrub(`open ${s} failed`)), D.scrub(s));
    }
});

test('scrub: cost stays linear on long dotted input', () => {
    // recordError scrubs the WHOLE message before truncating to 300 chars, in
    // the service worker. The e-mail pattern restarts at every "." boundary.
    const s = 'a.'.repeat(10_000);
    const t0 = performance.now();
    D.scrub(s);
    const ms = performance.now() - t0;
    assert.ok(ms < 100, `scrub of a 20 KB string took ${Math.round(ms)} ms`);
});

// --------------------------------------------------------- scrubAnkiError

test('scrubAnkiError: unicode and nested-separator names are dropped', () => {
    assert.equal(D.scrubAnkiError('deck was not found: 日本語::語彙 🎴'), 'deck was not found: <name>');
    assert.equal(D.scrubAnkiError('model was not found: “Basic”'), 'model was not found: <name>');
    assert.equal(D.scrubAnkiError('deck was not found: a: b: c'), 'deck was not found: <name>');
    assert.equal(D.scrubAnkiError(''), '');
    assert.equal(D.scrubAnkiError(null), '');
});

test('scrubAnkiError: a multi-line message does not leak the name', () => {
    // `.` stops at a newline, so ": tail" is only stripped when the tail is one line.
    const out = D.scrubAnkiError('deck was not found: Japanese Core\nsecond line of the name');
    assert.ok(!out.includes('Japanese'), out);
    assert.ok(!out.includes('second line'), out);
});

// ------------------------------------------------------------- recordError

test('recordError: odd error values are stored as short strings, never throw', async () => {
    const { store } = installChromeStub();
    const circular = {}; circular.self = circular;
    for (const e of [null, undefined, 0, '', 'plain string https://a.example/x', 42, {}, circular,
        { message: { nested: true } }, { message: 12345 }, new Error(''), Symbol('s'), [], () => {}]) {
        await D.recordError('ctx', e);
    }
    const log = store[D.ERROR_LOG_KEY];
    assert.ok(log.length >= 1);
    for (const entry of log) {
        assert.equal(typeof entry.msg, 'string');
        assert.ok(entry.msg.length <= 300);
        assert.ok(!entry.msg.includes('a.example'));
        assert.doesNotThrow(() => JSON.stringify(entry));
    }
});

test('recordError: message and context are capped; stack keeps 3 scrubbed frames', async () => {
    const { store } = installChromeStub();
    const err = new Error('x'.repeat(5000));
    err.stack = ['Error: x', '    at a (https://mail.example.com/u/0/app.js:1:1)',
        '    at b (/Users/alice/ext/background/x.js:2:2)',
        '    at c (chrome-extension://abcdefghijklmnopabcdefghijklmnop/background/y.js:3:3)',
        '    at d (never.js:4:4)', '    at e (never.js:5:5)'].join('\n');
    await D.recordError('c'.repeat(500), err);
    const [e] = store[D.ERROR_LOG_KEY];
    assert.equal(e.msg.length, 300);
    assert.equal(e.ctx.length, 60);
    assert.equal(e.at.length, 3);
    const frames = e.at.join('\n');
    assert.ok(!/example\.com|alice|abcdefghijklmnop|never\.js/.test(frames), frames);
    assert.match(frames, /background\/y\.js:3:3/);
});

test('recordError: 60 un-awaited concurrent calls lose nothing and keep order', async () => {
    const { store } = installChromeStub();
    const ps = [];
    for (let i = 0; i < 60; i++) ps.push(D.recordError(`c${i}`, new Error(`m${i}`)));
    await Promise.all(ps);
    const log = store[D.ERROR_LOG_KEY];
    assert.equal(log.length, D.MAX_ERRORS);
    assert.deepEqual(log.map(e => e.ctx), Array.from({ length: 25 }, (_, i) => `c${35 + i}`));
});

test('recordError: a failed storage write does not poison later writes', async () => {
    const { store, chrome } = installChromeStub();
    const realSet = chrome.storage.local.set;
    chrome.storage.local.set = async () => { throw new Error('QUOTA_BYTES exceeded'); };
    await D.recordError('a', new Error('lost'));
    chrome.storage.local.set = realSet;
    await D.recordError('b', new Error('kept'));
    assert.deepEqual(store[D.ERROR_LOG_KEY].map(e => e.msg), ['kept']);
});

test('recordError: survives a corrupt stored log', async () => {
    for (const bad of ['a string', 42, { 0: 'x' }, null, [null, 'junk', 7]]) {
        const { store } = installChromeStub();
        store[D.ERROR_LOG_KEY] = bad;
        await D.recordError('ctx', new Error('fresh'));
        const log = store[D.ERROR_LOG_KEY];
        assert.ok(Array.isArray(log), JSON.stringify(bad));
        assert.equal(log[log.length - 1].msg, 'fresh');
    }
});

test('recordError: dedupe counts, refreshes the timestamp, and is per-context', async () => {
    const { store } = installChromeStub();
    await D.recordError('a', new Error('same'));
    const t1 = store[D.ERROR_LOG_KEY][0].t;
    await new Promise(r => setTimeout(r, 5));
    await D.recordError('a', new Error('same'));
    await D.recordError('a', new Error('same'));
    await D.recordError('b', new Error('same'));
    await D.recordError('a', new Error('same'));
    const log = store[D.ERROR_LOG_KEY];
    assert.deepEqual(log.map(e => [e.ctx, e.n]), [['a', 3], ['b', undefined], ['a', undefined]]);
    assert.ok(log[0].t > t1);
});

test('recordError with the Anki scrubber keeps deck names out of the log', async () => {
    const { store } = installChromeStub();
    await D.recordError('anki.changeDeck', { kind: 'api-error', message: 'deck was not found: Medicine::Step 1' },
        { scrubber: D.scrubAnkiError });
    assert.equal(store[D.ERROR_LOG_KEY][0].msg, 'deck was not found: <name>');
});

// ------------------------------------------------ handlers / ping / collect

test('installGlobalHandlers: wires both events, tolerates empty events, no-ops without a target', async () => {
    const { store } = installChromeStub();
    assert.equal(D.installGlobalHandlers(null), false);
    assert.equal(D.installGlobalHandlers({}), false);
    const handlers = {};
    assert.equal(D.installGlobalHandlers({ addEventListener: (t, fn) => { handlers[t] = fn; } }), true);
    handlers.error({ message: 'Script error at https://cdn.example.com/x.js' });
    handlers.error({ error: new TypeError('boom') });
    handlers.unhandledrejection({ reason: undefined });
    handlers.unhandledrejection({ reason: 'string reason' });
    await D.recordError('flush', new Error('last'));
    const log = store[D.ERROR_LOG_KEY];
    assert.deepEqual(log.map(e => e.ctx),
        ['worker.onerror', 'worker.onerror', 'worker.unhandledrejection', 'worker.unhandledrejection', 'flush']);
    assert.equal(log[0].msg, 'Script error at <url>');
    assert.equal(log[1].kind, 'TypeError');
});

test('pingWorker: every failure shape resolves false exactly once', async () => {
    const { chrome } = installChromeStub();
    chrome.runtime.sendMessage = () => { throw new Error('Extension context invalidated.'); };
    assert.equal(await D.pingWorker(50), false);
    chrome.runtime.sendMessage = (_m, cb) => cb(undefined);
    assert.equal(await D.pingWorker(50), false);
    chrome.runtime.sendMessage = (_m, cb) => cb({ pong: false });
    assert.equal(await D.pingWorker(50), false);
    chrome.runtime.sendMessage = (_m, cb) => cb('pong');
    assert.equal(await D.pingWorker(50), false);
    // Late answer after the timeout must not flip or re-resolve the result.
    let late;
    chrome.runtime.sendMessage = (_m, cb) => { late = cb; };
    assert.equal(await D.pingWorker(20), false);
    assert.doesNotThrow(() => late({ pong: true }));
    chrome.runtime.sendMessage = (_m, cb) => { cb({ pong: true }); cb(undefined); };
    assert.equal(await D.pingWorker(50), true);
});

test('collect: empty storage yields a complete, serialisable report', async () => {
    installChromeStub();
    const r = await D.collect({ ping: false });
    assert.equal(r.report, 1);
    assert.equal(r.anki.state, 'never-checked');
    assert.equal(r.anki.port, 8765);
    assert.equal(r.anki.apiKeySet, false);
    assert.equal(r.anki.checkedSecondsAgo, null);
    assert.equal(r.worker.responsive, null);
    assert.deepEqual(r.session, {});
    assert.deepEqual(r.errors, []);
    assert.equal(r.config.whitelistCount, 0);
    assert.equal(r.config.scheduleCells, 0);
    assert.equal(r.storage.keyCount, 0);
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(r)));
});

test('collect: corrupt storage types do not throw', async () => {
    const { store, chrome } = installChromeStub();
    Object.assign(store, {
        sessionState: 'not an object', ankiState: 'CONNECTED', errorLog: { not: 'array' },
        focusSchedule: 'x', lockdownWhitelist: 42, blacklistEntries: 'a.com 5 30\n\nb.com 1 1\n',
        focusProfiles: 'x', cardQueue: 'x', timerMinutes: null,
    });
    chrome.alarms.getAll = async () => { throw new Error('no alarms permission'); };
    const r = await D.collect({ ping: false });
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.worker.alarms, []);
    assert.equal(r.config.blacklistCount, 2);
    assert.equal(r.config.whitelistCount, 0);
    assert.equal(r.storage.cardQueueLength, 0);
});

test('collect: profile-id schedule grids are counted, never echoed', async () => {
    const { store } = installChromeStub();
    const g = Array.from({ length: 7 }, () => new Array(48).fill(false));
    g[1][18] = 'Therapy-appointments'; g[1][19] = 'Therapy-appointments'; g[6][0] = true;
    store.focusSchedule = g;
    const r = await D.collect({ ping: false });
    assert.equal(r.config.scheduleCells, 3);
    assert.ok(!JSON.stringify(r).includes('Therapy'));
});

test('collect: every other private key in storage stays out of the report', async () => {
    const { store } = installChromeStub();
    Object.assign(store, {
        // Real keys written elsewhere in the extension, each carrying user data.
        createDraft: { fields: { Front: 'DRAFT-CARD-TEXT' }, tags: 'TAG-SECRET' },
        createHandoff: { text: 'SELECTED-PAGE-TEXT' },
        ioEditorPayload: { pageUrl: 'https://bank.example.com/acct', dataUrl: 'data:image/png;base64,IMGDATA' },
        ankiCardState: { question: 'CARD-QUESTION', deckName: 'DECK-SECRET' },
        blacklistUnlocks: { 'adult-site.example': Date.now() + 1e6 },
        deckStatsCache: { names: ['DECK-SECRET'] },
        dailyStats: { date: '2026-12-18', reviewed: 9 },
        cardQueue: [{ question: 'CARD-QUESTION', tags: ['TAG-SECRET'], deckName: 'DECK-SECRET' }],
        selectedDeck: 'DECK-SECRET', createDeck: 'DECK-SECRET',
        focusProfiles: [{ id: 'p1', name: 'PROFILE-NAME', cards: 5 }],
        lockdownWhitelist: ['work-intranet.example'],
        blacklistEntries: [{ pattern: 'adult-site.example', quota: 5, durationMinutes: 30 }],
        ankiApiKey: 'APIKEY-SECRET',
        sessionState: {
            v: 1, lockdownActive: true, lockedTabId: 3,
            blacklistActiveSession: { pattern: 'adult-site.example', durationMinutes: 30, triggeringTabId: 3 },
        },
    });
    const json = JSON.stringify(await D.collect({ ping: false }));
    for (const s of ['DRAFT-CARD-TEXT', 'TAG-SECRET', 'SELECTED-PAGE-TEXT', 'bank.example.com', 'IMGDATA',
        'CARD-QUESTION', 'DECK-SECRET', 'adult-site.example', 'PROFILE-NAME', 'work-intranet.example',
        'APIKEY-SECRET']) {
        assert.ok(!json.includes(s), `report leaked ${s}`);
    }
});

test('collect: the report cannot be made to carry free text through numeric settings', async () => {
    // passiveInterval / focusQuota / autoResumeDelay are echoed raw. They are
    // strings in storage (input.value), and settings import accepts any string.
    const { store } = installChromeStub();
    Object.assign(store, {
        timerMinutes: 'https://private.example/path', timerSeconds: 'Deck::Name',
        cardsPerLockdown: 'card text', autoResumeDelay: 'someone@example.com', ankiConnectPort: 'not-a-port',
    });
    const json = JSON.stringify(await D.collect({ ping: false }));
    for (const s of ['private.example', 'Deck::Name', 'card text', 'someone@example.com', 'not-a-port']) {
        assert.ok(!json.includes(s), `report echoed ${s}`);
    }
});
