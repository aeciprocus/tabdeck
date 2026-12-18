// background/anki/media.js — media retrieval + the shared in-memory cache.
import { invokeAnkiConnect } from './invoke.js';

// In-memory cache for media files retrieved via AnkiConnect.
// Map<filename, dataUrl>. Bounded to MEDIA_CACHE_MAX entries with FIFO eviction
// (Map iteration order is insertion order, so the first key is the oldest).
const mediaCache = new Map();
const MEDIA_CACHE_MAX = 100;

function cachePut(name, dataUrl) {
    if (mediaCache.size >= MEDIA_CACHE_MAX) {
        const oldest = mediaCache.keys().next().value;
        if (oldest !== undefined) mediaCache.delete(oldest);
    }
    mediaCache.set(name, dataUrl);
}

// An <img src> is a URL, so "my%20pic.png" means the file "my pic.png" — but a
// file can also be literally named "50%.png", and decodeURIComponent throws on
// that. Never let a filename take the whole card down.
function safeDecode(name) {
    try { return decodeURIComponent(name); } catch (_) { return name; }
}

async function retrieve(name) {
    return (await invokeAnkiConnect('retrieveMediaFile', { filename: name })) || null;
}

// ---- Which recording does [anki:play:q:0] mean? ---------------------------
// Anki numbers a card's audio per SIDE, in the order it appears in the
// rendered side, starting from 0 on each side (checked against a live
// collection, 2026-12-18: a card with one [sound:] in one field can carry
// [anki:play:q:0] on the question and a:0, a:1 on the answer). It is not an
// index into the note's fields. AnkiConnect returns the markers but not the
// list they point into, so that list is rebuilt here by walking the card's
// template in order.
//
// Returns { q: [filename|null…], a: [filename|null…] }. A null is a
// text-to-speech tag: it uses up a number but has no file.
const SOUND_RE = /\[sound:([^\]]+)\]/g;
const SPECIAL_FIELDS = new Set(['Tags', 'Type', 'Deck', 'Subdeck', 'Card', 'CardFlag', 'FrontSide']);

function fieldIsEmpty(value) {
    return String(value || '').replace(/<\/?(?:br|div|p)\b[^>]*>|&nbsp;|\s/gi, '') === '';
}

export function sideAudio(frontTpl, backTpl, fields, ord = 0) {
    const value = (name) => fields?.[name]?.value ?? '';
    const walk = (tpl, side, front) => {
        const out = [];
        const hidden = []; // one entry per open {{#x}} / {{^x}} section
        const re = /\{\{([^{}]*)\}\}/g;
        let m;
        while ((m = re.exec(String(tpl || ''))) !== null) {
            const tag = m[1].trim();
            if (tag[0] === '#' || tag[0] === '^') {
                const empty = fieldIsEmpty(value(tag.slice(1).trim()));
                hidden.push(tag[0] === '#' ? empty : !empty);
                continue;
            }
            if (tag[0] === '/') { hidden.pop(); continue; }
            if (tag[0] === '!' || hidden.some(Boolean)) continue;
            if (tag === 'FrontSide') { if (side === 'a') out.push(...front); continue; }
            const parts = tag.split(':').map(x => x.trim());
            const name = parts[parts.length - 1];
            const filters = parts.slice(0, -1);
            if (SPECIAL_FIELDS.has(name) || !(name in (fields || {}))) continue;
            // {{type:Field}} draws an input, not the field's content.
            if (filters.some(f => f === 'type' || f.startsWith('type'))) continue;
            let text = value(name);
            if (filters.some(f => /^tts\b/.test(f))) {
                if (!fieldIsEmpty(text)) out.push(null);
                continue;
            }
            if (side === 'q' && filters.includes('cloze')) {
                // The active deletion is blanked on the question, and any
                // audio inside it with it.
                text = text.replace(new RegExp(`\\{\\{c${ord + 1}::[\\s\\S]*?\\}\\}`, 'g'), '');
            }
            let s;
            const sre = new RegExp(SOUND_RE.source, 'g');
            while ((s = sre.exec(text)) !== null) out.push(s[1]);
        }
        return out;
    };
    const q = walk(frontTpl, 'q', []);
    return { q, a: walk(backTpl, 'a', q) };
}

// Templates per note type, for the life of the worker. { modelName: [ {Front, Back}… ] }
const templateCache = new Map();
async function templatesFor(modelName) {
    if (!modelName) return null;
    if (templateCache.has(modelName)) return templateCache.get(modelName);
    const res = await invokeAnkiConnect('modelTemplates', { modelName });
    if (!res || typeof res !== 'object') return null; // not cached: try again next card
    const list = Object.entries(res).map(([name, t]) => ({ name, Front: t?.Front || '', Back: t?.Back || '' }));
    templateCache.set(modelName, list);
    return list;
}

