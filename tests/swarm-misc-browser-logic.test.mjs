// Pure logic that lives inside browser-only classic scripts (renderer/card.js,
// io-editor.js, popup.js, create.js). Those files are IIFEs wired to a DOM and
// cannot be imported, so each function under test is lifted out of the REAL
// source text by name and evaluated with its closure variables supplied. Nothing
// is re-implemented here: if the source changes, these tests see the change.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

// A function declared at `indent` runs to the first line that is exactly that
// indent + "}". Holds for this codebase's formatting; throws if a name is gone.
function lift(source, name, indent = '    ') {
    const lines = source.split('\n');
    const start = lines.findIndex(l => l.startsWith(`${indent}function ${name}(`)
        || l.startsWith(`${indent}async function ${name}(`));
    if (start < 0) throw new Error(`function ${name} not found — source moved?`);
    const end = lines.findIndex((l, i) => i > start && l === `${indent}}`);
    return lines.slice(start, end + 1).join('\n');
}
function build(source, names, { params = [], prelude = '' } = {}) {
    const body = `${prelude}\n${names.map(n => lift(source, n)).join('\n')}\nreturn { ${names.join(', ')} };`;
    return new Function(...params, body);
}

// =============================================================== renderer/card.js

const cardSrc = read('renderer/card.js');

// Stand-in for the one DOM use (div.innerHTML → textContent): tag strip + the
// common entities. Good enough for the inputs below; not a browser.
const fakeDocument = {
    createElement: () => ({
        _h: '',
        set innerHTML(v) { this._h = String(v); },
        get textContent() {
            return this._h.replace(/<[^>]*>/g, '')
                .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
                .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
        },
    }),
};
const card = build(cardSrc,
    ['makeStorageShim', 'escapeHTML', 'convertAnkiMathjax', 'replaceAudioMarkers', 'stripFieldToPlainText',
        'clozeExpectedAnswer', 'prepareTypeIn', 'diffChars', 'renderTypeDiff'],
    { params: ['document'], prelude: 'const TYPE_MARKER_RE = /\\[\\[type:([^\\]]+)\\]\\]/;' })(fakeDocument);

test('card.js: the lifted TYPE_MARKER_RE matches the source', () => {
    assert.ok(cardSrc.includes('const TYPE_MARKER_RE = /\\[\\[type:([^\\]]+)\\]\\]/;'));
});

test('escapeHTML: all five characters, repeated, and non-strings', () => {
    assert.equal(card.escapeHTML(`<a href="x" title='y'>&amp;</a>`),
        '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;amp;&lt;/a&gt;');
    assert.equal(card.escapeHTML(null), 'null');
    assert.equal(card.escapeHTML(0), '0');
    assert.equal(card.escapeHTML('日本語 🎴'), '日本語 🎴');
});

test('convertAnkiMathjax: inline, block, attribute spellings, several per card', () => {
    const c = card.convertAnkiMathjax;
    assert.equal(c('<anki-mathjax>x^2</anki-mathjax>'), '\\(x^2\\)');
    assert.equal(c('<anki-mathjax block="true">x</anki-mathjax>'), '\\[x\\]');
    assert.equal(c("<ANKI-MATHJAX BLOCK = 'true' >x</ANKI-MATHJAX>"), '\\[x\\]');
    assert.equal(c('<anki-mathjax block=true>x</anki-mathjax>'), '\\[x\\]');
    assert.equal(c('<anki-mathjax block="false">x</anki-mathjax>'), '\\(x\\)');
    assert.equal(c('a<anki-mathjax>1</anki-mathjax>b<anki-mathjax block="true">2\n3</anki-mathjax>c'),
        'a\\(1\\)b\\[2\n3\\]c');
    assert.equal(c('<anki-mathjax>\\frac{<b>a</b>}{b}</anki-mathjax>'), '\\(\\frac{a}{b}\\)');
    assert.equal(c('<anki-mathjax>unterminated'), '<anki-mathjax>unterminated');
    assert.equal(c(''), '');
});

