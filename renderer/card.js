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
// Message protocol (all messages carry the nonce from location.hash):
//   OUT → parent: ready / rendered {audioFiles} / audio {filename} /
//                 storage-sync {data}
//   IN  ← parent (event.source === window.parent only): render {payload}
//   payload = { side, html, css, ord, imageDataUrls, audio, storage, theme }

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
    // Stubbed so template JS that calls them degrades to a no-op instead of
    // throwing.
    window.pycmd = () => false;
    window.bridgeCommand = () => false;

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

    // ---- Rendering pipeline ----

    function basename(p) {
        try { return decodeURIComponent(p).split('/').pop(); } catch (_) { return p.split('/').pop(); }
    }

    function rewriteImages(root, imageDataUrls) {
        if (!imageDataUrls) return;
        root.querySelectorAll('img[src]').forEach(img => {
            const raw = img.getAttribute('src');
            let decoded = raw;
            try { decoded = decodeURIComponent(raw); } catch (_) {}
            const hit = imageDataUrls[raw] ?? imageDataUrls[decoded] ?? imageDataUrls[basename(raw)];
            if (hit) img.src = hit;
        });
    }

    // Replace [anki:play:q|a:N] markers and raw legacy [sound:...] tags with
    // play buttons. File resolution follows Anki's numbering: question files
    // first, then answer files — so q:N → audio[N], a:N → audio[qTotal + N],
    // where qTotal is the number of distinct q markers in this HTML (the
    // answer side's HTML contains the question's markers too).
    const MARKER_RE = /\[anki:play:([qa]):(\d+)\]/g;
    const SOUND_RE = /\[sound:([^\]]+)\]/g;

    function replaceAudioMarkers(root, audioList, side) {
        const files = (audioList || []).map(a => a.filename).filter(Boolean);
        let qTotal = 0;
        for (const m of root.innerHTML.matchAll(/\[anki:play:q:(\d+)\]/g)) {
            qTotal = Math.max(qTotal, parseInt(m[1], 10) + 1);
        }

        const sideFiles = [];
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        const textNodes = [];
        while (walker.nextNode()) {
            const n = walker.currentNode;
            if (MARKER_RE.test(n.nodeValue) || SOUND_RE.test(n.nodeValue)) textNodes.push(n);
            MARKER_RE.lastIndex = 0; SOUND_RE.lastIndex = 0;
        }

        for (const node of textNodes) {
            const frag = document.createDocumentFragment();
            let rest = node.nodeValue;
            const tokenRe = /\[anki:play:([qa]):(\d+)\]|\[sound:([^\]]+)\]/g;
            let last = 0, m;
            while ((m = tokenRe.exec(rest)) !== null) {
                frag.appendChild(document.createTextNode(rest.slice(last, m.index)));
                last = m.index + m[0].length;

                let filename = null;
                let markerSide = side === 'question' ? 'q' : 'a';
                if (m[3]) {                       // raw [sound:file]
                    filename = m[3];
                } else {                          // [anki:play:s:N]
                    markerSide = m[1];
                    const idx = parseInt(m[2], 10);
                    filename = m[1] === 'q' ? files[idx] : files[qTotal + idx];
                }
                if (filename) {
                    const btn = document.createElement('button');
                    btn.className = 'anki-audio-button';
                    btn.textContent = '▶';
                    btn.title = filename;
                    btn.addEventListener('click', (e) => {
                        e.preventDefault();
                        send({ t: 'audio', filename });
                    });
                    frag.appendChild(btn);
                    // Autoplay set: only this side's NEW audio (Anki replays
                    // answer-side files only, not the question's again).
                    const belongsToSide = (side === 'question') ? markerSide === 'q' : markerSide === 'a';
                    if (belongsToSide && !sideFiles.includes(filename)) sideFiles.push(filename);
                } else {
                    frag.appendChild(document.createTextNode(m[0]));
                }
            }
            frag.appendChild(document.createTextNode(rest.slice(last)));
            node.replaceWith(frag);
        }
        return sideFiles;
    }

    // Minimal math pass: Anki's MathJax delimiters \( \) \[ \] plus the legacy
    // [$] [/$] forms, rendered with the bundled KaTeX. throwOnError:false so a
    // KaTeX-unsupported macro degrades to red source text, not a blank card.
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
            const span = document.createElement('span');
            span.innerHTML = node.nodeValue.replace(mathRe, (_, inline, display, display2, inline2) => {
                const tex = inline ?? inline2 ?? display ?? display2 ?? '';
                const displayMode = !(inline ?? inline2);
                try {
                    return katex.renderToString(tex, { displayMode, throwOnError: false });
                } catch (_) { return tex; }
            });
            node.replaceWith(...span.childNodes);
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

    function render(payload) {
        installStorageShims(payload.storage);

        // Anki body classes: templates style against .card/.cardN and both
        // night-mode spellings.
        const ord = Number.isFinite(payload.ord) ? payload.ord : 0;
        document.body.className =
            `card card${ord + 1}` + (payload.theme?.dark ? ' nightMode night_mode' : '');

        if (payload.css) {
            const style = document.createElement('style');
            style.id = 'deck-style';
            style.textContent = payload.css;
            document.head.appendChild(style);
        }

        const root = document.getElementById('card-root');
        root.innerHTML = payload.html || '';

        rewriteImages(root, payload.imageDataUrls);
        const audioFiles = replaceAudioMarkers(root, payload.audio, payload.side);
        renderMath(root);
        activateScripts(root);

        send({ t: 'rendered', audioFiles });
    }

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
    });

    send({ t: 'ready' });
})();