// --- Media processor ---
export async function processCardMedia(card) {
    // 1. Extract Filenames using Regex
    const imgRegex = /<img[^>]+src=(["'])([^"']+)\1[^>]*>/gi;
    const soundRegex = /\[sound:([^\]]+)\]/g;

    const pictureFiles = new Set();
    const audioFiles = [];

    // Scan Question
    let match;
    while ((match = imgRegex.exec(card.question)) !== null) pictureFiles.add(match[2]);
    while ((match = soundRegex.exec(card.question)) !== null) audioFiles.push(match[1]);

    // Scan Answer
    while ((match = imgRegex.exec(card.answer)) !== null) pictureFiles.add(match[2]);
    while ((match = soundRegex.exec(card.answer)) !== null) audioFiles.push(match[1]);

    // Modern Anki strips [sound:...] out of the rendered question/answer HTML
    // and leaves [anki:play:q/a:N] markers instead — the actual filenames only
    // survive in the raw note *fields*. Scan them in field order so the marker
    // indexes resolve. (HTML-scanned files stay first for legacy templates
    // that render raw [sound:] tags.)
    if (card.fields && typeof card.fields === 'object') {
        const ordered = Object.values(card.fields)
            .filter(f => f && typeof f.value === 'string')
            .sort((a, b) => (a.order || 0) - (b.order || 0));
        for (const f of ordered) {
            let m;
            const re = /\[sound:([^\]]+)\]/g;
            while ((m = re.exec(f.value)) !== null) {
                if (!audioFiles.includes(m[1])) audioFiles.push(m[1]);
            }
        }
    }

    card.audio = audioFiles.map(f => ({ filename: f }));

    // Per-side lists for the [anki:play:q|a:N] markers (see sideAudio). When
    // the templates can't be read, the renderers fall back to card.audio[N],
    // which is right for the common front-then-back layout.
    try {
        const tpls = await templatesFor(card.modelName);
        if (tpls && tpls.length) {
            const ord = typeof card.ord === 'number' ? card.ord
                : (typeof card.fieldOrder === 'number' ? card.fieldOrder : 0);
            const t = tpls.find(x => x.name === card.template) || tpls[ord] || tpls[0];
            const sides = sideAudio(t.Front, t.Back, card.fields, ord);
            const wrap = (list) => list.map(f => (f ? { filename: f } : null));
            card.audioQ = wrap(sides.q);
            card.audioA = wrap(sides.a);
        }
    } catch (e) {
        console.warn('MEDIA: could not work out per-side audio:', e?.message || e);
    }
    card.imageDataUrls = {};

    // 2. Fetch Base64 for EVERY image found, going through the in-memory cache first.
    // guiCurrentCard returns filenames like "paste-123.jpg", NOT full paths.
    // Fetched concurrently: these are independent round-trips, and an Image
    // Occlusion card carrying several of them paid the full latency of each in
    // series before the card could render.
    await Promise.all([...pictureFiles].map(async (filename) => {
        const cleanName = safeDecode(filename).split('/').pop();

        let dataUrl = mediaCache.get(cleanName);
        if (!dataUrl) {
            const base64 = await retrieve(cleanName);
            if (base64) {
                const ext = cleanName.split('.').pop().toLowerCase();
                const mime = ext === 'svg' ? 'image/svg+xml' : `image/${ext}`;
                dataUrl = `data:${mime};base64,${base64}`;
                cachePut(cleanName, dataUrl);
            }
        }

        if (dataUrl) {
            // Store under both raw and decoded keys so the content script's lookup
            // succeeds whether the HTML used encoded or decoded src attrs.
            card.imageDataUrls[filename] = dataUrl;
            card.imageDataUrls[cleanName] = dataUrl;
        }
    }));

    return card;
}

function audioMimeFor(filename) {
    const ext = filename.split('.').pop().toLowerCase();
    return ext === 'mp3' ? 'audio/mpeg'
         : ext === 'm4a' ? 'audio/mp4'
         : ext === 'oga' || ext === 'opus' ? 'audio/ogg'
         : `audio/${ext}`;
}

// Resolve an Anki media filename to a playable data: URL via AnkiConnect's
// retrieveMediaFile, going through the shared in-memory cache.
//
// A [sound:...] name is the file's literal name, not a URL: "100% sure.mp3"
// and "track%2001.mp3" are asked for exactly as written. Only if Anki has no
// such file is the URL-decoded form tried (names that reached us through an
// encoded attribute).
export async function getAudioDataUrl(filename) {
    let cleanName = String(filename).split('/').pop();
    let dataUrl = mediaCache.get(cleanName);
    if (dataUrl) return dataUrl;

    let base64 = await retrieve(cleanName);
    if (!base64) {
        const decoded = safeDecode(cleanName);
        if (decoded !== cleanName) {
            dataUrl = mediaCache.get(decoded);
            if (dataUrl) return dataUrl;
            base64 = await retrieve(decoded);
            if (base64) cleanName = decoded;
        }
    }
    if (!base64) {
        console.warn('MEDIA: AnkiConnect could not retrieve audio file:', cleanName);
        return null;
    }
    dataUrl = `data:${audioMimeFor(cleanName)};base64,${base64}`;
    cachePut(cleanName, dataUrl);
    return dataUrl;
}