test('convertAnkiMathjax: escaped TeX stays escaped, so it cannot turn into markup', () => {
    // The result is assigned to innerHTML. "a&lt;b" decoded to "a<b" opens a
    // <b> element and swallows the rest of the formula; "&lt;img onerror&gt;"
    // becomes a live tag. content.js (classic renderer) was fixed in bc3982f to
    // keep entities; this is the same transform in the v2 renderer.
    const out = card.convertAnkiMathjax('<anki-mathjax>a&lt;b \\text{&lt;img src=x onerror=alert(1)&gt;}</anki-mathjax>');
    assert.ok(!out.includes('<b'), out);
    assert.ok(!out.includes('<img'), out);
});

test('replaceAudioMarkers: q and a markers index straight into card.audio', () => {
    const audio = [{ filename: 'one.mp3' }, { filename: 'two.mp3' }];
    const out = card.replaceAudioMarkers('[anki:play:q:0] x [anki:play:a:1] y [anki:play:a:0]', audio);
    assert.deepEqual([...out.matchAll(/data-audio-src="([^"]*)"/g)].map(m => m[1]), ['one.mp3', 'two.mp3', 'one.mp3']);
});

test('replaceAudioMarkers: markers with no media (TTS, bad index) vanish quietly', () => {
    const audio = [{ filename: 'one.mp3' }];
    for (const a of [audio, [], undefined, null, [{}], [{ filename: '' }]]) {
        assert.equal(card.replaceAudioMarkers('a[anki:play:q:5]b[anki:play:a:99999999999999999999]c', a), 'abc');
    }
    assert.equal(card.replaceAudioMarkers('[anki:play:x:0][anki:play:q:-1][anki:play:q:]', audio),
        '[anki:play:x:0][anki:play:q:-1][anki:play:q:]');
});

test('replaceAudioMarkers: filenames cannot break out of the attribute', () => {
    const evil = '"><img src=x onerror=alert(1)>.mp3';
    for (const out of [card.replaceAudioMarkers('[anki:play:q:0]', [{ filename: evil }]),
        card.replaceAudioMarkers(`[sound:${evil}]`, []),
        card.replaceAudioMarkers(`[sound:${encodeURIComponent(evil)}]`, [])]) {
        assert.ok(!out.includes('<img'), out);
        assert.equal(out.match(/</g).length, 2, out);       // <button … </button> only
    }
});

test('replaceAudioMarkers: legacy [sound:] — percent-decoding, bad escapes, unicode, several', () => {
    const r = (s) => [...card.replaceAudioMarkers(s, []).matchAll(/data-audio-src="([^"]*)"/g)].map(m => m[1]);
    assert.deepEqual(r('[sound:a%20b.mp3]'), ['a b.mp3']);
    assert.deepEqual(r('[sound:100%.mp3]'), ['100%.mp3']);            // malformed escape: kept as-is
    assert.deepEqual(r('[sound:日本語.ogg][sound:b.mp3]'), ['日本語.ogg', 'b.mp3']);
    assert.deepEqual(r('[sound:]'), []);
    assert.deepEqual(r('no markers'), []);
});

test('clozeExpectedAnswer: picks the card\'s own cloze(s), drops hints and markup', () => {
    const c = card.clozeExpectedAnswer;
    assert.equal(c('{{c1::Paris}} is in {{c2::France}}', 0), 'Paris');
    assert.equal(c('{{c1::Paris}} is in {{c2::France}}', 1), 'France');
    assert.equal(c('{{c1::Paris::city}}', 0), 'Paris');
    assert.equal(c('{{c1::a}} and {{c1::b}}', 0), 'a, b');
    assert.equal(c('{{c1::<b>bold</b>&nbsp;x}}', 0), 'bold x');
    assert.equal(c('{{c1::multi\nline}}', 0), 'multi line');
    assert.equal(c('{{c10::ten}} {{c1::one}}', 9), 'ten');
    assert.equal(c('{{c1::東京}}', 0), '東京');
    assert.equal(c('no cloze', 0), '');
    assert.equal(c('', 0), '');
    assert.equal(c(null, 0), '');
    assert.equal(c('{{c1::}}', 0), '');
});

test('clozeExpectedAnswer: nested clozes (Anki ≥ 2.1.56) give the full outer text', () => {
    // Card 1 of "{{c1::Canberra was {{c2::founded}} in 1913}}" expects the whole
    // phrase. The non-greedy match stops at the INNER "}}".
    const field = '{{c1::Canberra was {{c2::founded}} in 1913}}';
    assert.equal(card.clozeExpectedAnswer(field, 0), 'Canberra was founded in 1913');
    assert.equal(card.clozeExpectedAnswer(field, 1), 'founded');
});

test('prepareTypeIn: no marker → inactive, stray answer-side markers removed', () => {
    const r = card.prepareTypeIn({ fields: {} }, 'Q', 'A [[type:Back]] end');
    assert.equal(r.state.active, false);
    assert.equal(r.question, 'Q');
    assert.equal(r.answer, 'A  end');
});

test('prepareTypeIn: plain, nc: and cloze: specs resolve the expected answer', () => {
    const fields = { Back: { value: '<div>Tōkyō&nbsp;</div>[sound:x.mp3]' }, Text: { value: '{{c1::a}} {{c2::b}}' } };
    let r = card.prepareTypeIn({ fields }, 'Q [[type:Back]]', 'Q [[type:Back]]<hr>A');
    assert.equal(r.state.active, true);
    assert.equal(r.state.expected, 'Tōkyō');
    assert.equal((r.question.match(/id="anki-type-input"/g) || []).length, 1);
    assert.equal((r.answer.match(/id="anki-type-diff"/g) || []).length, 1);
    assert.ok(!r.question.includes('[[type:') && !r.answer.includes('[[type:'));

    r = card.prepareTypeIn({ fields }, '[[type:nc:Back]]', '');
    assert.equal(r.state.expected, 'Tōkyō');
    r = card.prepareTypeIn({ fields, ord: 1 }, '[[type:cloze:Text]]', '[[type:cloze:Text]]');
    assert.equal(r.state.expected, 'b');
    r = card.prepareTypeIn({ fields }, '[[type:cloze:Text]]', '');     // ord missing → card 1
    assert.equal(r.state.expected, 'a');
});

test('prepareTypeIn: unknown field / missing fields / duplicate markers do not throw', () => {
    let r = card.prepareTypeIn({ fields: {} }, '[[type:Nope]]', '[[type:Nope]]');
    assert.equal(r.state.active, true);
    assert.equal(r.state.expected, '');
    r = card.prepareTypeIn({}, '[[type:Back]]', '');
    assert.equal(r.state.expected, '');
    r = card.prepareTypeIn({ fields: { Back: { value: 'x' } } }, '[[type:Back]] [[type:Back]]', '[[type:Back]][[type:Back]]');
    assert.equal((r.question.match(/id="anki-type-input"/g) || []).length, 1, 'one input, one id');
    assert.equal((r.answer.match(/id="anki-type-diff"/g) || []).length, 1);
    assert.ok(!r.question.includes('[[type:'));
});

test('prepareTypeIn: a field name with regex / replacement metacharacters is handled literally', () => {
    const fields = { 'Back $1 (x)': { value: 'ok' } };
    const r = card.prepareTypeIn({ fields }, 'a [[type:Back $1 (x)]] b', 'c [[type:Back $1 (x)]] d');
    assert.equal(r.state.expected, 'ok');
    assert.match(r.question, /^a <input [^>]*> b$/);
    assert.match(r.answer, /^c <div [^>]*><\/div> d$/);
});

const applyOps = (ops) => ({
    a: ops.filter(([o]) => o !== 'ins').map(([, c]) => c).join(''),
    b: ops.filter(([o]) => o !== 'del').map(([, c]) => c).join(''),
});

test('diffChars: ops always reconstruct both inputs (randomised)', () => {
    let seed = 42;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const alphabet = 'abcé日 ';
    for (let i = 0; i < 300; i++) {
        const mk = () => Array.from({ length: Math.floor(rnd() * 12) }, () => alphabet[Math.floor(rnd() * alphabet.length)]).join('');
        const a = mk(), b = mk();
        const ops = card.diffChars(a, b);
        assert.deepEqual(applyOps(ops), { a, b }, `${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
    }
});

test('diffChars: empty sides, identity, and an optimal alignment', () => {
    assert.deepEqual(card.diffChars('', ''), []);
    assert.deepEqual(card.diffChars('ab', ''), [['del', 'a'], ['del', 'b']]);
    assert.deepEqual(card.diffChars('', 'ab'), [['ins', 'a'], ['ins', 'b']]);
    assert.ok(card.diffChars('same', 'same').every(([o]) => o === 'eq'));
    assert.equal(card.diffChars('kitten', 'sitting').filter(([o]) => o === 'eq').length, 4);   // LCS "ittn"
});

test('diffChars: size cap boundary — 500×500 diffs, anything larger bails out with null', () => {
    const a = 'a'.repeat(500), b = 'b'.repeat(500);
    const ops = card.diffChars(a, b);
    assert.equal(ops.length, 1000);
    assert.equal(card.diffChars('a'.repeat(501), b), null);
    assert.equal(card.diffChars('a'.repeat(250_001), 'b'), null);
    // The widest allowed table: 250000×1 must not blow memory or time.
    const t0 = performance.now();
    assert.equal(card.diffChars('a'.repeat(250_000), 'a').filter(([o]) => o === 'eq').length, 1);
    assert.ok(performance.now() - t0 < 3000);
});

test('renderTypeDiff: exact match (after trim + NFC) is one green run', () => {
    const good = '<code class="anki-typeans"><span class="typeGood">café</span></code>';
    assert.equal(card.renderTypeDiff('café', 'café'), good);
    assert.equal(card.renderTypeDiff('  café \n', 'café'), good);
    assert.equal(card.renderTypeDiff('café', 'café'), good);          // decomposed vs composed
});

test('renderTypeDiff: nothing expected → nothing rendered; nothing typed → placeholder', () => {
    assert.equal(card.renderTypeDiff('anything', ''), '');
    assert.equal(card.renderTypeDiff('anything', null), '');
    assert.equal(card.renderTypeDiff('x', '   '), '');
    for (const typed of ['', null, undefined, '   ']) {
        const out = card.renderTypeDiff(typed, 'answer');
        assert.match(out, /typeBad">\(nothing typed\)</);
        assert.match(out, /typeMissed">answer</);
    }
});

test('renderTypeDiff: mismatches are marked, runs are coalesced, both lines read back', () => {
    const out = card.renderTypeDiff('Pariz', 'Paris');
    const [typedLine, expectedLine] = out.split('<br><span class="anki-typeans-arrow">⇩</span><br>');
    assert.equal(typedLine, '<code class="anki-typeans"><span class="typeGood">Pari</span><span class="typeBad">z</span></code>');
    assert.equal(expectedLine, '<code class="anki-typeans"><span class="typeGood">Pari</span><span class="typeMissed">s</span></code>');
    assert.match(card.renderTypeDiff('paris', 'Paris'), /typeBad">p</);          // case-sensitive, like Anki
});

test('renderTypeDiff: typed and expected text are always HTML-escaped', () => {
    for (const [t, e] of [['<img src=x onerror=1>', 'x'], ['x', '<script>alert(1)</script>'],
        ['"><b>', '"><i>'], ['a'.repeat(600) + '<b>', 'b'.repeat(600) + '<i>']]) {
        const out = card.renderTypeDiff(t, e);
        const stripped = out.replace(/<\/?(code|span|br)\b[^>]*>/g, '');
        assert.ok(!stripped.includes('<'), `${t} / ${e} → ${stripped.slice(0, 80)}`);
    }
});

test('renderTypeDiff: over the size cap falls back to whole-string red/grey', () => {
    const out = card.renderTypeDiff('a'.repeat(600), 'b'.repeat(600));
    assert.equal((out.match(/<span class="typeBad">/g) || []).length, 1);
    assert.equal((out.match(/<span class="typeMissed">/g) || []).length, 1);
});

test('renderTypeDiff: astral characters (emoji, rare kanji) are never split in half', () => {
    // The diff walks UTF-16 code units. 😀 and 😁 share their high surrogate, so
    // it is marked "equal" and each low surrogate lands alone in its own span —
    // the browser renders four U+FFFD boxes instead of two emoji.
    for (const [typed, expected] of [['😀', '😁'], ['𠮷野家', '𠮟野家'], ['a👍🏽', 'a👍🏿']]) {
        const out = card.renderTypeDiff(typed, expected);
        const texts = [...out.matchAll(/<span class="type\w+">([^<]*)<\/span>/g)].map(m => m[1]);
        for (const t of texts) {
            assert.ok(t.isWellFormed(), `lone surrogate in a span for ${typed} vs ${expected}`);
        }
    }
});

test('makeStorageShim: behaves like Storage for the Persistence pattern', () => {
    const flushed = [];
    const s = card.makeStorageShim({ a: '1' }, snap => flushed.push(snap));
    assert.equal(s.length, 1);
    assert.equal(s.getItem('a'), '1');
    assert.equal(s.getItem('missing'), null);
    s.setItem('b', 2);
    s.setItem(3, { x: 1 });
    assert.equal(s.getItem('b'), '2');
    assert.equal(s.getItem('3'), '[object Object]');
    assert.equal(s.key(0), 'a');
    assert.equal(s.key(99), null);
    assert.equal(s.key(-1), null);
    s.removeItem('a');
    s.removeItem('never-there');
    assert.equal(s.length, 2);
    s.clear();
    assert.equal(s.length, 0);
    assert.equal(flushed.length, 5);
    assert.deepEqual(flushed[0], { a: '1', b: '2' });
    assert.deepEqual(flushed[flushed.length - 1], {});
});

test('makeStorageShim: hostile keys and missing snapshots are inert', () => {
    for (const init of [undefined, null, {}]) assert.equal(card.makeStorageShim(init, () => {}).length, 0);
    let last;
    const s = card.makeStorageShim({}, snap => { last = snap; });
    s.setItem('__proto__', 'x');
    s.setItem('constructor', 'y');
    assert.equal(s.getItem('__proto__'), 'x');
    assert.equal({}.x, undefined);
    assert.equal(Object.getPrototypeOf(last), Object.prototype);
    // Mutating a flushed snapshot must not reach back into the shim.
    last.constructor = 'tampered';
    assert.equal(s.getItem('constructor'), 'y');
});

// ================================================================== io-editor.js

const ioSrc = read('io-editor.js');
const io = (rects, natW = 800, natH = 600) => build(ioSrc,
    ['svgRect', 'buildSvg', 'masksForNote', 'originalMask', 'normRect', 'hitTest'],
    { params: ['rects', 'natW', 'natH'], prelude: 'const fmt = (n) => Math.round(n * 100) / 100;' })(rects, natW, natH);
const rectTags = (svg) => [...svg.matchAll(/<rect ([^>]*)\/>/g)].map(m =>
    Object.fromEntries([...m[1].matchAll(/([\w-]+)="([^"]*)"/g)].map(a => [a[1], a[2]])));
const R3 = [{ x: 10, y: 20, w: 30, h: 40 }, { x: 100.126, y: 200.004, w: 50.555, h: 60.999 }, { x: 0, y: 0, w: 800, h: 600 }];
const UUID = 'abcdef0123456789abcdef0123456789';

test('io-editor: the lifted fmt matches the source', () => {
    assert.ok(ioSrc.includes('const fmt = (n) => Math.round(n * 100) / 100;'));
});

test('io-editor: Hide-All-Guess-One — Q shows every mask with exactly the tested one active', () => {
    const e = io(R3);
    for (let i = 1; i <= 3; i++) {
        const { q, a } = e.masksForNote(UUID, 'ao', i);
        const qr = rectTags(q), ar = rectTags(a);
        assert.equal(qr.length, 3);
        assert.deepEqual(qr.filter(r => r.class === 'qshape').map(r => r.id), [`${UUID}-ao-${i}`]);
        assert.equal(qr.find(r => r.class === 'qshape').fill, '#FF7E7E');
        assert.equal(ar.length, 2);
        assert.ok(!ar.some(r => r.id === `${UUID}-ao-${i}`), 'the answer must uncover the tested mask');
        assert.ok(ar.every(r => r.class === undefined && r.fill === '#FFEBA2'));
    }
});

test('io-editor: Hide-One-Guess-One — Q shows only the tested mask, A shows none', () => {
    const e = io(R3);
    for (let i = 1; i <= 3; i++) {
        const { q, a } = e.masksForNote(UUID, 'oa', i);
        assert.deepEqual(rectTags(q).map(r => [r.id, r.class]), [[`${UUID}-oa-${i}`, 'qshape']]);
        assert.equal(rectTags(a).length, 0);
    }
});

test('io-editor: the Original mask lists every shape once, none active, ids match the notes', () => {
    const o = rectTags(io(R3).originalMask(UUID, 'ao'));
    assert.deepEqual(o.map(r => r.id), [1, 2, 3].map(n => `${UUID}-ao-${n}`));
    assert.ok(o.every(r => r.class === undefined));
});

test('io-editor: SVG is well-formed, sized to the image, coordinates rounded to 2 dp', () => {
    const e = io(R3, 1234, 567);
    const svg = e.masksForNote(UUID, 'ao', 2).q;
    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="1234" height="567">\n/);
    assert.ok(svg.endsWith('</svg>'));
    assert.equal((svg.match(/<g>/g) || []).length, (svg.match(/<\/g>/g) || []).length);
    assert.equal((svg.match(/<svg/g) || []).length, 1);
    const r2 = rectTags(svg)[1];
    assert.deepEqual([r2.x, r2.y, r2.width, r2.height], ['100.13', '200', '50.56', '61']);
    // Must survive btoa(): createNotes base64s these with the Latin-1-only btoa.
    assert.doesNotThrow(() => btoa(svg));
    assert.doesNotThrow(() => btoa(e.originalMask(UUID, 'ao')));
});

test('io-editor: zero masks, one mask, out-of-range note index, 500 masks', () => {
    assert.equal(rectTags(io([]).originalMask(UUID, 'ao')).length, 0);
    assert.match(io([]).originalMask(UUID, 'ao'), /<title>Masks<\/title>\n <\/g>\n<\/svg>$/);
    const one = io([R3[0]]).masksForNote(UUID, 'ao', 1);
    assert.equal(rectTags(one.q).length, 1);
    assert.equal(rectTags(one.a).length, 0);
    const oob = io(R3).masksForNote(UUID, 'ao', 9);
    assert.equal(rectTags(oob.q).filter(r => r.class).length, 0);
    const many = Array.from({ length: 500 }, (_, i) => ({ x: i, y: i, w: 10, h: 10 }));
    const m = io(many).masksForNote(UUID, 'ao', 500);
    assert.equal(rectTags(m.q).length, 500);
    assert.equal(new Set(rectTags(m.q).map(r => r.id)).size, 500);
    assert.equal(rectTags(m.a).length, 499);
});

test('io-editor: normRect is direction-independent; hitTest prefers the top-most mask', () => {
    const e = io([{ x: 0, y: 0, w: 100, h: 100 }, { x: 50, y: 50, w: 100, h: 100 }]);
    const want = { x: 10, y: 20, w: 30, h: 40 };
    for (const [a, b] of [[{ x: 10, y: 20 }, { x: 40, y: 60 }], [{ x: 40, y: 60 }, { x: 10, y: 20 }],
        [{ x: 40, y: 20 }, { x: 10, y: 60 }], [{ x: 10, y: 60 }, { x: 40, y: 20 }]]) {
        assert.deepEqual(e.normRect(a, b), want);
    }
    assert.deepEqual(e.normRect({ x: 5, y: 5 }, { x: 5, y: 5 }), { x: 5, y: 5, w: 0, h: 0 });
    assert.equal(e.hitTest({ x: 75, y: 75 }), 1);       // overlap → last drawn
    assert.equal(e.hitTest({ x: 10, y: 10 }), 0);
    assert.equal(e.hitTest({ x: 150, y: 150 }), 1);     // inclusive far edge
    assert.equal(e.hitTest({ x: 0, y: 0 }), 0);         // inclusive near edge
    assert.equal(e.hitTest({ x: 151, y: 10 }), -1);
    assert.equal(io([]).hitTest({ x: 1, y: 1 }), -1);
});

// ====================================================================== popup.js

const popupSrc = read('popup.js');
const popup = build(popupSrc, ['isBlackNow', 'normalizeHost', 'parseWhitelist', 'parseBlacklist', 'blacklistToText'])();
const { hostMatchesPattern } = await import('../shared/url-match.js');

test('popup.normalizeHost: URLs, ports, www., wildcards and case reduce to the bare host', () => {
    const n = popup.normalizeHost;
    for (const [input, want] of [
        ['youtube.com', 'youtube.com'], ['  YouTube.COM  ', 'youtube.com'],
        ['https://www.youtube.com/watch?v=1#t', 'youtube.com'], ['HTTP://Example.com:8080/a/b', 'example.com'],
        ['*.example.com', 'example.com'], ['www.www.example.com', 'example.com'], ['*.www.example.com', 'example.com'],
        ['m.youtube.com', 'm.youtube.com'], ['localhost:3000', 'localhost'], ['192.168.0.1:8080/x', '192.168.0.1'],
        ['example.com?x=1', 'example.com'], ['example.com#frag', 'example.com'], ['a', 'a'], ['a-b.c-d.io', 'a-b.c-d.io'],
    ]) assert.equal(n(input), want, input);
    for (const junk of ['', '   ', null, undefined, '-', '.', 'exa mple.com', 'a_b.com', 'http://', '///', 'javascript:alert(1)',
        'user:pass@example.com', '[::1]', '<script>', 'a.com,b.com', '*.', '-a.com', 'a.com-']) {
        assert.equal(n(junk), '', String(junk));
    }
});

test('popup.normalizeHost: output is a fixed point and is matched by url-match', () => {
    for (const input of ['https://www.youtube.com/watch', 'Sub.Example.CO.UK:443', '*.reddit.com', 'localhost:3000']) {
        const h = popup.normalizeHost(input);
        assert.equal(popup.normalizeHost(h), h);
        assert.ok(hostMatchesPattern(`www.${h}`, h), `${h} does not match its own subdomain`);
    }
});

test('popup.normalizeHost: internationalised domains are kept (as punycode), not silently dropped', () => {
    // "bücher.de" pasted into the blacklist disappears on save with no message;
    // the page itself reports hostname "xn--bcher-kva.de".
    for (const [input, puny] of [['bücher.de', 'xn--bcher-kva.de'], ['https://www.münchen.de/rathaus', 'xn--mnchen-3ya.de'],
        ['例え.jp', 'xn--r8jz45g.jp']]) {
        assert.equal(popup.normalizeHost(input), puny, input);
    }
});

test('popup.parseWhitelist: one host per line, blanks / junk / CRLF tolerated', () => {
    assert.deepEqual(popup.parseWhitelist('github.com\r\n\r\n  https://docs.python.org/3/ \n???\n\nStackOverflow.com'),
        ['github.com', 'docs.python.org', 'stackoverflow.com']);
    assert.deepEqual(popup.parseWhitelist(''), []);
    assert.deepEqual(popup.parseWhitelist(null), []);
    assert.deepEqual(popup.parseWhitelist(undefined), []);
    assert.equal(popup.parseWhitelist('a.com\n'.repeat(50_000)).length, 50_000);
});

test('popup.parseBlacklist: defaults, clamps and separators', () => {
    const p = popup.parseBlacklist;
    assert.deepEqual(p('youtube.com'), [{ pattern: 'youtube.com', quota: 5, durationMinutes: 30 }]);
    assert.deepEqual(p('youtube.com 10 60'), [{ pattern: 'youtube.com', quota: 10, durationMinutes: 60 }]);
    assert.deepEqual(p('\tyoutube.com\t10\t60\r\n'), [{ pattern: 'youtube.com', quota: 10, durationMinutes: 60 }]);
    for (const [line, quota, durationMinutes] of [
        ['a.com 0 0', 5, 30], ['a.com -3 -9', 1, 1], ['a.com 5000 99999', 999, 1440], ['a.com abc def', 5, 30],
        ['a.com 2.9 7.9', 2, 7], ['a.com 1e3 1e3', 1, 1], ['a.com 12cards 45min', 12, 45], ['a.com 7', 7, 30],
        ['a.com 3 4 5 6', 3, 4], ['a.com Infinity NaN', 5, 30], ['a.com 0x10 010', 5, 10],
    ]) assert.deepEqual(p(line), [{ pattern: 'a.com', quota, durationMinutes }], line);
    assert.deepEqual(p(''), []);
    assert.deepEqual(p(null), []);
    assert.deepEqual(p('\n\n   \n??? 5 30\n'), []);
    assert.deepEqual(p('https://www.YouTube.com/watch?v=1 2 3'), [{ pattern: 'youtube.com', quota: 2, durationMinutes: 3 }]);
});

test('popup.parseBlacklist ∘ blacklistToText is the identity on saved entries', () => {
    const entries = [{ pattern: 'youtube.com', quota: 1, durationMinutes: 1 }, { pattern: 'x.com', quota: 999, durationMinutes: 1440 },
        { pattern: 'sub.example.co.uk', quota: 5, durationMinutes: 30 }];
    assert.deepEqual(popup.parseBlacklist(popup.blacklistToText(entries)), entries);
    assert.equal(popup.blacklistToText(null), '');
    assert.equal(popup.blacklistToText([]), '');
});

test('popup.isBlackNow: slot arithmetic at half-hour and day boundaries', (t) => {
    t.mock.timers.enable({ apis: ['Date'] });
    const grid = () => Array.from({ length: 7 }, () => new Array(48).fill(false));
    const at = (y, mo, d, h, mi, s = 0) => t.mock.timers.setTime(new Date(y, mo, d, h, mi, s).getTime());
    const g = grid();
    g[5][19] = 'p1';          // Friday 09:30–10:00
    g[6][0] = true;           // Saturday 00:00–00:30 (legacy boolean)
    g[0][47] = 'p2';          // Sunday 23:30–24:00
    // 2026-12-18 is a Friday.
    for (const [h, mi, s, want] of [[9, 29, 59, false], [9, 30, 0, true], [9, 59, 59, true], [10, 0, 0, false]]) {
        at(2026, 11, 18, h, mi, s);
        assert.equal(popup.isBlackNow(g), want, `Fri ${h}:${mi}:${s}`);
    }
    at(2026, 11, 18, 23, 59, 59); assert.equal(popup.isBlackNow(g), false);
    at(2026, 11, 19, 0, 0, 0); assert.equal(popup.isBlackNow(g), true);
    at(2026, 11, 19, 0, 30, 0); assert.equal(popup.isBlackNow(g), false);
    at(2026, 11, 20, 23, 30, 0); assert.equal(popup.isBlackNow(g), true);
    for (const bad of [null, undefined, [], 'x', grid().slice(1), { length: 7 }, [null, null, null, null, null, null, null]]) {
        assert.equal(popup.isBlackNow(bad), false);
    }
});

// ===================================================================== create.js

const createSrc = read('create.js');

test('create.highestCloze: highest number across all fields; ignores non-clozes', () => {
    const run = (...texts) => build(createSrc, ['highestCloze'], { params: ['editors'] })(
        () => texts.map(textContent => ({ textContent }))).highestCloze();
    assert.equal(run(), 0);
    assert.equal(run('plain', ''), 0);
    assert.equal(run('{{c1::a}} {{c3::b}}', '{{c2::c}}'), 3);
    assert.equal(run('{{c10::a}}{{c9::b}}'), 10);
    assert.equal(run('{{c::a}} {{C5::a}} {c7::a} {{c 8::a}} {{c4:a}}'), 0);
    assert.equal(run('{{c1::outer {{c2::inner}}}}'), 2);
    assert.equal(run('{{c007::a}}'), 7);
});

test('create.lastToken: the tag fragment being typed', () => {
    const run = (value) => build(createSrc, ['lastToken'], { params: ['tagsInput'] })({ value }).lastToken();
    assert.equal(run(''), '');
    assert.equal(run('anki'), 'anki');
    assert.equal(run('one two::thr'), 'two::thr');
    assert.equal(run('one '), '');
    assert.equal(run('日本語 語'), '語');
    assert.equal(run('a\tb\nc'), 'c');
});
