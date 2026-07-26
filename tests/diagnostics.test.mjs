// The "Copy diagnostics" report is pasted into public bug threads by testers,
// so its privacy contract (shared/diagnostics.js header) is a behavioural
// promise, not a comment: no browsing URLs, no deck/note-type names, no card
// content. These tests hold that line, and cover the two things that make the
// report trustworthy when it matters — a capped, deduped error log, and a
// report that still builds when the service worker is dead.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installChromeStub } from './chrome-stub.mjs';

installChromeStub();
await import('../shared/diagnostics.js');
const D = globalThis.Diagnostics;

// A fully-populated store: every key the report touches, each carrying the kind
// of value that must NOT appear in the output.
function seedStore(store) {
    store.sessionState = {
        v: 1, isTimerRunning: true, lockdownActive: true,
        lockdownCardsCompleted: 2, lockdownTotalCards: 5, lockedTabId: 7,
        lockdownDebt: false, lockdownPauseUsed: true, lockdownPauseUntil: 0,
        blacklistActiveSession: {
            pattern: 'youtube.com', durationMinutes: 30, triggeringTabId: 7,
        },
        scheduleEngaged: true, scheduleEmergencyUntil: 0,
    };
    store.ankiState = { state: 'CONNECTED', ankiConnectVersion: 6, checkedAt: Date.now() - 5000 };
    store.selectedDeck = 'Japanese::Core2k';
    store.createDeck = 'Japanese::Mining';
    store.lockdownWhitelist = ['github.com', 'stackoverflow.com'];
    // Real shape (popup.js parseBlacklist): the host is nested in an object,
    // which is the case a naive "redact top-level strings" collector would miss.
    store.blacklistEntries = [
        { pattern: 'youtube.com', quota: 5, durationMinutes: 30 },
        { pattern: 'twitter.com', quota: 3, durationMinutes: 15 },
    ];
    store.focusSchedule = { mon: [true, false, true], tue: [false, false, true] };
    store.focusProfiles = [{ id: 'a', name: 'Morning', cards: 20 }];
    store.cardQueue = [{ question: 'What is the capital of France?', answer: 'Paris' }];
    store.ankiApiKey = 'super-secret-key';
    store.lockdownDisclosureAcceptedAt = 1750000000000;
    store.timerMinutes = '5';
    store.timerSeconds = '0';
    store.cardsPerLockdown = '10';
}

test('scrub redacts page URLs, home paths and e-mails — but keeps loopback', () => {
    assert.equal(D.scrub('failed on https://www.reddit.com/r/Anki/x'), 'failed on <url>');
    assert.equal(D.scrub('POST http://127.0.0.1:8765 failed'), 'POST http://127.0.0.1:8765 failed');
    assert.equal(D.scrub('http://localhost:8765 refused'), 'http://localhost:8765 refused');
    // The OS account name is the identifying part and is what goes; the rest of
    // the path stays because it names the file that threw.
    assert.equal(D.scrub('at /Users/christian/Desktop/AnkiExtension/x.js'),
        'at <path>/Desktop/AnkiExtension/x.js');
    assert.equal(D.scrub('mail alice@example.com now'), 'mail <email> now');
    assert.equal(D.scrub('C:\\Users\\Christian\\ext'), '<path>\\ext');
    // Extension-id noise stripped so stack frames read as plain file paths.
    assert.equal(
        D.scrub('at chrome-extension://abcdefghijklmnopabcdefghijklmnop/background/session.js:12'),
        'at background/session.js:12');
});

test('scrubAnkiError keeps the phrase, drops the collection object', () => {
    assert.equal(D.scrubAnkiError('deck was not found: Japanese::Core2k'),
        'deck was not found: <name>');
    // Quoted or not, everything past the colon goes.
    assert.equal(D.scrubAnkiError("model was not found: 'Basic (and reversed)'"),
        'model was not found: <name>');
    // A quoted name with no colon still gets caught by the quote rule.
    assert.equal(D.scrubAnkiError('note type "Cloze" is invalid'),
        'note type "<name>" is invalid');
    // No embedded object → message survives intact.
    assert.equal(D.scrubAnkiError('cannot create note because it is a duplicate'),
        'cannot create note because it is a duplicate');
});

