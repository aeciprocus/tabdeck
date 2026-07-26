// Guards the fix for the Anki crash:
//   reviewer.py after_answer → self.card.load() → AttributeError on None
// guiAnswerCard returns before Anki's answer op finishes; guiDeckReview goes
// through moveToState('overview'), whose Reviewer.cleanup() nulls reviewer.card
// out from under that pending callback. So the mirror must NOT call
// guiDeckReview while the reviewer already has a card up.
import { test } from 'node:test';
import assert from 'node:assert';
import { installChromeStub } from './chrome-stub.mjs';

installChromeStub();
const { getOrStartReview } = await import('../background/anki/mirror.js');

// Installed after the import: client.js attaches the real AnkiClient on load.
const calls = [];
let handler = () => null;
globalThis.AnkiClient = {
    invoke: async (action, params) => {
        calls.push(action);
        return handler(action, params);
    },
    noteResult: () => {},
};

test('reviewer already showing a card: never calls guiDeckReview', async () => {
    calls.length = 0;
    handler = (a) => a === 'guiCurrentCard'
        ? { cardId: 2, deckName: 'Chinese' } : null;

    const card = await getOrStartReview('Chinese', 1);
    assert.equal(card.cardId, 2);
    assert.ok(!calls.includes('guiDeckReview'), 'must not tear down a live reviewer');
});

test('subdeck counts as the reviewed deck', async () => {
    calls.length = 0;
    handler = (a) => a === 'guiCurrentCard'
        ? { cardId: 5, deckName: 'Chinese::HSK4' } : null;

    assert.equal((await getOrStartReview('Chinese', null)).cardId, 5);
    assert.ok(!calls.includes('guiDeckReview'));
});

test('reviewer still on the answered card: polls forward, no teardown', async () => {
    calls.length = 0;
    let n = 0;
    handler = (a) => {
        if (a !== 'guiCurrentCard') return null;
        // Anki's answer op is still in flight for the first two polls.
        return (++n <= 2)
            ? { cardId: 1, deckName: 'Chinese' }
            : { cardId: 7, deckName: 'Chinese' };
    };

    const card = await getOrStartReview('Chinese', 1);
    assert.equal(card.cardId, 7);
    assert.ok(!calls.includes('guiDeckReview'));
});

test('no card up: forces review mode as before', async () => {
    calls.length = 0;
    let started = false;
    handler = (a) => {
        if (a === 'guiDeckReview') { started = true; return true; }
        if (a === 'guiCurrentCard') {
            return started ? { cardId: 9, deckName: 'Chinese' } : null;
        }
        return null;
    };

    assert.equal((await getOrStartReview('Chinese', null)).cardId, 9);
    assert.ok(calls.includes('guiDeckReview'));
});

test('reviewer on a different deck: forces review mode', async () => {
    calls.length = 0;
    let started = false;
    handler = (a) => {
        if (a === 'guiDeckReview') { started = true; return true; }
        if (a === 'guiCurrentCard') {
            return started
                ? { cardId: 9, deckName: 'Chinese' }
                : { cardId: 3, deckName: 'Physics' };
        }
        return null;
    };

    assert.equal((await getOrStartReview('Chinese', null)).cardId, 9);
    assert.ok(calls.includes('guiDeckReview'));
});
