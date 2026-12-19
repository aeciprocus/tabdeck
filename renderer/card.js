// renderer/card.js — bootstrap for the sandboxed card document.
//
// Runs in a unique opaque origin (manifest "sandbox"): no chrome.* APIs, no
// real storage, no same-origin anything. The parent overlay frame is the only
// peer. Lifecycle: fresh document PER CARD SIDE (the overlay recreates the
// iframe), matching Anki desktop's per-side page load so template JS written
// against that lifecycle (const redeclares, init-on-load, the Persistence
// pattern) behaves identically. Cross-side state comes from the storage shim,
// hydrated BEFORE card HTML is injected.
//
// The rendering pipeline is a faithful port of the proven legacy content.js
// renderer (anki-mathjax conversion, DIRECT card.audio[index] marker mapping,
// type-in diff, AnKing one-by-one) — behavior verified against real decks
// there; don't "improve" it without re-verifying.
//
// Message protocol (all messages carry the nonce from location.hash):
//   OUT → parent: ready / rendered {autoplayFiles, replayFiles} /
//                 audio {filename} / storage-sync {data} /
//                 type-input {value} / type-enter / key {key, mods}
//   IN  ← parent (event.source === window.parent only):
//                 render {payload} / key {key, mods}
//   payload = { side, question, answer, css, ord, fields, typedAnswer,
//               imageDataUrls, audio, storage, theme, mode, oneByOne }

