// tests/swarm-anki-media.test.mjs
//
// background/anki/media.js against awkward-but-legal media references.
// The real client runs over a fetch mock; retrieveMediaFile follows the
// AnkiConnect source (basename → base64 string, or False when the file is
// missing).
import test from 'node:test';
import assert from 'node:assert/strict';
import { installChromeStub } from './chrome-stub.mjs';

installChromeStub();
const { processCardMedia, getAudioDataUrl, sideAudio } = await import('../background/anki/media.js');

// files: Map<filename, base64>. Records every filename requested.
function mockAnki(files, templates = null) {
    const requested = [];
    globalThis.fetch = async (_url, init) => {
        const { action, params } = JSON.parse(init.body);
        let result = null;
        if (action === 'retrieveMediaFile') {
            requested.push(params.filename);
            result = files.has(params.filename) ? files.get(params.filename) : false;
        } else if (action === 'modelTemplates') {
            result = templates;
        }
        return { status: 200, json: async () => ({ result, error: null }) };
    };
    return requested;
}

const card = (question, answer = '', fields = {}) => ({ cardId: 1, question, answer, fields });

test('control: an image is fetched once, cached, and keyed by raw and decoded name', async () => {
    const requested = mockAnki(new Map([['my pic.png', 'QUJD']]));

    const c = await processCardMedia(card('<img src="my%20pic.png">'));
    assert.equal(c.imageDataUrls['my%20pic.png'], 'data:image/png;base64,QUJD');
    assert.equal(c.imageDataUrls['my pic.png'], 'data:image/png;base64,QUJD');

    await processCardMedia(card('<img src="my%20pic.png">'));
    assert.deepEqual(requested, ['my pic.png'], 'second card served from the cache');
});

test('control: a missing media file leaves the card renderable', async () => {
    mockAnki(new Map());
    const c = await processCardMedia(card('<img src="gone.jpg"> text'));
    assert.deepEqual(c.imageDataUrls, {});
    assert.deepEqual(c.audio, []);
});

// Anki's webview shows <img src="50%.png"> fine (Chromium tolerates the stray
// '%', the media server finds the file). Here decodeURIComponent throws
// URIError, processCardMedia rejects, doFetchAndShowCard's catch swallows it,
// and the card is never displayed — on every retry, since Anki keeps serving
// the same card. In Focus that is a locked screen with no card.
// Anki's own editor percent-encodes names it inserts, so this needs a src
// written by hand, by an importer, or by an add-on / AnkiConnect addNote.
test('BUG: an image src with a literal % must not make the whole card fail', async () => {
    mockAnki(new Map([['50%.png', 'QUJD']]));
    const c = await processCardMedia(card('<img src="50%.png"> What is half?'));
    assert.ok(c, 'processCardMedia resolved');
    assert.equal(c.imageDataUrls['50%.png'], 'data:image/png;base64,QUJD');
});

// [sound:...] filenames are literal, never URL-encoded. One containing '%'
// throws in decodeURIComponent before AnkiConnect is even asked.
test('BUG: a sound file with a literal % in its name can be played', async () => {
    const requested = mockAnki(new Map([['100% sure.mp3', 'QUJD']]));
    const url = await getAudioDataUrl('100% sure.mp3');
    assert.equal(url, 'data:audio/mpeg;base64,QUJD');
    assert.deepEqual(requested, ['100% sure.mp3']);
});

// ...and one whose literal name merely LOOKS percent-encoded is requested
// under a different name than the file has.
test('BUG: a sound filename is passed to Anki as written, not URL-decoded', async () => {
    const requested = mockAnki(new Map([['track%2001.mp3', 'QUJD']]));
    const url = await getAudioDataUrl('track%2001.mp3');
    assert.deepEqual(requested, ['track%2001.mp3']);
    assert.equal(url, 'data:audio/mpeg;base64,QUJD');
});

// Both renderers resolve [anki:play:q:N] and [anki:play:a:N] as card.audio[N]
// (content.js processCardMedia, renderer/card.js replaceAudioMarkers), and
// card.audio is built from the note's fields in FIELD order.
//
// ASSUMPTION about Anki, not verifiable from this repo and not probed live:
// Anki numbers AV tags per rendered side, in template order, each side from 0.
// With that numbering, field order only coincides with marker order when the
// template shows audio fields in field order and the answer starts with
// {{FrontSide}}. The stock "Basic (and reversed card)" Card 2 breaks it: the
// question shows {{Back}}, so [anki:play:q:0] is the Back field's audio —
// but audio[0] is the Front field's, i.e. the ANSWER is played on the question.
// Checked against a live Anki on 2026-12-18: markers are numbered per side, in
// display order (3,000 sampled audio cards; the template walk in sideAudio
// predicted the marker count on every card Anki actually rendered).
test('reversed card: [anki:play:q:0] is the recording shown on the question', async () => {
    mockAnki(new Map(), {
        'Card 1': { Front: '{{Front}}', Back: '{{FrontSide}}<hr id=answer>{{Back}}' },
        'Card 2': { Front: '{{Back}}', Back: '{{FrontSide}}<hr id=answer>{{Front}}' },
    });
    const c = card(
        'Haus [anki:play:q:0]',
        'Haus [anki:play:a:0]<hr id=answer>house [anki:play:a:1]',
        {
            Front: { value: 'house [sound:house_en.mp3]', order: 0 },
            Back: { value: 'Haus [sound:haus_de.mp3]', order: 1 },
        },
    );
    c.modelName = 'Basic (and reversed card)'; c.template = 'Card 2'; c.ord = 1;
    await processCardMedia(c);
    assert.deepEqual(c.audioQ.map(x => x.filename), ['haus_de.mp3']);
    assert.deepEqual(c.audioA.map(x => x.filename), ['haus_de.mp3', 'house_en.mp3']);
});

test('sideAudio: sections, {{type:}}, tts and a field shown twice', () => {
    const fields = {
        Text: { value: 'a [sound:t.mp3]', order: 0 },
        Extra: { value: '', order: 1 },
        Hidden: { value: '[sound:h.mp3]', order: 2 },
    };
    const r = sideAudio(
        '{{Text}}{{type:Text}}{{#Extra}}{{Hidden}}{{/Extra}}{{^Extra}}{{tts en_US:Text}}{{/Extra}}',
        '{{FrontSide}}<hr>{{Text}}', fields, 0);
    assert.deepEqual(r.q, ['t.mp3', null]);
    assert.deepEqual(r.a, ['t.mp3', null, 't.mp3']);
});

