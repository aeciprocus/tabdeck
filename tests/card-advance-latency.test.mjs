// The answer → next-card path used to spend 400ms asleep before it even asked
// Anki for the next card: a flat 250ms "slide-out animation" wait in
// answerCard, plus getCurrentCardAfterReview sleeping 150ms BEFORE its first
// poll. Both are replaced by an adaptive poll keyed on the just-answered card
// id. These tests pin the two properties that make that safe:
//   • fast path returns without sleeping at all
//   • a reviewer that hasn't advanced is still not re-rendered
// and the edge case that makes a hard filter wrong: Anki may legitimately
// re-serve the SAME card (Again on the last card in learning).
import test from 'node:test';
import assert from 'node:assert/strict';
import { installChromeStub } from './chrome-stub.mjs';

installChromeStub();
const { getCurrentCardAfterReview, undoViaGui } = await import('../background/anki/mirror.js');

// Drive guiCurrentCard through a scripted sequence and record sleep durations.
function scriptReviewer(responses) {
    const slept = [];
    globalThis.AnkiClient = {
        invoke: async (action) => {
            if (action !== 'guiCurrentCard' && action !== 'guiUndo') return null;
            if (action === 'guiUndo') return true;
            return responses.length ? responses.shift() : null;
        },
        noteResult: () => {},
    };
    const realTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms) => { slept.push(ms); return realTimeout(fn, 0); };
    return { slept, restore: () => { globalThis.setTimeout = realTimeout; } };
}

const CARD = (id) => ({ cardId: id, question: 'q', answer: 'a' });

test('next card already there → returned with zero sleeping', async () => {
    const { slept, restore } = scriptReviewer([CARD(2)]);
    try {
        const card = await getCurrentCardAfterReview(10, 150, 1);
        assert.equal(card.cardId, 2);
        assert.deepEqual(slept, [], 'polled before sleeping — no flat latency');
    } finally { restore(); }
});

test('reviewer not advanced yet → stale card is not re-rendered', async () => {
    // Anki still reports the just-answered card twice, then advances.
    const { slept, restore } = scriptReviewer([CARD(1), CARD(1), CARD(2)]);
    try {
        const card = await getCurrentCardAfterReview(10, 150, 1);
        assert.equal(card.cardId, 2, 'waited past the stale card');
        assert.equal(slept.length, 2, 'backed off once per stale poll');
    } finally { restore(); }
});

test('Anki genuinely re-serves the same card → accepted, not reported finished', async () => {
    // "Again" on the last card in learning: cardId never changes. A hard
    // exclusion filter would poll out and return null, ending the session.
    const { restore } = scriptReviewer(Array.from({ length: 12 }, () => CARD(1)));
    try {
        const card = await getCurrentCardAfterReview(10, 150, 1);
        assert.ok(card, 'must not report "deck finished"');
        assert.equal(card.cardId, 1);
    } finally { restore(); }
});

test('no card at all → still returns null', async () => {
    const { restore } = scriptReviewer([]);
    try {
        assert.equal(await getCurrentCardAfterReview(3, 150, null), null);
    } finally { restore(); }
});

test('undo checks before sleeping', async () => {
    // guiUndo, then guiCurrentCard already showing the restored card.
    const { slept, restore } = scriptReviewer([CARD(9)]);
    try {
        assert.equal(await undoViaGui(1), true);
        assert.deepEqual(slept, [], 'no pre-sleep on a fast undo');
    } finally { restore(); }
});