(() => {
    'use strict';

    const nonce = (location.hash || '').replace(/^#/, '');
    const parentWin = window.parent;

    function send(msg) {
        parentWin.postMessage({ __ankiCard: true, nonce, ...msg }, '*');
    }

    // ---- Anki environment stubs ----
    // pycmd/bridgeCommand are the desktop app's Python IPC bridge; there is
    // nothing on the other end in a browser (AnkiWeb has the same limitation).
    // Two of its commands are the reviewer's own, and interactive note types
    // put them on their buttons ("Next" = pycmd("ans"), then pycmd("ease3")):
    // pass those on so such cards work as they do in Anki. A rating needs a
    // real click or key press in the card, so a template can't rate on load.
    function bridge(cmd) {
        const c = String(cmd || '');
        if (c === 'ans') send({ t: 'bridge', cmd: c });
        else if (/^ease[1-4]$/.test(c) && navigator.userActivation?.isActive) send({ t: 'bridge', cmd: c });
        return false;
    }
    window.pycmd = bridge;
    window.bridgeCommand = bridge;

    // ---- Storage shim ----
    // Sandboxed documents throw on localStorage/sessionStorage access. Deck JS
    // (notably the Anki-Persistence pattern) probes exactly these, so shim them
    // with in-memory Storage-alikes hydrated from the overlay's per-session
    // snapshot and synced back on every write.
    function makeStorageShim(initial, flush) {
        const data = new Map(Object.entries(initial || {}));
        const snap = () => Object.fromEntries(data);
        return {
            getItem: k => (data.has(String(k)) ? data.get(String(k)) : null),
            setItem: (k, v) => { data.set(String(k), String(v)); flush(snap()); },
            removeItem: k => { data.delete(String(k)); flush(snap()); },
            clear: () => { data.clear(); flush(snap()); },
            key: i => Array.from(data.keys())[i] ?? null,
            get length() { return data.size; },
        };
    }

    let storageFlushTimer = null;
    const storageState = { local: {}, session: {} };
    function flushStorage() {
        clearTimeout(storageFlushTimer);
        storageFlushTimer = setTimeout(() => {
            send({ t: 'storage-sync', data: storageState });
        }, 50);
    }

    function installStorageShims(snapshot) {
        storageState.local = { ...(snapshot?.local || {}) };
        storageState.session = { ...(snapshot?.session || {}) };
        const localShim = makeStorageShim(storageState.local, s => { storageState.local = s; flushStorage(); });
        const sessionShim = makeStorageShim(storageState.session, s => { storageState.session = s; flushStorage(); });
        for (const [name, shim] of [['localStorage', localShim], ['sessionStorage', sessionShim]]) {
            try {
                Object.defineProperty(window, name, { value: shim, configurable: true });
            } catch (_) { /* leave the throwing native accessor; decks try/catch it */ }
        }
    }

    // ---- Helpers ----
    function escapeHTML(s) {
        return String(s).replace(/[&<>"']/g, c => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
        }[c]));
    }

    function isEditableTarget(t) {
        return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' ||
            t.tagName === 'SELECT' || t.isContentEditable === true);
    }

    // ---- String-stage transforms (ported from legacy processCardMedia) ----

    // Convert <anki-mathjax> custom elements to LaTeX delimiters so the KaTeX
    // text-node walker picks them up downstream. Anki uses `block="true"` for
    // display math; default is inline.
    function convertAnkiMathjax(html) {
        return html.replace(
            /<anki-mathjax\b([^>]*)>([\s\S]*?)<\/anki-mathjax>/gi,
            (_m, attrs, inner) => {
                const isBlock = /\bblock\s*=\s*["']?\s*true\s*["']?/i.test(attrs);
                // Entities stay encoded: the HTML parser turns them back into
                // plain characters inside the text node, whereas decoding them
                // here would let "&lt;img ...&gt;" become real markup.
                const tex = inner.replace(/<[^>]+>/g, '');
                return isBlock ? `\\[${tex}\\]` : `\\(${tex}\\)`;
            }
        );
    }

    // [anki:play:q|a:N] markers and legacy [sound:...] → play buttons.
    // Anki numbers the markers per side, in display order. `sides` carries
    // those two lists ({ q, a }, rebuilt by the background — media.js
    // sideAudio); `audio`, every file in field order, is the fallback when
    // they are missing.
    function replaceAudioMarkers(html, audio, sides) {
        let out = html.replace(/\[anki:play:([qa]):(\d+)\]/g, (match, side, indexStr) => {
            const index = parseInt(indexStr, 10);
            const list = sides?.[side];
            const entry = (Array.isArray(list) && index < list.length) ? list[index] : audio?.[index];
            const filename = entry?.filename;
            if (filename) {
                return `<button class="anki-audio-button" data-audio-src="${escapeHTML(filename)}">&#9654;</button>`;
            }
            return '';
        });
        out = out.replace(/\[sound:(.+?)\]/g, (_match, filename) => {
            let decoded = filename;
            try { decoded = decodeURIComponent(filename); } catch (_) {}
            return `<button class="anki-audio-button" data-audio-src="${escapeHTML(decoded)}">&#9654;</button>`;
        });
        return out;
    }

    // ---- {{type:...}} (type-in-the-answer), ported from legacy ------------
    // Outside Anki's own reviewer a {{type:Field}} template renders as the
    // literal marker "[[type:Field]]". Swap it for a real input on the
    // question side; render Anki's green/red character diff on the answer.
    const TYPE_MARKER_RE = /\[\[type:([^\]]+)\]\]/;

    function stripFieldToPlainText(html) {
        const s = String(html || '').replace(/\[sound:[^\]]+\]/g, ' ');
        const div = document.createElement('div');
        div.innerHTML = s;
        return (div.textContent || '')
            .replace(/ /g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }

    function clozeExpectedAnswer(fieldValue, ord) {
        // Clozes can nest ("{{c1::Canberra was {{c2::founded}} in 1913}}"), so
        // match braces instead of stopping at the first "}}".
        const src = String(fieldValue || '');
        const answers = [];
        const stack = [];
        const open = /\{\{c(\d+)::/y;
        for (let i = 0; i < src.length;) {
            open.lastIndex = i;
            const m = open.exec(src);
            if (m) { stack.push({ num: parseInt(m[1], 10), start: i + m[0].length }); i += m[0].length; continue; }
            if (stack.length && src.startsWith('}}', i)) {
                const top = stack.pop();
                if (top.num === ord + 1) {
                    // Inner clozes contribute their text; a "::hint" does not.
                    let body = src.slice(top.start, i), prev;
                    do {
                        prev = body;
                        body = body.replace(/\{\{c\d+::([^{}]*?)(?:::[^{}]*?)?\}\}/g, '$1');
                    } while (body !== prev);
                    answers.push(body.split('::')[0]);
                }
                i += 2;
                continue;
            }
            i++;
        }
        return answers.map(stripFieldToPlainText).filter(Boolean).join(', ');
    }

    function prepareTypeIn(payload, qHtml, aHtml) {
        const state = { active: false, expected: '' };
        const stripAll = (h) => h.replace(new RegExp(TYPE_MARKER_RE.source, 'g'), '');

        const m = qHtml.match(TYPE_MARKER_RE);
        if (!m) return { question: stripAll(qHtml), answer: stripAll(aHtml), state };

        let spec = m[1];
        let isCloze = false;
        if (spec.startsWith('cloze:')) { isCloze = true; spec = spec.slice('cloze:'.length); }
        if (spec.startsWith('nc:')) spec = spec.slice('nc:'.length);

        const fieldVal = payload.fields?.[spec]?.value;
        state.expected = isCloze
            ? clozeExpectedAnswer(fieldVal, payload.ord || 0)
            : stripFieldToPlainText(fieldVal);
        state.active = true;

        const inputHtml =
            '<input type="text" id="anki-type-input" class="anki-type-input" ' +
            'autocomplete="off" autocapitalize="off" spellcheck="false" ' +
            'placeholder="Type the answer, then Enter">';
        const question = stripAll(qHtml.replace(TYPE_MARKER_RE, inputHtml));
        const answer = stripAll(aHtml.replace(
            TYPE_MARKER_RE, '<div id="anki-type-diff" class="anki-type-diff"></div>'));
        return { question, answer, state };
    }

    // Character-level LCS diff between typed and expected ([op, char] pairs;
    // null when pathologically long).
    function diffChars(a, b) {
        const n = a.length, mLen = b.length;
        if (n * mLen > 250000) return null;
        const dp = Array.from({ length: n + 1 }, () => new Uint16Array(mLen + 1));
        for (let i = n - 1; i >= 0; i--) {
            for (let j = mLen - 1; j >= 0; j--) {
                dp[i][j] = a[i] === b[j]
                    ? dp[i + 1][j + 1] + 1
                    : Math.max(dp[i + 1][j], dp[i][j + 1]);
            }
        }
        const ops = [];
        let i = 0, j = 0;
        while (i < n && j < mLen) {
            if (a[i] === b[j]) { ops.push(['eq', a[i]]); i++; j++; }
            else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push(['del', a[i]]); i++; }
            else { ops.push(['ins', b[j]]); j++; }
        }
        while (i < n) ops.push(['del', a[i++]]);
        while (j < mLen) ops.push(['ins', b[j++]]);
        return ops;
    }

    function renderTypeDiff(typedRaw, expectedRaw) {
        const norm = (s) => String(s || '').normalize('NFC').trim();
        const typed = norm(typedRaw);
        const expected = norm(expectedRaw);
        if (!expected) return '';

        if (typed === expected) {
            return `<code class="anki-typeans"><span class="typeGood">${escapeHTML(typed)}</span></code>`;
        }

        const span = (cls, text) => text ? `<span class="${cls}">${escapeHTML(text)}</span>` : '';
        let typedLine = '';
        let expectedLine = '';
        // By code point, not UTF-16 unit: two emoji that share a high surrogate
        // would otherwise be split across spans and render as broken boxes.
        const ops = diffChars(Array.from(typed), Array.from(expected));
        if (!ops) {
            typedLine = span('typeBad', typed || '(nothing typed)');
            expectedLine = span('typeMissed', expected);
        } else {
            // Coalesce runs so we emit one span per run, not one per character.
            let tBuf = '', tCls = '', eBuf = '', eCls = '';
            const flushT = () => { typedLine += span(tCls, tBuf); tBuf = ''; };
            const flushE = () => { expectedLine += span(eCls, eBuf); eBuf = ''; };
            for (const [op, ch] of ops) {
                if (op === 'eq' || op === 'del') {
                    const cls = op === 'eq' ? 'typeGood' : 'typeBad';
                    if (cls !== tCls) { flushT(); tCls = cls; }
                    tBuf += ch;
                }
                if (op === 'eq' || op === 'ins') {
                    const cls = op === 'eq' ? 'typeGood' : 'typeMissed';
                    if (cls !== eCls) { flushE(); eCls = cls; }
                    eBuf += ch;
                }
            }
            flushT(); flushE();
            if (!typed) typedLine = span('typeBad', '(nothing typed)');
        }
        return `<code class="anki-typeans">${typedLine}</code>` +
               '<br><span class="anki-typeans-arrow">⇩</span><br>' +
               `<code class="anki-typeans">${expectedLine}</code>`;
    }

    // ---- AnKing Cloze "One by One" (faithful port of the legacy port) ----
    // Adapted from AnKing Note Types (AGPL-3.0), (c) AnKing contributors:
    // https://github.com/AnKing-VIP/AnKing-Note-Types
    // Wraps each `.cloze` inside #anki-answer into a clickable replacer +
    // hidden content; N / Shift+N / `,` / click / Alt+click reveal.
    function setupAnkingOneByOne(opts = {}) {
        const hider = opts.hider || (() => '👑');
        const SEP = "<span class='ank-1by1-sep'> </span>";

        const answerEl = document.getElementById('anki-answer');
        if (!answerEl) return { dispose: () => {} };

        const hints = [];
        const questionEl = document.getElementById('anki-question');
        if (questionEl) {
            questionEl.querySelectorAll('.cloze').forEach(c => {
                const inner = c.innerHTML.trim();
                hints.push((inner === '' || inner === '[...]') ? '' : inner);
            });
        }

        if (!document.getElementById('anking-1by1-style')) {
            const s = document.createElement('style');
            s.id = 'anking-1by1-style';
            s.textContent = `
                .cloze.one-by-one { cursor: pointer; }
                .cloze-replacer { cursor: pointer; }
                .cloze-replacer:hover { opacity: 0.75; }
                .cloze-hidden { display: none; }
                .cloze-replacer .ank-1by1-sep { display: none; }
                #extra.ank-1by1-hidden { display: none; }
                .cloze.one-by-one {
                    background: rgba(255, 193, 7, 0.18);
                    border-radius: 3px;
                    padding: 0 2px;
                }
                .cloze-replacer.cloze-hint { font-style: italic; opacity: 0.85; }
            `;
            document.head.appendChild(s);
        }

        const clozeElOf = (n) => {
            while (n && !n.classList?.contains('cloze')) n = n.parentElement;
            return n;
        };

        const maybeRevealExtra = () => {
            if (answerEl.querySelectorAll('.cloze-hidden').length === 0) {
                const extra = document.getElementById('extra');
                if (extra) extra.classList.remove('ank-1by1-hidden');
            }
        };

        const revealCloze = (cloze) => {
            const r = cloze.getElementsByClassName('cloze-replacer')[0];
            const h = cloze.getElementsByClassName('cloze-hidden')[0];
            if (!r || !h) return;
            cloze.removeChild(r);
            cloze.removeChild(h);
            while (h.firstChild) cloze.appendChild(h.firstChild);
            maybeRevealExtra();
        };

        const setRangeEndBefore = (range, node, regex) => {
            if (node.nodeType === Node.TEXT_NODE) {
                const m = node.textContent.match(regex);
                if (m) {
                    if (m.index === 0) {
                        let cur = node;
                        while (cur && !cur.previousSibling) cur = cur.parentElement;
                        if (!cur) return false;
                        range.setEndBefore(cur);
                    } else {
                        range.setEnd(node, m.index);
                    }
                    return true;
                }
                return false;
            }
            if (node.tagName === 'IMG' || node.tagName === 'MJX-CONTAINER') {
                range.setEndBefore(node);
                return true;
            }
            for (const child of node.childNodes) {
                if (setRangeEndBefore(range, child, regex)) return true;
            }
            return false;
        };

        const revealClozeWord = (cloze) => {
            const r = cloze.getElementsByClassName('cloze-replacer')[0];
            const h = cloze.getElementsByClassName('cloze-hidden')[0];
            if (!r || !h) return;

            // Extract leading whitespace
            let range = document.createRange();
            range.setStart(h, 0);
            if (!setRangeEndBefore(range, h, /\S/)) range.setEnd(h, h.childNodes.length);
            cloze.insertBefore(range.extractContents(), r);

            // Extract first word
            range = document.createRange();
            range.setStart(h, 0);
            const more = setRangeEndBefore(range, h, /\s/);
            if (!more) range.setEnd(h, h.childNodes.length);
            cloze.insertBefore(range.extractContents(), r);

            if (!more) {
                cloze.removeChild(r);
                cloze.removeChild(h);
                maybeRevealExtra();
                return;
            }
            r.innerHTML = hider(h) + SEP;
            r.classList.remove('cloze-hint');
        };

        const onClozeClick = (ev) => {
            const cloze = clozeElOf(ev.currentTarget);
            if (!cloze) return;
            if (!ev.altKey) revealCloze(cloze);
            else revealClozeWord(cloze);
            ev.stopPropagation();
            ev.preventDefault();
        };

        const wrapped = [];

        const hideAllCloze = (initial) => {
            const clozes = answerEl.querySelectorAll('.cloze');
            let i = 0;
            clozes.forEach(cloze => {
                if (cloze.getElementsByClassName('cloze-hidden')[0]) revealCloze(cloze);
                if (cloze.offsetWidth === 0) return;

                const r = document.createElement('span');
                const h = document.createElement('span');
                r.classList.add('cloze-replacer');
                h.classList.add('cloze-hidden');
                while (cloze.firstChild) h.appendChild(cloze.firstChild);
                cloze.appendChild(r);
                cloze.appendChild(h);

                if (hints[i]) {
                    r.classList.add('cloze-hint');
                    r.innerHTML = hints[i] + SEP;
                } else {
                    r.innerHTML = hider(h) + SEP;
                }
                i++;

                if (initial) {
                    cloze.addEventListener('click', onClozeClick);
                    cloze.addEventListener('touchend', onClozeClick);
                    cloze.classList.add('one-by-one');
                    wrapped.push(cloze);
                }
            });
            const extra = document.getElementById('extra');
            if (extra) extra.classList.add('ank-1by1-hidden');
        };

        const revealNext = (mode = 'cloze') => {
            const next = answerEl.querySelector('.cloze-hidden');
            if (!next) return;
            const cloze = clozeElOf(next);
            if (!cloze) return;
            if (mode === 'word') revealClozeWord(cloze);
            else revealCloze(cloze);
        };

        const toggleAll = () => {
            const hidden = answerEl.querySelectorAll('.cloze-hidden');
            if (hidden.length > 0) {
                hidden.forEach(el => {
                    const c = clozeElOf(el);
                    if (c) revealCloze(c);
                });
            } else {
                hideAllCloze(false);
            }
        };

        hideAllCloze(true);

        const onKey = (e) => {
            if (isEditableTarget(e.target)) return;
            const k = e.key?.toLowerCase();
            if (k === 'n' && !e.ctrlKey && !e.metaKey && !e.altKey) {
                if (e.shiftKey) revealNext('word');
                else            revealNext('cloze');
                e.preventDefault();
                e.stopPropagation();
            } else if (e.key === ',' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
                toggleAll();
                e.preventDefault();
                e.stopPropagation();
            }
        };
        document.addEventListener('keydown', onKey, true);

        return { revealNext, toggleAll, hideAll: () => hideAllCloze(false), dispose: () => {} };
    }

    // ---- Misc pipeline stages ----

    function rewriteImages(root, imageDataUrls) {
        if (!imageDataUrls) return;
        root.querySelectorAll('img[src]').forEach(img => {
            const raw = img.getAttribute('src');
            let decoded = raw;
            try { decoded = decodeURIComponent(raw); } catch (_) {}
            const base = decoded.split('/').pop();
            const hit = imageDataUrls[raw] ?? imageDataUrls[decoded] ?? imageDataUrls[base];
            if (hit) img.src = hit;
        });
    }

    // Minimal math pass: Anki's MathJax delimiters \( \) \[ \] plus the legacy
    // [$] [/$] forms, rendered with the bundled KaTeX. throwOnError:false so a
    // KaTeX-unsupported macro degrades to source text, not a blank card.
    function renderMath(root) {
        if (typeof katex === 'undefined') return;
        const hasDelims = /\\\(|\\\[|\[\$\]|\[\$\$\]/.test(root.innerHTML);
        if (!hasDelims) return;

        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
            acceptNode: n => (n.parentElement && ['SCRIPT', 'STYLE', 'TEXTAREA'].includes(n.parentElement.tagName))
                ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
        });
        const nodes = [];
        while (walker.nextNode()) nodes.push(walker.currentNode);

        const mathRe = /\\\((.+?)\\\)|\\\[(.+?)\\\]|\[\$\$\](.+?)\[\/\$\$\]|\[\$\](.+?)\[\/\$\]/gs;
        for (const node of nodes) {
            if (!mathRe.test(node.nodeValue)) { mathRe.lastIndex = 0; continue; }
            mathRe.lastIndex = 0;
            // Only KaTeX's own output is parsed as HTML. The text around the
            // formulas goes back in as text — re-parsing the whole node would
            // turn a literal "a < b" in the card into markup.
            const text = node.nodeValue;
            const frag = document.createDocumentFragment();
            let last = 0;
            for (const m of text.matchAll(mathRe)) {
                const [whole, inline, display, display2, inline2] = m;
                const tex = inline ?? inline2 ?? display ?? display2 ?? '';
                const displayMode = !(inline ?? inline2);
                frag.append(text.slice(last, m.index));
                try {
                    const holder = document.createElement('span');
                    holder.innerHTML = katex.renderToString(tex, { displayMode, throwOnError: false });
                    frag.append(...holder.childNodes);
                } catch (_) { frag.append(tex); }
                last = m.index + whole.length;
            }
            frag.append(text.slice(last));
            node.replaceWith(frag);
        }
    }

    // innerHTML never executes <script> — recreate each node so inline deck
    // scripts actually run (remote src is blocked by the sandbox CSP; that is
    // store policy, see ARCHITECTURE §7).
    function activateScripts(root) {
        root.querySelectorAll('script').forEach(old => {
            const s = document.createElement('script');
            for (const a of old.attributes) s.setAttribute(a.name, a.value);
            s.textContent = old.textContent;
            old.replaceWith(s);
        });
    }

    function audioFilenamesIn(el) {
        if (!el) return [];
        return Array.from(el.querySelectorAll('.anki-audio-button'))
            .map(b => b.dataset.audioSrc)
            .filter(Boolean);
    }

    function attachMediaListeners(root) {
        root.querySelectorAll('.anki-audio-button').forEach(button => {
            button.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                const filename = event.currentTarget.dataset.audioSrc;
                if (filename) send({ t: 'audio', filename });
            });
        });
    }

    // ---- Render ----
    let payloadRef = null;

    function render(payload) {
        payloadRef = payload;
        installStorageShims(payload.storage);

        const ord = Number.isFinite(payload.ord) ? payload.ord : 0;
        document.body.className =
            `card card${ord + 1}` + (payload.theme?.dark ? ' nightMode night_mode' : '');

        if (payload.css) {
            const style = document.createElement('style');
            style.id = 'deck-style';
            style.textContent = payload.css;
            document.head.appendChild(style);
        }

        // String stage (order matters and mirrors legacy): type-in swap →
        // anki-mathjax → audio markers.
        const prepared = prepareTypeIn(payload, payload.question || '', payload.answer || '');
        const sides = { q: payload.audioQ, a: payload.audioA };
        const qHtml = replaceAudioMarkers(convertAnkiMathjax(prepared.question), payload.audio, sides);
        const aHtml = replaceAudioMarkers(convertAnkiMathjax(prepared.answer), payload.audio, sides);

        // DOM stage. Both sides are present in the answer document (question
        // hidden) — one-by-one hint extraction, replay-with-FrontSide-audio,
        // and the autoplay prefix-skip all depend on that, exactly as legacy.
        const root = document.getElementById('card-root');
        const isAnswer = payload.side === 'answer';
        root.innerHTML =
            `<div id="anki-question"${isAnswer ? ' style="display:none"' : ''}></div>` +
            (isAnswer ? '<div id="anki-answer"></div>' : '');
        const qEl = document.getElementById('anki-question');
        qEl.innerHTML = qHtml;
        const aEl = document.getElementById('anki-answer');
        if (aEl) aEl.innerHTML = aHtml;

        // On Anki's own back page the front's markup is NOT in the document
        // (only what the template embeds via {{FrontSide}}), so our hidden
        // question copy must be MARKUP ONLY — everything that consumes it
        // (one-by-one hints, autoplay prefix-skip) matches by class, never
        // id. Its ids are stripped because duplicate ids shadow the answer's:
        // getElementById/querySelector return the FIRST match, so deck JS
        // mutated the invisible copy. Real casualty: Image Occlusion's
        // anti-flash script revealed the hidden question's #io-original and
        // the ANSWER's image stayed `visibility:hidden` — masks with no
        // image. (Scripts inside the copy are likewise left inert below.)
        if (isAnswer) {
            qEl.querySelectorAll('[id]').forEach(el => el.removeAttribute('id'));
        }

        rewriteImages(root, payload.imageDataUrls);
        renderMath(root);

        // Type-in wiring.
        if (prepared.state.active) {
            if (!isAnswer) {
                const input = document.getElementById('anki-type-input');
                if (input) {
                    input.addEventListener('input', () => send({ t: 'type-input', value: input.value }));
                    input.addEventListener('keydown', (e) => {
                        e.stopPropagation();      // keep shortcuts away from typing
                        if (e.key === 'Enter') {
                            e.preventDefault();
                            send({ t: 'type-enter' });
                        }
                    });
                    if (payload.mode === 'lockdown') {
                        setTimeout(() => { try { input.focus(); } catch (_) {} }, 80);
                    }
                }
            } else {
                const diffEl = document.getElementById('anki-type-diff');
                if (diffEl) diffEl.innerHTML = renderTypeDiff(payload.typedAnswer, prepared.state.expected);
            }
        }

        // Only the VISIBLE side's template scripts run — Anki renders each
        // side as a fresh page containing that side's HTML alone, so a back
        // template never sees the front's scripts re-fire (templates that
        // need front code on the back embed it via {{FrontSide}}, which is
        // already part of the answer HTML). Re-running the question copy's
        // scripts also re-targeted the id-stripped/hidden markup above.
        activateScripts(isAnswer && aEl ? aEl : qEl);
        attachMediaListeners(root);

        // One-by-one follows the note itself (no extension setting): AnKing
        // note types emit a #one-by-one marker whose content is the field
        // value — non-empty means the note wants one-by-one; empty or absent
        // means normal reveal. If the template's OWN script already wrapped
        // the clozes (their native implementation ran in the sandbox), our
        // port yields — double-wrapping nests replacers inside replacers.
        if (isAnswer && aEl) {
            const marker = aEl.querySelector('#one-by-one');
            const active = marker && marker.textContent.trim() !== '';
            const alreadyWrapped = !!aEl.querySelector('.cloze-replacer');
            if (active && !alreadyWrapped && aEl.querySelector('.cloze')) setupAnkingOneByOne();
        }

        // Autoplay = this side's NEW audio. The answer usually re-includes the
        // question's audio via {{FrontSide}} — skip the shared prefix so
        // flipping only plays what's new, like Anki. Replay (R) = everything
        // on the visible side.
        let autoplayFiles, replayFiles;
        if (!isAnswer) {
            autoplayFiles = audioFilenamesIn(qEl);
            replayFiles = autoplayFiles;
        } else {
            const q = audioFilenamesIn(qEl);
            const a = audioFilenamesIn(aEl);
            let skip = 0;
            while (skip < q.length && skip < a.length && q[skip] === a[skip]) skip++;
            autoplayFiles = a.slice(skip);
            replayFiles = a;
        }
        send({ t: 'rendered', autoplayFiles, replayFiles });

        // The answer is a new document, so it opens at the top. When it
        // repeats the question ({{FrontSide}}) with no <hr id=answer> to mark
        // where the new part starts, stay where the reader was: on a long
        // question that is next to the choices, where the result appears.
        const probe = qHtml.replace(/<script[\s\S]*?<\/script>/gi, '').trim().slice(0, 80);
        if (isAnswer && payload.scrollY > 0 && probe && aHtml.includes(probe) && !aEl.querySelector('#answer')) {
            const restore = () => window.scrollTo(0, payload.scrollY);
            requestAnimationFrame(restore);
            setTimeout(restore, 120);
        }
    }

    let scrollTimer = null;
    window.addEventListener('scroll', () => {
        if (scrollTimer) return;
        scrollTimer = setTimeout(() => { scrollTimer = null; send({ t: 'scroll', y: Math.round(window.scrollY) }); }, 120);
    }, { passive: true });

    // Keys that belong to the shell (answer flow), relayed up when the user's
    // focus is inside this document. One-by-one keys (n, ,) are handled
    // locally by its capture listener and never relayed.
    document.addEventListener('keydown', (e) => {
        if (isEditableTarget(e.target)) return;
        const k = e.key;
        const relay =
            ((e.ctrlKey || e.metaKey) && (k === 'z' || k === 'Z') && !e.shiftKey && !e.altKey) ||
            (!e.ctrlKey && !e.metaKey && !e.altKey &&
                (k === ' ' || k === 'Enter' || ['1', '2', '3', '4'].includes(k) ||
                 ['r', 'e'].includes(k.toLowerCase?.() ?? '')));
        if (!relay) return;
        e.preventDefault();
        send({ t: 'key', key: k, ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey, altKey: e.altKey });
    });

    // Links would navigate the sandbox frame itself away from the card (no
    // allow-top-navigation/allow-popups). Anki opens the system browser here;
    // we just neutralize them for now.
    document.addEventListener('click', (e) => {
        const a = e.target?.closest?.('a[href]');
        if (a && /^https?:/i.test(a.getAttribute('href') || '')) e.preventDefault();
    }, true);

    window.addEventListener('message', (event) => {
        if (event.source !== parentWin) return;          // only the overlay
        const msg = event.data;
        if (!msg || msg.__ankiOverlay !== true || msg.nonce !== nonce) return;
        if (msg.t === 'render') render(msg.payload || {});
        else if (msg.t === 'key') {
            // Forwarded from page/overlay for one-by-one when focus is outside
            // this document.
            const k = (msg.key || '').toLowerCase();
            document.dispatchEvent(new KeyboardEvent('keydown', {
                key: k === ',' ? ',' : msg.key,
                shiftKey: !!msg.shiftKey,
                bubbles: true, cancelable: true,
            }));
        }
    });

    send({ t: 'ready' });
})();
