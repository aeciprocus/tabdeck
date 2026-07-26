// During a Focus session the card must never be delivered to a whitelisted
// tab. injectLockdownOverlay() deliberately skips whitelisted tabs, so such a
// tab never sets isLockdownActive — a SHOW_CARD sent there renders as the
// PASSIVE floating card instead of the Focus overlay. That was the reported
// bug: "focus mode activates on a whitelisted website, then passive mode
// activates". Worse, displayCurrentCard() then pinned lockedTabId to that tab,
// anchoring the whole session to a tab the overlay would never cover.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installChromeStub } from './chrome-stub.mjs';

installChromeStub();
const { displayCurrentCard } = await import('../background/session.js');

// Wire a tab table into the stub and record what gets sent where.
function withTabs(tabs) {
    const boot = installChromeStub();
    const sent = [];
    boot.chrome.tabs.query = async (q) => {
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
    return { ...boot, sent };
}

const focusSession = (over = {}) => ({
    v: 1, isTimerRunning: true, lockdownActive: true,
    lockdownCardsCompleted: 0, lockdownTotalCards: 5, lockedTabId: null,
    lockdownDebt: false, lockdownPauseUsed: false, lockdownPauseUntil: 0,
    blacklistActiveSession: null, scheduleEngaged: false, scheduleEmergencyUntil: 0,
    ...over,
});

const CARD = { cardId: 1, question: 'q', answer: 'a' };
const showCards = (sent) => sent.filter(s => s.msg.type === 'SHOW_CARD');

test('Focus: card skips the whitelisted active tab for a locked one', async () => {
    const { store, sent } = withTabs([
        { id: 1, url: 'https://mail.google.com/inbox', status: 'complete', active: true },
        { id: 2, url: 'https://news.example.com/', status: 'complete', active: false },
    ]);
    store.lockdownWhitelist = ['mail.google.com'];
    store.cardQueue = [CARD];
    store.sessionState = focusSession();

    await displayCurrentCard();

    const shown = showCards(sent);
    assert.equal(shown.length, 1, 'exactly one SHOW_CARD');
    assert.equal(shown[0].tabId, 2, 'card went to the locked tab, not the whitelisted one');
    assert.equal(store.sessionState.lockedTabId, 2, 'session pinned to the locked tab');
});

test('Focus: every tab whitelisted → no card shown anywhere', async () => {
    const { store, sent } = withTabs([
        { id: 1, url: 'https://mail.google.com/inbox', status: 'complete', active: true },
        { id: 2, url: 'https://docs.google.com/d/1', status: 'complete', active: false },
    ]);
    store.lockdownWhitelist = ['mail.google.com', 'docs.google.com'];
    store.cardQueue = [CARD];
    store.sessionState = focusSession();

    await displayCurrentCard();

    assert.equal(showCards(sent).length, 0, 'nothing to gate — no card anywhere');
    assert.equal(store.sessionState.lockedTabId, null, 'no tab pinned');
});

test('Focus: a stale pin onto a whitelisted tab is abandoned', async () => {
    // The user navigated the locked tab onto a whitelisted site.
    const { store, sent } = withTabs([
        { id: 1, url: 'https://mail.google.com/inbox', status: 'complete', active: false },
        { id: 2, url: 'https://news.example.com/', status: 'complete', active: true },
    ]);
    store.lockdownWhitelist = ['mail.google.com'];
    store.cardQueue = [CARD];
    store.sessionState = focusSession({ lockedTabId: 1 });

    await displayCurrentCard();

    const shown = showCards(sent);
    assert.equal(shown.length, 1);
    assert.equal(shown[0].tabId, 2, 're-pinned to a non-whitelisted tab');
});

test('passive mode ignores the whitelist entirely', async () => {
    // Outside Focus the whitelist has no meaning — the floating card is
    // allowed on whitelisted sites, which is the whole point of passive mode.
    const { store, sent } = withTabs([
        { id: 1, url: 'https://mail.google.com/inbox', status: 'complete', active: true },
    ]);
    store.lockdownWhitelist = ['mail.google.com'];
    store.cardQueue = [CARD];
    store.sessionState = focusSession({ lockdownActive: false, lockedTabId: null });

    await displayCurrentCard();

    const shown = showCards(sent);
    assert.equal(shown.length, 1, 'passive card still shows on a whitelisted site');
    assert.equal(shown[0].tabId, 1);
});
