// The "More" menu's collection operations. Each case pins the AnkiConnect
// call shape (action + params) the real add-on expects, and the advance flag
// that tells the router whether the on-screen card is now stale.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installChromeStub } from './chrome-stub.mjs';

installChromeStub();
await import('../background/anki/client.js');
const { performCardAction } = await import('../background/anki/card-actions.js');

// Swap AnkiClient.invoke for a recorder: every action's wire format is
// asserted without touching a real Anki.
function withAnki(handler) {
    const calls = [];
    const real = globalThis.AnkiClient.invoke;
    globalThis.AnkiClient.invoke = async (action, params) => {
        calls.push({ action, params });
        const r = handler(action, params);
        if (r && r.__throw) {
            const e = new Error(r.message || 'api error');
            e.name = 'AnkiClientError';
            e.kind = 'api-error';
            e.apiError = r.message;
            throw e;
        }
        return r;
    };
    return { calls, restore: () => { globalThis.AnkiClient.invoke = real; } };
}

test('flag: sets card.flags without the danger flag', async () => {
    const h = withAnki(() => [true]);
    try {
        const r = await performCardAction('flag', { cardId: 5, value: 3 });
        assert.equal(r.ok, true);
        assert.deepEqual(h.calls[0], {
            action: 'setSpecificValueOfCard',
            params: { card: 5, keys: ['flags'], newValues: [3] },
        });
        assert.match(r.message, /flagged/i);
    } finally { h.restore(); }
});

test('flag 0 reports clearing rather than setting', async () => {
    const h = withAnki(() => [true]);
    try {
        const r = await performCardAction('flag', { cardId: 5, value: 0 });
        assert.match(r.message, /cleared/i);
    } finally { h.restore(); }
});

test('suspendCard: suspends and advances', async () => {
    const h = withAnki(() => true);
    try {
        const r = await performCardAction('suspendCard', { cardId: 7 });
        assert.equal(r.ok, true);
        assert.equal(r.advance, true);
        assert.deepEqual(h.calls[0], { action: 'suspend', params: { cards: [7] } });
    } finally { h.restore(); }
});

test('suspendCard: already-suspended is success but does NOT advance', async () => {
    const h = withAnki(() => false); // AnkiConnect returns false in that case
    try {
        const r = await performCardAction('suspendCard', { cardId: 7 });
        assert.equal(r.ok, true);
        assert.ok(!r.advance);
        assert.match(r.message, /already/i);
    } finally { h.restore(); }
});

test('suspendNote: resolves the note, then all of its cards', async () => {
    const h = withAnki((action) => {
        if (action === 'findCards') return [11, 12, 13];
        if (action === 'suspend') return true;
        return null;
    });
    try {
        const r = await performCardAction('suspendNote', { cardId: 7, noteId: 99 });
        assert.equal(r.ok, true);
        assert.equal(r.advance, true);
        assert.deepEqual(h.calls[0], { action: 'findCards', params: { query: 'nid:99' } });
        assert.deepEqual(h.calls[1], { action: 'suspend', params: { cards: [11, 12, 13] } });
        assert.match(r.message, /3 cards/);
    } finally { h.restore(); }
});

test('markNote: toggles the "marked" tag off when already present', async () => {
    const h = withAnki((action) => {
        if (action === 'notesInfo') return [{ tags: ['marked', 'biology'] }];
        return null; // removeTags returns null on success
    });
    try {
        const r = await performCardAction('markNote', { cardId: 7, noteId: 99 });
        assert.equal(r.ok, true);
        assert.equal(h.calls[1].action, 'removeTags');
        assert.deepEqual(h.calls[1].params, { notes: [99], tags: 'marked' });
        assert.match(r.message, /removed/i);
    } finally { h.restore(); }
});

test('markNote: adds the tag when absent', async () => {
    const h = withAnki((action) => {
        if (action === 'notesInfo') return [{ tags: ['biology'] }];
        return null;
    });
    try {
        const r = await performCardAction('markNote', { cardId: 7, noteId: 99 });
        assert.equal(h.calls[1].action, 'addTags');
        assert.match(r.message, /marked/i);
    } finally { h.restore(); }
});

test('deleteNote: resolves the note id from the card when not supplied', async () => {
    const h = withAnki((action) => {
        if (action === 'cardsToNotes') return [4242];
        return null; // deleteNotes → void
    });
    try {
        const r = await performCardAction('deleteNote', { cardId: 7 });
        assert.equal(r.ok, true);
        assert.equal(r.advance, true);
        assert.deepEqual(h.calls[0], { action: 'cardsToNotes', params: { cards: [7] } });
        assert.deepEqual(h.calls[1], { action: 'deleteNotes', params: { notes: [4242] } });
    } finally { h.restore(); }
});

test('setDueDate: passes the raw days string Anki expects', async () => {
    const h = withAnki(() => null);
    try {
        const r = await performCardAction('setDueDate', { cardId: 7, value: '3-5' });
        assert.equal(r.ok, true);
        assert.deepEqual(h.calls[0], { action: 'setDueDate', params: { cards: [7], days: '3-5' } });
    } finally { h.restore(); }
});

test('setDueDate: empty input is rejected before any API call', async () => {
    const h = withAnki(() => null);
    try {
        const r = await performCardAction('setDueDate', { cardId: 7, value: '  ' });
        assert.equal(r.ok, false);
        assert.equal(h.calls.length, 0);
    } finally { h.restore(); }
});

test('forgetCard: resets and advances', async () => {
    const h = withAnki(() => null);
    try {
        const r = await performCardAction('forgetCard', { cardId: 7 });
        assert.equal(r.ok, true);
        assert.equal(r.advance, true);
        assert.deepEqual(h.calls[0], { action: 'forgetCards', params: { cards: [7] } });
    } finally { h.restore(); }
});

test('cardInfo: returns data and never advances the card', async () => {
    const info = { cardId: 7, deckName: 'D', modelName: 'Basic', interval: 4, reps: 2 };
    const h = withAnki(() => [info]);
    try {
        const r = await performCardAction('cardInfo', { cardId: 7 });
        assert.equal(r.ok, true);
        assert.equal(r.data.deckName, 'D');
        assert.ok(!r.advance);
    } finally { h.restore(); }
});

test('a failing API call surfaces as ok:false, not a throw', async () => {
    const h = withAnki(() => ({ __throw: true, message: 'deck was not found' }));
    try {
        const r = await performCardAction('forgetCard', { cardId: 7 });
        assert.equal(r.ok, false);
        assert.match(r.message, /couldn't/i);
    } finally { h.restore(); }
});

test('no card on screen → refuses without calling Anki', async () => {
    const h = withAnki(() => null);
    try {
        const r = await performCardAction('suspendCard', {});
        assert.equal(r.ok, false);
        assert.equal(h.calls.length, 0);
    } finally { h.restore(); }
});

test('unknown action is reported, not silently ignored', async () => {
    const h = withAnki(() => null);
    try {
        const r = await performCardAction('buryCard', { cardId: 7 });
        assert.equal(r.ok, false);
        assert.match(r.message, /unknown action/i);
        assert.equal(h.calls.length, 0);
    } finally { h.restore(); }
});