test('error log caps at MAX_ERRORS and keeps the newest', async () => {
    const { store } = installChromeStub();
    for (let i = 0; i < D.MAX_ERRORS + 10; i++) {
        await D.recordError('ctx', new Error(`boom ${i}`));
    }
    const log = store[D.ERROR_LOG_KEY];
    assert.equal(log.length, D.MAX_ERRORS);
    assert.match(log[log.length - 1].msg, /boom 34/);
});

test('repeated identical errors collapse into one counted entry', async () => {
    const { store } = installChromeStub();
    // The real case: Anki closed, passive timer retrying every 30 seconds.
    for (let i = 0; i < 5; i++) {
        await D.recordError('anki.guiCurrentCard', { kind: 'unreachable', message: 'Could not reach AnkiConnect' });
    }
    await D.recordError('anki.guiCurrentCard', { kind: 'timeout', message: 'AnkiConnect did not answer' });
    const log = store[D.ERROR_LOG_KEY];
    assert.equal(log.length, 2);
    assert.equal(log[0].n, 5);
    assert.equal(log[1].n, undefined);
});

test('recorded errors are scrubbed before they reach storage', async () => {
    const { store } = installChromeStub();
    await D.recordError('test', new Error('fetch https://mail.google.com/u/0 failed'));
    assert.equal(store[D.ERROR_LOG_KEY][0].msg, 'fetch <url> failed');
});

test('report carries no deck names, URLs, card content, or API key', async () => {
    const { store } = installChromeStub();
    seedStore(store);
    const json = JSON.stringify(await D.collect({ ping: false }));

    for (const secret of [
        'Japanese::Core2k',       // selected deck
        'Japanese::Mining',       // create-tab deck
        'youtube.com',            // blacklist entry AND the live blacklist session
        'github.com',             // whitelist entry
        'capital of France',      // card content
        'super-secret-key',       // AnkiConnect API key
        'Morning',                // user-named focus profile
    ]) {
        assert.ok(!json.includes(secret), `report leaked: ${secret}`);
    }
});

test('report still summarises what leaked values describe', async () => {
    const { store } = installChromeStub();
    seedStore(store);
    const r = await D.collect({ ping: false });

    assert.equal(r.config.deckSelected, true);
    assert.equal(r.config.whitelistCount, 2);
    assert.equal(r.config.blacklistCount, 2);
    assert.equal(r.config.scheduleCells, 3);
    assert.equal(r.config.focusProfiles, 1);
    assert.equal(r.config.apiKeySet, undefined);   // lives under anki, not config
    assert.equal(r.anki.apiKeySet, true);
    assert.equal(r.anki.state, 'CONNECTED');
    assert.equal(r.storage.cardQueueLength, 1);
    // The blacklist session is still visible AS a session — only its host is not.
    assert.equal(r.session.blacklistActiveSession.pattern, '<redacted>');
    assert.equal(r.session.blacklistActiveSession.durationMinutes, 30);
    assert.equal(r.session.lockdownActive, true);
    assert.equal(r.ext.version, '2.5');
    // Renderer is a user setting (Settings → Card display) defaulting to
    // classic. "Which renderer drew it" is the first triage question on a
    // display bug, so the report must track the setting in both directions.
    assert.equal(r.ext.renderer, 'classic');
    store.rendererV2 = true;
    assert.equal((await D.collect({ ping: false })).ext.renderer, 'v2');
});

test('report builds — and says so — when the worker never answers', async () => {
    const { store, chrome } = installChromeStub();
    seedStore(store);
    // Stub sendMessage never invokes the callback: a wedged/dead worker.
    const t0 = Date.now();
    const r = await D.collect();
    assert.equal(r.worker.responsive, false);
    assert.ok(Date.now() - t0 < 5000, 'ping must time out, not hang');
    assert.equal(r.ext.version, '2.5');  // the rest of the report is still there

    // ...and true when the router answers.
    chrome.runtime.sendMessage = (_msg, cb) => cb({ pong: true });
    assert.equal((await D.collect()).worker.responsive, true);
});
