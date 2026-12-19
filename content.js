(function() {
    // This IIFE and guard prevent the script from running multiple times on the same page,
    // which would cause errors with variable re-declaration.
    if (window.ankiReviewerInitialized) {
        return;
    }
    window.ankiReviewerInitialized = true;

    // This script runs on every page the user opens. Its progress messages
    // stay out of those pages' consoles unless switched on here.
    const DEBUG = false;
    const dlog = (...args) => { if (DEBUG) console.log(...args); };

    let shadowHost = null;
    let shadowRoot = null;
    let isLockdownActive = false;
    // True for the 15-second Focus break: the overlay is hidden, the page is
    // usable again, and card shortcuts must not act on the hidden card.
    let pauseActive = false;
    // Card shortcuts only answer to real key presses — a page can dispatch
    // synthetic KeyboardEvents to rate cards otherwise.
    const ignoreKey = (e) => !e.isTrusted || pauseActive;
    let oneByOneInstance = null;

    // A passive card floats over a page the user is still using, and its
    // shortcuts are ordinary page keys: Space scrolls, "r" and "e" are mail
    // shortcuts, "!" suspends a note. Listening page-wide meant scrolling an
    // article could reveal a card and then rate it Good. So outside Focus the
    // card's keys only act while the pointer is on the card or focus is in it.
    // During Focus the card is the whole screen and keys always count.
    let pointerOnCard = false;
    document.addEventListener('pointerover', (e) => {
        const path = e.composedPath();
        pointerOnCard = (!!shadowHost && path.includes(shadowHost))
            || (!!v2Frame && path.includes(v2Frame));
    }, true);
    function cardHasAttention() {
        if (isLockdownActive || v2Mode === 'lockdown') return true;
        if (pointerOnCard) return true;
        const a = document.activeElement;
        return !!a && (a === shadowHost || a === v2Frame);
    }

    // True if focus is in a host-page input/textarea/contenteditable.
    // Used to suppress our keyboard shortcuts so we don't hijack typing.
    function isEditableTarget(t) {
        if (!t) return false;
        const tag = t.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
        if (t.isContentEditable) return true;
        return false;
    }

    // The real (possibly shadow-DOM-internal) target of an event. Listeners on
    // `document` see events from inside our open shadow root retargeted to the
    // HOST element, so e.target alone can't tell "typing in our own type-in
    // input / field editor" from "keys pressed on the page". composedPath()[0]
    // pierces the retargeting.
    function eventTarget(e) {
        return (e.composedPath && e.composedPath()[0]) || e.target;
    }

    // While the in-session field editor is open, ALL card shortcuts must stay
    // dead — even with focus outside a textarea — or a stray Space/1-4 would
    // rate the card hidden behind the editor.
    function isFieldEditorOpen() {
        return !!(shadowRoot && shadowRoot.getElementById('anki-field-editor'));
    }

    // ---- Orphan watchdog (extension reloaded/updated under a live page) ----
    // Reloading or updating the extension invalidates this content script's
    // context: every chrome.* call throws "Extension context invalidated",
    // but our DOM — overlay, backdrop, capture-phase key listeners (including
    // the one that blocks F5!) — survives. In Focus mode that's a zombie lock
    // whose buttons are all dead. Policy: FAIL OPEN. Detect the orphaned
    // state, tear our UI out of the page, release the blocked keys/media, and
    // tell the user to reload — a fresh content script arrives with the page
    // load and the background re-asserts the session (tabs.onUpdated).
    let orphanTornDown = false;
    let orphanWatchdog = null;

    function extensionAlive() {
        try { return !!(chrome.runtime && chrome.runtime.id); } catch (_) { return false; }
    }

    function orphanTeardown() {
        if (orphanTornDown) return;
        orphanTornDown = true;
        // console.log, not warn: this is an expected lifecycle event (every
        // extension reload/update orphans every live content script), and
        // chrome://extensions collects warn/error into its Errors panel — where
        // one routine reload buries real failures under a line per open tab.
        dlog('CONTENT: extension context invalidated, removing overlay (fail-open).');
        try { clearInterval(orphanWatchdog); } catch (_) {}
        try { document.removeEventListener('keydown', blockEscapeKeys, true); } catch (_) {}
        try { document.removeEventListener('keydown', handleSpacebarShortcut, true); } catch (_) {}
        try { document.removeEventListener('keydown', handleAnswerShortcuts, true); } catch (_) {}
        try { releaseBackgroundMedia(); } catch (_) {}
        try { unlockPageScroll(); } catch (_) {}
        try { endPause(); } catch (_) {}
        try { oneByOneInstance?.dispose(); } catch (_) {}
        isLockdownActive = false;
        try {
            const host = document.getElementById('anki-review-container-host');
            if (host) host.remove();
        } catch (_) {}
        shadowHost = null;
        shadowRoot = null;
        try { v2Unmount(); } catch (_) {}
        showOrphanNotice();
    }

    function showOrphanNotice() {
        try {
            const n = document.createElement('div');
            n.textContent = 'Anki extension was updated. Reload this page to continue reviewing.';
            n.style.cssText = 'position:fixed;bottom:20px;right:20px;z-index:2147483647;' +
                'background:#2e2e2e;color:#fff;padding:10px 14px;border-radius:8px;' +
                'font:13px -apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif;' +
                'box-shadow:0 8px 30px rgba(0,0,0,0.35);max-width:320px;line-height:1.4;';
            document.documentElement.appendChild(n);
            setTimeout(() => n.remove(), 12000);
        } catch (_) {}
    }

    // Gate for user-triggered entry points. DOM listeners registered by an
    // orphaned script keep firing forever — this neutralizes them on first
    // touch instead of letting them throw uncaught errors.
    function ensureAlive() {
        if (extensionAlive()) return true;
        orphanTeardown();
        return false;
    }

    // And if the user never presses anything (just stares at a dead lock),
    // sweep periodically while any of our UI is mounted.
    orphanWatchdog = setInterval(() => {
        const uiMounted = !!document.getElementById('anki-review-container-host') || !!v2Frame;
        if (uiMounted && !extensionAlive()) orphanTeardown();
    }, 20000);

    // Re-clamp the floating card into the current viewport. Called when the
    // host window is resized (e.g., user enters split-screen) so the card
    // doesn't end up off-screen with stale top/left values.
    function clampCardToViewport() {
        if (!shadowHost || !shadowRoot) return;
        if (isLockdownActive) return;
        if (shadowHost.style.display === 'none') return;

        const container = shadowRoot.getElementById('anki-review-container');
        if (!container) return;

        const margin = 10;
        const rect = shadowHost.getBoundingClientRect();
        // offsetWidth/Height already reflect the CSS max-width/height clamp.
        const w = container.offsetWidth;
        const h = container.offsetHeight;

        const maxTop = Math.max(margin, window.innerHeight - h - margin);
        const maxLeft = Math.max(margin, window.innerWidth - w - margin);
        const top = Math.max(margin, Math.min(rect.top, maxTop));
        const left = Math.max(margin, Math.min(rect.left, maxLeft));

        if (Math.abs(top - rect.top) > 0.5 || Math.abs(left - rect.left) > 0.5) {
            shadowHost.style.bottom = 'auto';
            shadowHost.style.right = 'auto';
            shadowHost.style.top = top + 'px';
            shadowHost.style.left = left + 'px';
            cardState = { top, left, width: w, height: h };
            chrome.storage.local.set({ ankiCardState: cardState });
        }
    }

    window.addEventListener('resize', clampCardToViewport);

    // --- 1. NEW: State for Position and Size ---
    // Default to null (which means use CSS defaults) until user moves it
    let cardState = {
        top: null,
        left: null,
        width: 400, // Default width
        height: 300 // Default height
    };

    // Load saved position from storage immediately
    chrome.storage.local.get(['ankiCardState'], (result) => {
        if (result.ankiCardState) {
            cardState = result.ankiCardState;
        }
    });

    const ANKI_MEDIA_URL = 'http://127.0.0.1:8765/_anki/';

    /**
     * Processes card HTML to correctly reference media files.
     * 1. Prepends the Anki media server URL to image `src` attributes.
     * 2. Replaces Anki's special `[anki:play:a:INDEX]` syntax with playable audio buttons
     *    by looking up the filename in the `card.audio` array.
     * 3. Also handles the legacy `[sound:FILENAME]` syntax for robustness.
     * @param {string} html - The HTML content of the card's question or answer.
     * @param {object} card - The full card object from AnkiConnect, containing media arrays.
     * @returns {string} The processed HTML with corrected media references.
     */
    function processCardMedia(html, card) {
        let processedHtml = html;

        // 0. Convert <anki-mathjax> custom elements to LaTeX delimiters so our
        //    KaTeX text-node walker picks them up downstream. Anki uses
        //    `block="true"` for display math; default is inline.
        processedHtml = processedHtml.replace(
            /<anki-mathjax\b([^>]*)>([\s\S]*?)<\/anki-mathjax>/gi,
            (_m, attrs, inner) => {
                const isBlock = /\bblock\s*=\s*["']?\s*true\s*["']?/i.test(attrs);
                // Strip any inline HTML Anki may have nested inside; the
                // renderer wants raw TeX between the delimiters.
                // Entities stay encoded: the HTML parser turns them back into
                // plain characters inside the text node, whereas decoding them
                // here would let "&lt;img ...&gt;" become real markup.
                const tex = inner.replace(/<[^>]+>/g, '');
                return isBlock ? `\\[${tex}\\]` : `\\(${tex}\\)`;
            }
        );

        // 1. Handle [anki:play:q:N] AND [anki:play:a:N] markers (modern Anki
        //    replaces [sound:...] with these in the rendered HTML — q on the
        //    question side, a on the answer side). Anki numbers them per
        //    side, in display order; the background rebuilds those two lists
        //    (card.audioQ / card.audioA, see media.js sideAudio). card.audio —
        //    every file in field order — is the fallback when it couldn't.
        processedHtml = processedHtml.replace(/\[anki:play:([qa]):(\d+)\]/g, (match, side, indexStr) => {
            const index = parseInt(indexStr, 10);
            const list = side === 'q' ? card.audioQ : card.audioA;
            const entry = (Array.isArray(list) && index < list.length) ? list[index] : card.audio?.[index];
            const filename = entry?.filename;
            if (filename) return `<button class="anki-audio-button" data-audio-src="${escapeHTML(filename)}">&#9654; Play Audio</button>`;
            // No file is the normal case for {{tts ...}} templates: Anki leaves
            // the same marker for text-to-speech, which has no media file to
            // fetch. Not an error, so it stays out of the Errors panel.
            return '';
        });

        // 2. Handle legacy [sound:FILENAME] syntax.
        processedHtml = processedHtml.replace(/\[sound:(.+?)\]/g, (_match, filename) => {
            // The literal name, as Anki stores it. Decoding it threw on a
            // name like "100%.mp3" and the card never rendered; the background
            // tries the decoded form itself if the literal one isn't found.
            return `<button class="anki-audio-button" data-audio-src="${escapeHTML(filename)}">&#9654; Play Audio</button>`;
        });

        // 3. Replace image src attrs with the data URLs the background fetched.
        // An inert <template>, not a <div>: markup parsed into a live element
        // starts loading its images from the page being visited (leaking media
        // filenames to that site) and can fire inline handlers.
        const tempDiv = document.createElement('template');
        tempDiv.innerHTML = processedHtml;

        tempDiv.content.querySelectorAll('img').forEach(img => {
            const encodedSrc = img.getAttribute('src');
            if (!encodedSrc || /^(data|blob|https?):/i.test(encodedSrc)) return;
            let decodedSrc = encodedSrc;
            try { decodedSrc = decodeURIComponent(encodedSrc); } catch (_) {}
            const dataUrl = card.imageDataUrls?.[encodedSrc] || card.imageDataUrls?.[decodedSrc];
            if (dataUrl) { img.setAttribute('src', dataUrl); return; }
            // Not in Anki's media folder. Left as is, the bare filename would
            // be requested from the site being visited: a 404 in its console
            // and the filename sent to that site.
            img.removeAttribute('src');
            img.removeAttribute('srcset');
            if (!img.getAttribute('alt')) img.setAttribute('alt', decodedSrc);
        });

        return tempDiv.innerHTML;
    }

    /**
     * REWRITTEN - Delegated Playback
     * This is the definitive solution for cross-origin security issues. Instead of trying to play
     * audio here and violating security policies, it sends a message to the background script,
     * which has the necessary permissions to play audio from localhost via an offscreen document.
     */
    function attachMediaListeners() {
        if (!shadowRoot) return;

        shadowRoot.querySelectorAll('.anki-audio-button').forEach(button => {
            button.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();

                const filename = event.currentTarget.dataset.audioSrc;
                if (!filename) return;

                // Hand the *filename* to the background script. It fetches the
                // file via AnkiConnect's `retrieveMediaFile` (base64) and plays
                // it through the offscreen doc as a data: URL. Going through
                // HTTP at `_anki/<file>` doesn't work — that path isn't served
                // by AnkiConnect, and even if it were, the offscreen origin
                // would be subject to CORS.
                dlog(`CONTENT: Requesting background script to play '${filename}'`);
                chrome.runtime.sendMessage({ type: 'PLAY_AUDIO_IN_BACKGROUND', filename });
            });
        });
    }

    // ---- Card audio autoplay --------------------------------------------
    // Anki plays a card's audio automatically when the side is shown; mirror
    // that. The background dedupes by cardId+side, so overlay re-renders (tab
    // switches in Focus mode, post-edit refreshes) don't replay.
    function audioFilenamesIn(el) {
        if (!el) return [];
        return Array.from(el.querySelectorAll('.anki-audio-button'))
            .map(b => b.dataset.audioSrc)
            .filter(Boolean);
    }

    // R shortcut: replay the audio of whichever side is currently visible
    // (answer side includes its {{FrontSide}} audio, like Anki's replay).
    function replayCardAudio() {
        if (!shadowRoot) return;
        const answerEl = shadowRoot.getElementById('anki-answer');
        const onAnswer = answerEl && answerEl.style.display !== 'none';
        const side = onAnswer ? answerEl : shadowRoot.getElementById('anki-question');
        const files = audioFilenamesIn(side);
        if (!files.length) return;
        try {
            chrome.runtime.sendMessage({ type: 'PLAY_AUDIO_LIST', filenames: files });
        } catch (_) {}
    }

    function autoplayCardAudio(card, side) {
        if (!shadowRoot || !card) return;
        const qEl = shadowRoot.getElementById('anki-question');
        const aEl = shadowRoot.getElementById('anki-answer');
        let files;
        if (side === 'q') {
            files = audioFilenamesIn(qEl);
        } else {
            // The answer side usually re-includes the question's audio via
            // {{FrontSide}} — skip that shared prefix so flipping the card
            // only plays the *new* audio, like Anki does.
            const q = audioFilenamesIn(qEl);
            const a = audioFilenamesIn(aEl);
            let skip = 0;
            while (skip < q.length && skip < a.length && q[skip] === a[skip]) skip++;
            files = a.slice(skip);
        }
        if (!files.length) return;
        try {
            chrome.runtime.sendMessage({
                type: 'AUTOPLAY_CARD_AUDIO',
                cardId: card.cardId,
                side,
                filenames: files,
            });
        } catch (_) {}
    }

    // ---- {{type:...}} (type-in-the-answer) support ------------------------
    // Outside Anki's own reviewer, a {{type:Field}} template renders as the
    // literal marker "[[type:Field]]" — which is what guiCurrentCard hands us.
    // Swap it for a real input on the question side, and render Anki's
    // green/red character diff on the answer side when the card is flipped.
    const TYPE_MARKER_RE = /\[\[type:([^\]]+)\]\]/;
    let typeInState = null; // { active, expected, typed, fieldName }
    let currentCard = null; // card currently rendered in the overlay (E shortcut, replays)

    // Field values are HTML; the comparison target is their plain text
    // (media stripped, whitespace collapsed) — mirroring Anki.
    function stripFieldToPlainText(html) {
        const s = String(html || '').replace(/\[sound:[^\]]+\]/g, ' ');
        // Raw field HTML: parse it inert (see processCardMedia) so nothing in
        // it loads or runs on the host page.
        const div = document.createElement('template');
        div.innerHTML = s;
        return (div.content.textContent || '')
            .replace(/ /g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }

    // For {{type:cloze:Text}}: the expected answer is the cloze deletion(s)
    // matching this card's ordinal, joined with ", " like Anki joins them.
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

    function prepareTypeIn(card, qHtml, aHtml) {
        const state = { active: false, expected: '', typed: '', fieldName: '' };
        const stripAll = (h) => h.replace(new RegExp(TYPE_MARKER_RE.source, 'g'), '');

        const m = qHtml.match(TYPE_MARKER_RE);
        if (!m) {
            // No type input on the question — still remove stray markers so
            // they never render as literal text.
            return { question: stripAll(qHtml), answer: stripAll(aHtml), state };
        }

        let spec = m[1];
        let isCloze = false;
        if (spec.startsWith('cloze:')) { isCloze = true; spec = spec.slice('cloze:'.length); }
        if (spec.startsWith('nc:')) spec = spec.slice('nc:'.length);

        const fieldVal = card.fields?.[spec]?.value;
        state.expected = isCloze
            ? clozeExpectedAnswer(fieldVal, card.ord || 0)
            : stripFieldToPlainText(fieldVal);
        state.fieldName = spec;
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

    // Character-level LCS diff between what was typed and the expected answer.
    // Returns [op, char] pairs (op: eq | del | ins), or null when the strings
    // are pathologically long.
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

    function wireTypeInput() {
        if (!shadowRoot || !typeInState?.active) return;
        const input = shadowRoot.getElementById('anki-type-input');
        if (!input) return;
        input.addEventListener('keydown', (e) => {
            // Keep host-page shortcut handlers away from the typing.
            e.stopPropagation();
            if (e.key === 'Enter') {
                e.preventDefault();
                const btn = shadowRoot.getElementById('anki-show-answer-btn');
                if (btn && btn.style.display !== 'none') btn.click();
            }
        });
        // In Focus mode the overlay owns the screen — put the caret in the
        // input so the user can start typing immediately. (Passive cards float
        // over a page the user may be using; don't steal focus there.)
        if (isLockdownActive) setTimeout(() => { try { input.focus(); } catch (_) {} }, 80);
    }

    // Card HTML comes from decks, which people download from strangers, and
    // this renderer puts it into the page the user is visiting. Strip anything
    // that could run code or submit data there. (Template JavaScript is the
    // sandboxed renderer's job — it never runs in this one.)
    function sanitizeCardHtml(html) {
        const tpl = document.createElement('template'); // inert: nothing loads or runs
        tpl.innerHTML = String(html || '');
        tpl.content.querySelectorAll('script, iframe, frame, object, embed, meta, base, link')
            .forEach(el => el.remove());
        tpl.content.querySelectorAll('form').forEach(form => {
            // From the template's own (inert) document, so the form's
            // children never pass through the live page on the way.
            const div = tpl.content.ownerDocument.createElement('div');
            div.append(...form.childNodes);
            form.replaceWith(div);
        });
        tpl.content.querySelectorAll('*').forEach(el => {
            for (const attr of Array.from(el.attributes)) {
                const name = attr.name.toLowerCase();
                const value = attr.value.replace(/[\u0000-\u0020]/g, '').toLowerCase();
                if (name.startsWith('on') || name === 'formaction' || name === 'srcdoc'
                    || value.startsWith('javascript:')) {
                    el.removeAttribute(attr.name);
                }
            }
        });
        return tpl.innerHTML;
    }

    // Some note types are small apps: their own buttons call Anki through
    // pycmd, and their layout is set by script. None of that runs in this
    // renderer, so the card looks the same on both sides. Say so once per
    // note type and offer the renderer that does run it.
    function showScriptHint(card) {
        if (!shadowRoot || !card) return;
        if (!/<script[\s\S]*?\bpycmd\s*\(/i.test(String(card.question || '') + String(card.answer || ''))) return;
        const name = card.modelName || '';
        chrome.storage.local.get('scriptHintDismissed').then(({ scriptHintDismissed }) => {
            const dismissed = Array.isArray(scriptHintDismissed) ? scriptHintDismissed : [];
            const controls = shadowRoot?.querySelector('.anki-card-controls');
            if (dismissed.includes(name) || !controls || currentCard !== card
                || shadowRoot.getElementById('anki-script-hint')) return;
            const hint = document.createElement('div');
            hint.id = 'anki-script-hint';
            hint.className = 'anki-script-hint';
            const text = document.createElement('span');
            text.textContent = 'This note type has its own buttons and layout. They only work with Full deck support.';
            const on = document.createElement('button');
            on.textContent = 'Turn on';
            on.addEventListener('click', (e) => {
                e.stopPropagation();
                if (ensureAlive()) chrome.storage.local.set({ rendererV2: true });
            });
            const close = document.createElement('button');
            close.textContent = 'Not now';
            close.addEventListener('click', (e) => {
                e.stopPropagation();
                hint.remove();
                if (ensureAlive()) chrome.storage.local.set({ scriptHintDismissed: [...dismissed, name].slice(-200) });
            });
            hint.append(text, on, close);
            controls.before(hint);
        }).catch(() => {});
    }

    function createShadowDOM() {
        dlog("CONTENT: createShadowDOM called.");
        // A leftover host (from a previous instance of this script) has a
        // closed root we can't reach — replace it.
        document.getElementById('anki-review-container-host')?.remove();

        shadowHost = document.createElement('div');
        shadowHost.id = 'anki-review-container-host';
        document.body.appendChild(shadowHost);
        // Closed: the page's own scripts must not read cards or click buttons.
        shadowRoot = shadowHost.attachShadow({ mode: 'closed' });
    }

    /**
     * AnKing Cloze "One by One" port (faithful to AnKing-Note-Types/AnKing template).
     * Adapted from AnKing Note Types (AGPL-3.0), (c) AnKing contributors:
     * https://github.com/AnKing-VIP/AnKing-Note-Types
     * Wraps each `.cloze` inside `#anki-answer` into a clickable replacer + hidden content,
     * and wires N / Shift+N / `,` / click / Alt+click to reveal.
     * Returns an instance with a dispose() that removes all listeners.
     */
    function setupAnkingOneByOne(root, opts = {}) {
        const hider = opts.hider || (() => '👑');
        const SEP = "<span class='ank-1by1-sep'> </span>";

        const answerEl = root.getElementById('anki-answer');
        if (!answerEl) return { dispose: () => {} };

        const hints = [];
        const questionEl = root.getElementById('anki-question');
        if (questionEl) {
            questionEl.querySelectorAll('.cloze').forEach(c => {
                const inner = c.innerHTML.trim();
                hints.push((inner === '' || inner === '[...]') ? '' : inner);
            });
        }

        const cssId = 'anking-1by1-style';
        if (!root.getElementById(cssId)) {
            const s = document.createElement('style');
            s.id = cssId;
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
            root.appendChild(s);
        }

        const clozeElOf = (n) => {
            while (n && !n.classList?.contains('cloze')) n = n.parentElement;
            return n;
        };

        const maybeRevealExtra = () => {
            if (answerEl.querySelectorAll('.cloze-hidden').length === 0) {
                const extra = root.getElementById('extra');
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
            const extra = root.getElementById('extra');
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
            if (ignoreKey(e)) return;
            if (!answerEl || answerEl.style.display === 'none') return;
            if (isEditableTarget(eventTarget(e)) || isFieldEditorOpen()) return;
            if (!cardHasAttention()) return;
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

        return {
            revealNext,
            toggleAll,
            hideAll: () => hideAllCloze(false),
            dispose: () => {
                document.removeEventListener('keydown', onKey, true);
                wrapped.forEach(c => {
                    c.removeEventListener('click', onClozeClick);
                    c.removeEventListener('touchend', onClozeClick);
                });
            },
        };
    }

    async function maybeStartOneByOne() {
        if (!shadowRoot) return;
        const answerEl = shadowRoot.getElementById('anki-answer');
        if (!answerEl) return;

        // One-by-one follows the note itself (no extension setting): AnKing
        // note types emit a #one-by-one marker whose content is the field
        // value — non-empty means the note wants one-by-one; empty or absent
        // means normal reveal, exactly like Anki.
        const marker = answerEl.querySelector('#one-by-one');
        if (!marker || marker.textContent.trim() === '') return;

        if (!answerEl.querySelector('.cloze')) return;

        if (oneByOneInstance) {
            oneByOneInstance.dispose();
            oneByOneInstance = null;
        }
        oneByOneInstance = setupAnkingOneByOne(shadowRoot);

        const hideBtn = shadowRoot.getElementById('anki-hide-all-btn');
        if (hideBtn) {
            hideBtn.style.display = 'inline-block';
            hideBtn.onclick = (e) => {
                e.preventDefault();
                e.stopPropagation();
                oneByOneInstance?.hideAll();
            };
        }
    }

    // ---- showCard helpers -----------------------------------------------
    // Each function below was inlined inside showCard until it grew to 500+
    // lines. They close over module-level state (shadowHost, shadowRoot,
    // cardState, isLockdownActive) where it'd be tedious to thread through.

    function buildInternalCSS(theme, lockdown, state, darkMode, cardCSS, forceTextColor) {
        return `
            :host { all: initial; }
            #anki-review-container {
                position: relative;
                opacity: 0;
                transition: opacity 0.2s ease-in;
                /* Focus/lockdown owns the screen for the session, so it gets the
                   room (matches overlay.css's body.lockdown #shell). Passive
                   stays at the user's dragged/resized size — cardState. */
                width: ${lockdown ? '94vw' : (state.width + 'px')};
                height: ${lockdown ? '92vh' : (state.height + 'px')};
                max-width: ${lockdown ? '1040px' : 'calc(100vw - 20px)'};
                max-height: ${lockdown ? '92vh' : 'calc(100vh - 20px)'};
                min-width: min(300px, 100vw);
                min-height: min(200px, 100vh);
                background-color: ${theme.bg};
                color: ${theme.text};
                border: ${lockdown ? 'none' : theme.border};
                border-radius: 12px;
                box-shadow: ${lockdown ? '0 20px 50px rgba(0,0,0,0.5)' : theme.shadow};
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
                display: flex;
                flex-direction: column;
                overflow: hidden;
                text-align: left;
                font-size: 16px;
            }
            .card-loaded { opacity: 1 !important; }

            .drag-header {
                height: 24px;
                background: #e0e0e0;
                cursor: move;
                display: flex;
                justify-content: center;
                align-items: center;
                border-bottom: 1px solid #d0d0d0;
                flex-shrink: 0;
            }
            .drag-grip { width: 40px; height: 4px; background: #bbb; border-radius: 2px; }
            .drag-header:hover { background: #d0d0d0; }

            .resize-handle-bl {
                position: absolute; bottom: 0; left: 0;
                width: 15px; height: 15px; cursor: sw-resize; z-index: 100;
            }
            .resize-handle-br {
                position: absolute; bottom: 0; right: 0;
                width: 15px; height: 15px; cursor: se-resize; z-index: 100;
            }

            /* Image Occlusion Enhanced */
            #io-wrapper { position: relative; max-width: 100%; display: inline-block; }
            #io-original { position: relative; display: block !important; max-width: 100%; }
            #io-original img { visibility: visible !important; display: block !important; max-width: 100% !important; height: auto !important; }
            #io-overlay { position: absolute; top: 0; left: 0; width: 100%; height: 100%; }
            #io-overlay img { max-width: 100%; height: auto; }

            /* Lockdown / Focus theme */
            .lockdown-progress-container {
                position: absolute; top: 0; left: 0; right: 0;
                height: 4px; background-color: #f0f0f0; z-index: 20;
            }
            .lockdown-progress-fill {
                height: 100%; background: #2e2e2e; width: 0%;
                transition: width 0.4s ease;
                box-shadow: 0 0 10px rgba(0,0,0,0.1);
            }
            .lockdown-header {
                display: flex; justify-content: space-between; align-items: center;
                padding: 18px 20px 0 20px; margin-bottom: 5px;
            }
            .lockdown-after { margin-left: 8px; font-weight: 400; opacity: 0.6; text-transform: none; letter-spacing: 0; }
            .lockdown-label {
                font-size: 10px; font-weight: 700; letter-spacing: 1.2px;
                text-transform: uppercase; color: #9b9a97;
                display: flex; align-items: center; gap: 6px;
            }
            .lockdown-label::before {
                content: ''; display: block;
                width: 6px; height: 6px;
                background: #d44c47; border-radius: 50%;
            }
            .lockdown-counter {
                font-size: 11px; font-weight: 600; color: #37352f;
                background: #f1f1ef; padding: 4px 8px; border-radius: 4px;
            }

            /* Long unbroken strings wrap; wide tables scroll inside the card. */
            #anki-question, #anki-answer { overflow-wrap: anywhere; }
            #anki-question table, #anki-answer table {
                display: block; max-width: 100%; overflow-x: auto; overflow-wrap: normal;
            }
            .anki-card-content {
                background-color: transparent;
                color: ${theme.text};
                padding: 20px;
                overflow-y: auto;
                /* Reaching the end of a long card must not hand the scroll to
                   the page underneath — especially in Focus, where the page is
                   meant to be untouchable. */
                overscroll-behavior: contain;
                flex-grow: 1;
                /* Deck CSS is the note author's, and AnKing/AnkiHub note types
                   pin their tag display with position:fixed. Fixed elements
                   resolve against the VIEWPORT, so that markup escaped the card
                   and smeared across the bottom of the screen (multiple copies
                   overlapping each other) — under the Focus overlay, no less.
                   contain:paint makes this element the containing block for
                   absolutely AND fixed positioned descendants, so deck layout
                   stays inside the card where it belongs. position:relative
                   does the same for the absolute-positioned case.
                   The v2 renderer never had this bug: its card lives in an
                   iframe, whose viewport already bounds fixed positioning. */
                position: relative;
                contain: paint;
            }
            ${forceTextColor ? `
            /* Dark theme + a note type WITHOUT night_mode support: its day
               palette would be unreadable on our dark card, so flatten text to
               the theme color (legacy behavior). Note types that ship
               night_mode styles render with their own palette instead — the
               card looks like it does in Anki. */
            /* Not inside rendered math: KaTeX hides spacer glyphs with an
               inline color: transparent, and this would paint them back in
               (a stray "X" over the 2 in H2O). Math inherits the color. */
            .anki-card-content p, .anki-card-content div, .anki-card-content span:not(.katex *) {
                color: ${theme.text} !important;
            }` : ''}
            /* Anki separates question and answer with <hr id=answer>; give it
               a subtle default (a note type that styles hr itself wins). */
            .anki-card-content hr {
                border: none;
                border-top: 1px solid ${darkMode ? '#454545' : '#dedede'};
                margin: 14px 0;
            }
            .anki-card-content img { max-width: 100%; height: auto; display: block; margin: 10px auto; }

            /* AnKing/AnkiHub note types render their OWN tag footer
               (#tags-container + the clickable-tags variants), pinned with
               position:fixed. contain:paint (above) already stops it escaping
               the card, but inside the card it still smears the full tag
               paths over the answer as an overlapping pile. Kill it at the
               source — tags belong to the extension's own strip
               (Settings → "Show tags under the card"). */
            .anki-card-content #tags-container,
            .anki-card-content .tags-container,
            .anki-card-content #clickable-tags,
            .anki-card-content .clickable-tags {
                display: none !important;
            }

            /* Anki-style bottom bar: Edit left, answer controls centered,
               More right (replaces the old floating ✏️ corner button). */
            .anki-card-controls {
                padding: 12px 14px;
                background-color: ${theme.controlsBg};
                border-top: 1px solid ${theme.controlsBorder};
                display: flex;
                justify-content: space-between;
                align-items: flex-end;
                gap: 10px;
                flex-shrink: 0;
            }
            /* align-items:center is load-bearing: without it this column's
               default 'stretch' blows Show Answer out to the full bar width
               and left-packs the ease row inside a full-width flex line. */
            .anki-controls-center {
                flex: 1; min-width: 0;
                display: flex; flex-direction: column; align-items: center; gap: 8px;
            }
            #anki-show-answer-btn { padding: 8px 18px; }
            /* Narrow card: ratings get their own full-width row, four across,
               instead of stacking in the gap between Edit and More. */
            #anki-review-container { container-type: inline-size; }
            @container (max-width: 460px) {
                .anki-card-controls { flex-wrap: wrap; padding: 8px 10px; gap: 6px; }
                .anki-controls-center { order: -1; flex: 1 1 100%; }
                #anki-answer-buttons { flex-wrap: nowrap; gap: 4px; width: 100%; }
                #anki-answer-buttons button { flex: 1 1 0; min-width: 0; padding: 6px 2px; font-size: 12px; }
            }
            /* Feedback: press, chosen rating, keyboard focus, answer reveal. */
            #anki-review-container button { transition: transform 0.08s ease, opacity 0.15s ease, background-color 0.15s ease; }
            #anki-review-container button:active:not(:disabled) { transform: scale(0.97); }
            #anki-review-container button:focus-visible { outline: 2px solid #2383e2; outline-offset: 2px; }
            #anki-answer-buttons button:disabled { opacity: 0.35; cursor: default; }
            #anki-answer-buttons button.is-chosen { opacity: 1; background: ${darkMode ? '#3a3a3a' : '#ebebea'}; }
            @keyframes anki-reveal { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }
            #anki-answer.is-revealed { animation: anki-reveal 0.16s ease-out; }
            @keyframes anki-count { 50% { transform: scale(1.12); } }
            .lockdown-counter.is-bumped { animation: anki-count 0.25s ease-out; }
            @media (prefers-reduced-motion: reduce) {
                #anki-review-container *, #anki-review-container { animation: none !important; transition: none !important; }
            }
            /* Four ease buttons exceed the 300px min card width — wrap rather
               than overflow, staying centered on each line. */
            #anki-answer-buttons {
                display: none;
                max-width: 100%;
                flex-wrap: wrap;
                justify-content: center;
                gap: 8px;
            }
            .anki-card-controls .anki-chip {
                padding: 7px 12px;
                font-size: 12px;
                font-weight: 500;
                border-radius: 6px;
                border: 1px solid ${theme.btnBorder};
                background: ${theme.btnBg};
                color: ${theme.btnText};
                cursor: pointer;
                white-space: nowrap;
            }
            .anki-more-wrap { position: relative; }
            /* The menu is ~500px of items inside a card that defaults to 300px
               and is overflow:hidden — so it must scroll on its own. Without
               overflow-y it isn't a scroll container at all and the wheel
               chains straight to the host page; overscroll-behavior stops that
               chaining again once the menu hits its end. max-height is set per
               open in openMoreMenu(), which measures the real card. */
            .anki-more-menu {
                position: absolute; right: 0; bottom: calc(100% + 8px);
                min-width: 210px; padding: 6px;
                background: ${theme.bg};
                border: 1px solid ${theme.controlsBorder};
                border-radius: 10px;
                box-shadow: 0 10px 32px rgba(0,0,0,0.32);
                z-index: 60;
                text-align: left;
                overflow-y: auto;
                overscroll-behavior: contain;
                scrollbar-width: thin;
            }
            .anki-more-menu button.anki-menu-item {
                all: unset; box-sizing: border-box; width: 100%; cursor: pointer;
                padding: 8px 10px; border-radius: 6px; font-size: 13px;
                color: ${theme.text};
                display: flex; justify-content: space-between; align-items: center; gap: 18px;
            }
            .anki-more-menu button.anki-menu-item:hover { background: rgba(128,128,128,0.16); }
            .anki-more-menu .anki-menu-danger { color: #d44c47; }
            .anki-menu-kbd { font-size: 11px; opacity: 0.55; }
            .anki-menu-head {
                font-size: 10px; text-transform: uppercase; letter-spacing: 0.6px;
                opacity: 0.5; padding: 6px 10px 2px; color: ${theme.text};
            }
            .anki-menu-sep { height: 1px; background: ${theme.controlsBorder}; margin: 5px 2px; }
            .anki-flag-row { display: flex; gap: 5px; padding: 4px 10px 6px; }
            /* Out-specifies '.anki-card-controls button' (the menu lives
               inside the controls bar), else the swatches take its padding. */
            .anki-card-controls .anki-flag-dot {
                flex: 0 0 auto;
                width: 17px; height: 17px; min-width: 17px;
                border-radius: 50%; padding: 0; margin: 0;
                border: 1px solid ${theme.btnBorder}; cursor: pointer; background: transparent;
                font-size: 9px; line-height: 15px; text-align: center;
                color: ${theme.text}; opacity: 0.9;
                display: block;
            }
            /* Transient result line for More-menu actions. */
            .anki-toast {
                position: absolute; left: 50%; transform: translateX(-50%);
                bottom: 84px; z-index: 70;
                background: ${darkMode ? '#f0f0f0' : '#2e2e2e'};
                color: ${darkMode ? '#1c1c1c' : '#fff'};
                padding: 7px 14px; border-radius: 8px; font-size: 12.5px;
                box-shadow: 0 8px 26px rgba(0,0,0,0.3); max-width: 86%;
            }
            .anki-toast.bad { background: #d44c47; color: #fff; }
            /* Card Info panel — same slot as the field editor. */
            #anki-card-info {
                position: absolute; inset: 0; z-index: 45;
                background: ${theme.bg}; overflow-y: auto; padding: 18px 20px 22px;
                overscroll-behavior: contain;
                color: ${theme.text};
            }
            #anki-card-info h3 { margin: 0 0 10px; font-size: 15px; }
            #anki-card-info table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
            #anki-card-info td { padding: 5px 0; border-bottom: 1px solid ${theme.controlsBorder}; }
            #anki-card-info td:first-child { opacity: 0.6; width: 42%; }
            #anki-card-info button {
                margin-top: 14px; padding: 7px 14px; border-radius: 7px;
                border: 1px solid ${theme.btnBorder};
                background: ${theme.btnBg}; color: ${theme.btnText}; cursor: pointer;
            }
            .anki-card-controls button {
                padding: 10px 20px;
                border: 1px solid ${theme.btnBorder};
                border-radius: 6px;
                background-color: ${theme.btnBg};
                color: ${theme.btnText};
                cursor: pointer;
                font-weight: 600;
            }
            .hide-all-btn,
            .io-control-btn {
                position: absolute;
                z-index: 5;
                padding: 6px 12px;
                font-size: 12px;
                font-weight: 500;
                border: 1px solid ${theme.btnBorder};
                border-radius: 6px;
                background-color: ${theme.btnBg};
                color: ${theme.btnText};
                cursor: pointer;
                opacity: 0.85;
                box-shadow: 0 2px 6px rgba(0,0,0,0.12);
                transition: opacity 0.15s ease, transform 0.15s ease;
            }
            .hide-all-btn:hover,
            .io-control-btn:hover { opacity: 1; transform: translateY(-1px); }

            /* Shifted left of the ✏️ corner button so cloze one-by-one cards
               (which show Hide All) don't stack the two on top of each other. */
            .hide-all-btn { bottom: 78px; right: 46px; }
            .io-reveal-answer { bottom: 118px; left: 14px; }
            .io-reveal-all    { bottom: 78px;  left: 14px; }

            #anki-queue-status {
                position: absolute; top: 12px; right: 16px;
                background-color: rgba(0, 0, 0, 0.6);
                color: white;
                padding: 4px 10px; border-radius: 12px;
                font-size: 12px; font-weight: 500; display: none;
            }
            .anki-audio-button {
                display: inline-flex; align-items: center; justify-content: center;
                padding: 6px 12px; font-size: 14px; background-color: #007bff;
                color: white;
                border: none; border-radius: 4px; cursor: pointer; margin: 5px;
            }
            .anki-audio-button:hover { background-color: #0056b3; }

            /* Fixed-height single row. Horizontal scroll when many tags so
               the strip never eats more than ~28px of vertical space. */
            .anki-script-hint {
                flex-shrink: 0;
                display: flex; align-items: center; gap: 8px;
                padding: 6px 12px;
                font-size: 12px; line-height: 1.35;
                color: ${theme.text};
                background: ${theme.controlsBg};
                border-top: 1px solid ${theme.controlsBorder};
            }
            .anki-script-hint span { flex: 1; opacity: 0.8; }
            .anki-script-hint button {
                flex-shrink: 0; padding: 3px 8px; font-size: 12px; cursor: pointer;
                color: ${theme.text}; background: transparent;
                border: 1px solid ${theme.controlsBorder}; border-radius: 6px;
            }
            .anki-tag-strip {
                flex-shrink: 0;
                display: flex; gap: 6px;
                padding: 4px 12px;
                height: 28px;
                box-sizing: border-box;
                background-color: ${theme.controlsBg};
                border-top: 1px solid ${theme.controlsBorder};
                overflow-x: auto;
                overflow-y: hidden;
                white-space: nowrap;
                align-items: center;
                scrollbar-width: thin;
                scrollbar-color: ${darkMode ? 'rgba(255,255,255,0.15) transparent' : 'rgba(0,0,0,0.18) transparent'};
            }
            .anki-tag-strip::-webkit-scrollbar { height: 4px; }
            .anki-tag-strip::-webkit-scrollbar-track { background: transparent; }
            .anki-tag-strip::-webkit-scrollbar-thumb {
                background: ${darkMode ? 'rgba(255,255,255,0.15)' : 'rgba(0,0,0,0.18)'};
                border-radius: 2px;
            }
            .anki-tag-chip {
                flex-shrink: 0;
                font-size: 11px;
                font-weight: 500;
                line-height: 1.4;
                padding: 2px 8px;
                border-radius: 999px;
                background-color: ${darkMode ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.05)'};
                color: ${theme.text};
                opacity: 0.85;
                /* Cap width + ellipsize so a long leaf (or a non-hierarchical
                   tag) can never blow the single-row strip out to a mile wide. */
                max-width: 22ch;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
                cursor: default;
            }

            .lockdown-pause-btn {
                font-size: 11px; font-weight: 600;
                padding: 4px 10px;
                border: 1px solid #d0d0d0;
                border-radius: 4px;
                background: white; color: #37352f;
                cursor: pointer;
                transition: opacity 0.15s ease;
            }
            /* The escape hatch belongs in the overlay, not only in the popup:
               during Focus the page is covered, so "click the toolbar icon" is
               a worse instruction than a visible button. Matches the v2 shell,
               which has carried Emergency Unlock in its header all along. */
            .lockdown-unlock-btn {
                font-size: 11px; font-weight: 600;
                padding: 4px 10px;
                border: 1px solid #d0d0d0;
                border-radius: 4px;
                background: transparent; color: #9b9a97;
                cursor: pointer;
                transition: color 0.15s ease, border-color 0.15s ease;
            }
            .lockdown-unlock-btn:hover { color: #d44c47; border-color: #d44c47; }
            .lockdown-unlock-btn[hidden] { display: none; }
            .lockdown-pause-btn:hover:not(:disabled) { background: #f1f1ef; }
            .lockdown-pause-btn:disabled {
                opacity: 0.4; cursor: not-allowed;
            }

            /* Type-in-the-answer ({{type:...}}) */
            .anki-type-input {
                display: block;
                width: min(420px, 92%);
                margin: 14px auto 6px;
                padding: 9px 12px;
                font-size: 16px;
                font-family: inherit;
                color: ${theme.text};
                background: ${theme.btnBg};
                border: 1px solid ${theme.btnBorder};
                border-radius: 6px;
                box-sizing: border-box;
            }
            .anki-type-input:focus { outline: none; border-color: #2196F3; }
            .anki-type-diff { text-align: center; margin: 10px 0; }
            .anki-typeans {
                display: inline-block;
                font-family: ui-monospace, Menlo, Consolas, monospace;
                font-size: 15px;
                padding: 2px 4px;
                border-radius: 4px;
                white-space: pre-wrap;
                word-break: break-word;
            }
            .anki-typeans-arrow { opacity: 0.5; }
            .typeGood   { background: ${darkMode ? '#2e5b28' : '#ade0a6'}; color: ${darkMode ? '#d9f0d4' : '#1c3018'}; border-radius: 2px; }
            .typeBad    { background: ${darkMode ? '#6b2521' : '#f2b7b3'}; color: ${darkMode ? '#f6d9d7' : '#3d100d'}; border-radius: 2px; text-decoration: line-through; }
            .typeMissed { background: ${darkMode ? '#4a4a4a' : '#e0e0e0'}; color: ${darkMode ? '#e6e6e6' : '#333'}; border-radius: 2px; }

            /* In-session field editor */
            #anki-field-editor {
                position: absolute;
                inset: 0;
                z-index: 40;
                background: ${theme.bg};
                overflow-y: auto;
                overscroll-behavior: contain;
            }
            .afe-inner { padding: 20px 22px 26px; }
            .afe-title { font-weight: 600; font-size: 15px; color: ${theme.text}; margin-bottom: 4px; }
            .afe-hint { font-weight: 400; font-size: 11px; opacity: 0.6; }
            .afe-label {
                display: block; margin: 12px 0 4px;
                font-size: 10px; font-weight: 700; letter-spacing: 0.8px;
                text-transform: uppercase; color: ${theme.text}; opacity: 0.65;
            }
            .afe-field {
                width: 100%; box-sizing: border-box; resize: vertical;
                font: 13px ui-monospace, Menlo, Consolas, monospace;
                color: ${theme.text}; background: ${theme.btnBg};
                border: 1px solid ${theme.btnBorder}; border-radius: 6px;
                padding: 8px 10px;
            }
            .afe-field:focus { outline: none; border-color: #2196F3; }
            .afe-actions { display: flex; gap: 10px; justify-content: flex-end; margin-top: 16px; }
            .afe-actions button {
                padding: 8px 16px; border-radius: 6px; cursor: pointer; font-weight: 600;
                border: 1px solid ${theme.btnBorder}; background: ${theme.btnBg}; color: ${theme.btnText};
            }
            #afe-save { background: #2e7d32; border-color: #2e7d32; color: white; }
            #afe-status { margin-top: 10px; font-size: 12px; color: ${theme.text}; opacity: 0.85; min-height: 16px; }

            /* ✏️ floats in the card's bottom-right corner, inside the content
               box and above the controls bar (78px clears it — same anchor the
               Hide All button uses). */
            .edit-card-btn {
                position: absolute;
                bottom: 78px; right: 12px;
                background: none; border: none;
                font-size: 16px; line-height: 1;
                cursor: pointer; padding: 4px;
                opacity: 0.5; z-index: 10;
                transition: opacity 0.15s ease;
            }
            .edit-card-btn:hover { opacity: 1; }

            .card img {
                max-width: 100%;
                max-height: calc(85vh - 150px);
                object-fit: contain;
                display: block;
                margin: 10px auto;
            }
            .close-card-btn {
                position: absolute; top: 28px; right: 10px; left: auto;
                background: none; border: none; color: #aaa;
                font-size: 20px; cursor: pointer; padding: 4px;
                line-height: 1; z-index: 10;
            }
            .close-card-btn:hover { color: #555; }

            ${darkMode ? `
            .anki-card-content img { opacity: 0.9; border-radius: 4px; }
            /* Image-occlusion masks must stay fully opaque — the dim rule above
               would otherwise make masks see-through and reveal the answer. */
            .anki-card-content #io-overlay img,
            .anki-card-content #io-original img,
            .anki-card-content #io-overlay svg,
            .anki-card-content #io-overlay rect,
            .anki-card-content .io-overlay img {
                opacity: 1 !important;
                border-radius: 0 !important;
            }
            ` : ''}

            ${cardCSS}
        `;
    }

    // Escape a value for safe interpolation into innerHTML. Card question/answer
    // HTML is rendered as-is on purpose, but bare values like deck names and tags
    // must be escaped so a stray '<' can't break — or inject into — the markup.
    function escapeHTML(s) {
        return String(s).replace(/[&<>"']/g, c =>
            ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
    }

    // AnKing / AnkiHub decks (e.g. the MCAT deck) use deeply nested tags like
    // "##AK_MCAT_v2::#Kaplan::Biochemistry::Ch-08-Biological-Membranes". The old
    // strip rendered each FULL path as a pill, which buried the only useful part
    // — the leaf — off the right edge, and the '#' we prepended doubled up on
    // tags that already begin with a sigil (# ## $ ! ^). Show just the leaf as
    // the label and keep the full path in the tooltip.
    function tagLeaf(tag) {
        const parts = String(tag).split('::').filter(Boolean);
        return parts.length ? parts[parts.length - 1] : String(tag);
    }
    function buildTagStripHTML(tags) {
        if (!Array.isArray(tags) || tags.length === 0) return '';
        const chips = tags.map(t => {
            const leaf = tagLeaf(t);
            const prefix = /^[#$!^]/.test(leaf) ? '' : '#'; // don't double an existing sigil
            return `<span class="anki-tag-chip" title="${escapeHTML(t)}">${prefix}${escapeHTML(leaf)}</span>`;
        }).join('');
        return `<div class="anki-tag-strip">${chips}</div>`;
    }

    function buildContainerHTML(processedQuestion, processedAnswer, card, cardClasses, showTags) {
        const tags = card.tags;
        return `
            <div id="anki-review-container">
                ${!isLockdownActive ? `
                    <div class="drag-header" id="drag-header"><div class="drag-grip"></div></div>
                    <div class="resize-handle-bl" id="resize-bl"></div>
                    <div class="resize-handle-br" id="resize-br"></div>
                ` : ''}

                <button id="anki-close-btn" class="close-card-btn" title="Close">×</button>
                ${isLockdownActive ? `
                    <div class="lockdown-progress-container">
                        <div id="lockdown-progress-fill" class="lockdown-progress-fill"></div>
                    </div>
                    <div class="lockdown-header">
                        <div class="lockdown-label">Focus<span class="lockdown-after">${escapeHTML(lockdownAfterText)}</span></div>
                        <div style="display:flex; gap:8px; align-items:center;">
                            <button id="anki-lockdown-pause-btn" class="lockdown-pause-btn" title="Give yourself a 15-second break (one-time use)">Pause 15s</button>
                            <button id="anki-lockdown-unlock-btn" class="lockdown-unlock-btn" title="Skip this session, the next one costs 2× cards">Emergency Unlock</button>
                            <div id="lockdown-status-text" class="lockdown-counter">-- / --</div>
                        </div>
                    </div>
                ` : ''}

                <div id="anki-queue-status"></div>

                <div class="anki-card-content ${cardClasses}">
                    <div id="anki-question">${processedQuestion}</div>
                    <div id="anki-answer" style="display: none;">${processedAnswer}</div>
                </div>

                <button id="anki-hide-all-btn" class="hide-all-btn" style="display: none;" title="Re-hide all revealed clozes">Hide all</button>
                <button id="anki-io-reveal-answer" class="io-control-btn io-reveal-answer" style="display: none;" title="Reveal only the mask this card is testing">Reveal answer</button>
                <button id="anki-io-reveal-all" class="io-control-btn io-reveal-all" style="display: none;" title="Reveal every mask on the image">Reveal all</button>

                ${showTags ? buildTagStripHTML(tags) : ''}

                <div class="anki-card-controls">
                    <button id="anki-edit-btn" class="anki-chip" title="Edit this card's fields (E)">Edit</button>
                    <div class="anki-controls-center">
                    <button id="anki-show-answer-btn">Show Answer <span style="opacity:0.5; font-weight:400; font-size:12px; margin-left:5px;">(Space)</span></button>
                    <div id="anki-answer-buttons">
                        <button data-ease="1" style="border-bottom: 3px solid #FF5252">Again (1)</button>
                        <button data-ease="2" style="border-bottom: 3px solid #FFAB40">Hard (2)</button>
                        <button data-ease="3" style="border-bottom: 3px solid #4CAF50">Good (3)</button>
                        <button data-ease="4" style="border-bottom: 3px solid #2196F3">Easy (4)</button>
                    </div>
                    </div>
                    <div class="anki-more-wrap">
                        <button id="anki-more-btn" class="anki-chip" title="More actions">More ▾</button>
                        <div id="anki-more-menu" class="anki-more-menu" style="display:none;"></div>
                    </div>
                </div>
            </div>
        `;
    }

    function applyShadowHostPosition() {
        if (isLockdownActive) {
            shadowHost.style.cssText = `
                position: fixed !important;
                top: 0 !important; left: 0 !important;
                width: 100vw !important;
                height: 100vh !important;
                z-index: 2147483647 !important;
                display: flex !important;
                align-items: center !important;
                justify-content: center !important;
                background: rgba(0, 0, 0, 0.85) !important;
                backdrop-filter: blur(10px) !important;
            `;
            return;
        }

        // Passive mode: clamp saved coords to viewport so a smaller window
        // doesn't strand the card off-screen.
        const margin = 10;
        const w = cardState.width || 400;
        const h = cardState.height || 300;
        const maxTop = Math.max(margin, window.innerHeight - h - margin);
        const maxLeft = Math.max(margin, window.innerWidth - w - margin);

        const top = cardState.top !== null
            ? `${Math.max(margin, Math.min(cardState.top, maxTop))}px`
            : 'auto';
        const left = cardState.left !== null
            ? `${Math.max(margin, Math.min(cardState.left, maxLeft))}px`
            : 'auto';

        // First-run default: bottom-right.
        const bottom = cardState.top === null ? '20px' : 'auto';
        const right = cardState.left === null ? '20px' : 'auto';

        shadowHost.style.cssText = `
            position: fixed;
            top: ${top};
            left: ${left};
            bottom: ${bottom};
            right: ${right};
            z-index: 2147483647;
            display: block;
        `;
    }

    function wireDragAndResize() {
        if (isLockdownActive) return;
        const container = shadowRoot.getElementById('anki-review-container');
        const header = shadowRoot.getElementById('drag-header');
        if (!container || !header) return;

        const saveState = () => {
            const rect = shadowHost.getBoundingClientRect();
            cardState = {
                top: rect.top,
                left: rect.left,
                width: container.offsetWidth,
                height: container.offsetHeight,
            };
            chrome.storage.local.set({ ankiCardState: cardState });
        };

        // Dragging via the top header
        header.addEventListener('mousedown', (e) => {
            e.preventDefault();
            const startX = e.clientX;
            const startY = e.clientY;
            const rect = shadowHost.getBoundingClientRect();

            shadowHost.style.bottom = 'auto';
            shadowHost.style.right = 'auto';
            shadowHost.style.left = rect.left + 'px';
            shadowHost.style.top = rect.top + 'px';

            const onMouseMove = (ev) => {
                // Clamp to current viewport so the card can't be dragged off-screen
                // (matters most in split-screen / small windows).
                const margin = 10;
                const w = container.offsetWidth;
                const h = container.offsetHeight;
                const maxLeft = Math.max(margin, window.innerWidth - w - margin);
                const maxTop = Math.max(margin, window.innerHeight - h - margin);
                const newLeft = Math.max(margin, Math.min(rect.left + ev.clientX - startX, maxLeft));
                const newTop = Math.max(margin, Math.min(rect.top + ev.clientY - startY, maxTop));
                shadowHost.style.left = newLeft + 'px';
                shadowHost.style.top = newTop + 'px';
            };
            const onMouseUp = () => {
                window.removeEventListener('mousemove', onMouseMove);
                window.removeEventListener('mouseup', onMouseUp);
                saveState();
            };
            window.addEventListener('mousemove', onMouseMove);
            window.addEventListener('mouseup', onMouseUp);
        });

        const setupResize = (handleId, isBottomLeft) => {
            const handle = shadowRoot.getElementById(handleId);
            if (!handle) return;
            handle.addEventListener('mousedown', (e) => {
                e.preventDefault();
                const startX = e.clientX;
                const startY = e.clientY;
                const startW = container.offsetWidth;
                const startH = container.offsetHeight;
                const rect = shadowHost.getBoundingClientRect();

                shadowHost.style.bottom = 'auto';
                shadowHost.style.right = 'auto';
                shadowHost.style.left = rect.left + 'px';
                shadowHost.style.top = rect.top + 'px';

                const onMouseMove = (ev) => {
                    container.style.height = Math.max(200, startH + (ev.clientY - startY)) + 'px';
                    if (isBottomLeft) {
                        const newWidth = Math.max(300, startW + (startX - ev.clientX));
                        container.style.width = newWidth + 'px';
                        shadowHost.style.left = (rect.left - (newWidth - startW)) + 'px';
                    } else {
                        container.style.width = Math.max(300, startW + (ev.clientX - startX)) + 'px';
                    }
                };
                const onMouseUp = () => {
                    window.removeEventListener('mousemove', onMouseMove);
                    window.removeEventListener('mouseup', onMouseUp);
                    saveState();
                };
                window.addEventListener('mousemove', onMouseMove);
                window.addEventListener('mouseup', onMouseUp);
            });
        };

        setupResize('resize-bl', true);
        setupResize('resize-br', false);
    }

    // Wire up Image-Occlusion controls. Detects IO cards (presence of #io-overlay)
    // and shows up to two custom buttons:
    //   • Reveal Answer — hides only the .qshape rect(s) so the answer shows.
    //                     ONLY shown when we can actually identify the active
    //                     shape inline. If the overlay is an <img> (IO Enhanced)
    //                     or the template doesn't use the .qshape convention,
    //                     this button stays hidden — falling back to "hide the
    //                     entire overlay" would just duplicate Reveal All.
    //   • Reveal All    — toggles the entire overlay (works for both inline-SVG
    //                     and <img>-based overlays). Always shown on IO cards.
    // Anki's own #io-revl-btn (if present) is repointed to the Reveal All path.
    function wireImageOcclusionControls() {
        if (!shadowRoot) return;
        const revealAnswerBtn = shadowRoot.getElementById('anki-io-reveal-answer');
        const revealAllBtn = shadowRoot.getElementById('anki-io-reveal-all');
        if (!revealAnswerBtn || !revealAllBtn) return;

        // Both question and answer can have their own #io-overlay. After "Show
        // Answer" the question is display:none, but getElementById still finds
        // it first — so toggles silently target a hidden node. Scope to the
        // currently visible side instead.
        const questionEl = shadowRoot.getElementById('anki-question');
        const answerEl = shadowRoot.getElementById('anki-answer');
        const answerVisible = answerEl && answerEl.style.display !== 'none';
        const activeSide = answerVisible ? answerEl : questionEl;
        const overlay = activeSide
            ? (activeSide.querySelector('#io-overlay') || activeSide.querySelector('.io-overlay'))
            : null;

        if (!overlay) {
            // Not an IO card (or this side has no overlay). Hide buttons so
            // they don't sit there doing nothing.
            revealAnswerBtn.style.display = 'none';
            revealAllBtn.style.display = 'none';
            return;
        }

        // Try a few selectors that cover IO Enhanced + Anki built-in IO conventions.
        const findActiveShapes = () => {
            const sels = [
                '#qshape',
                '.qshape',
                '[class~="qshape"]',
                '.active',
                '.image-occlusion-active',
            ];
            for (const sel of sels) {
                const found = overlay.querySelectorAll(sel);
                if (found.length > 0) return Array.from(found);
            }
            return [];
        };

        const setOverlayHidden = (hidden) => {
            overlay.style.opacity = hidden ? '0' : '';
            overlay.style.visibility = hidden ? 'hidden' : '';
            // display:none on SVG can break layout calc, so we use opacity+visibility
            // for the overlay container, but force the inner <g> too as belt-and-suspenders.
            const svgGroup = overlay.querySelector('g');
            if (svgGroup) svgGroup.style.display = hidden ? 'none' : '';
        };

        // Reveal All is always available — works for both inline-SVG and <img> overlays.
        revealAllBtn.style.display = 'inline-block';

        // Reveal Answer only appears when there's a specific active shape we can target.
        const activeShapes = findActiveShapes();
        if (activeShapes.length > 0) {
            revealAnswerBtn.style.display = 'inline-block';
            revealAnswerBtn.textContent = 'Reveal answer';
        } else {
            // Explicit hide: this re-runs after Show Answer, where the answer
            // side usually has no .qshape; leaving the previous state would
            // show a button that does nothing.
            revealAnswerBtn.style.display = 'none';
            dlog('CONTENT: IO card detected but no active shape found (qshape/active class). ' +
                        'Reveal Answer hidden, use Reveal All. Overlay sample:',
                        overlay.innerHTML.slice(0, 250));
        }
        // Reset Reveal All label too, since we re-wire across sides.
        revealAllBtn.textContent = 'Reveal all';

        let answerToggled = false;
        let allToggled = false;

        revealAnswerBtn.onclick = (e) => {
            e.preventDefault();
            e.stopPropagation();
            const shapes = findActiveShapes();
            if (shapes.length === 0) return; // defensive: button shouldn't be visible without shapes
            answerToggled = !answerToggled;
            shapes.forEach(s => {
                s.style.opacity = answerToggled ? '0' : '';
                s.style.visibility = answerToggled ? 'hidden' : '';
            });
            revealAnswerBtn.textContent = answerToggled ? 'Hide answer' : 'Reveal answer';
        };

        revealAllBtn.onclick = (e) => {
            e.preventDefault();
            e.stopPropagation();
            allToggled = !allToggled;
            setOverlayHidden(allToggled);
            revealAllBtn.textContent = allToggled ? 'Hide all' : 'Reveal all';
        };

        // Repoint Anki's own Toggle Mask button (if the template includes one)
        // at our Reveal All path so it actually does something.
        shadowRoot.querySelectorAll('#io-revl-btn, .io-revl-btn').forEach(btn => {
            btn.removeAttribute('onclick');
            btn.onclick = null;
            const fresh = btn.cloneNode(true);
            btn.parentNode.replaceChild(fresh, btn);
            fresh.addEventListener('click', (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                revealAllBtn.click();
            });
        });
    }

    /**
     * MODIFIED - The persistent <audio> player has been REMOVED as it is no longer needed.
     */
    async function showCard(card, queueSize) { // Make this async!
        dlog("CONTENT: showCard called...");
        if (oneByOneInstance) {
            oneByOneInstance.dispose();
            oneByOneInstance = null;
        }
        if (!shadowHost) createShadowDOM();

        // 1. Fetch display preferences
        const { darkMode, showCardTags } =
            await chrome.storage.local.get(['darkMode', 'showCardTags']);

        // 2. Define Colors based on mode (Notion Colors)
        const theme = darkMode ? {
            bg: '#252525',         // Card Background
            text: '#d4d4d4',       // Main Text
            border: '1px solid #2f2f2f',
            shadow: '0 10px 30px rgba(0,0,0,0.5)',
            controlsBg: '#2f2f2f', // Bottom bar background
            controlsBorder: '#3f3f3f',
            btnBg: '#3f3f3f',
            btnText: '#e0e0e0',
            btnBorder: '#505050'
        } : {
            bg: '#f9f9f9',
            text: '#212121',
            border: '1px solid #ccc',
            shadow: '0 4px 12px rgba(0,0,0,0.15)',
            controlsBg: '#f5f5f5',
            controlsBorder: '#e0e0e0',
            btnBg: 'white',
            btnText: '#333',
            btnBorder: '#ddd'
        };

        // Text-level template styles (cloze colors, highlights, bolds) always
        // apply — in both themes — because we no longer flatten text colors
        // (except dark mode + a note type with no night_mode support, whose
        // day palette would be unreadable on our dark card).
        //
        // The `.card` class activation — the note type's own fonts, centering
        // and BACKGROUNDS, like inside Anki — is opt-in via the
        // Card display setting, and it is no longer a separate checkbox: this
        // renderer IS the "classic look" half of that toggle, so it never
        // activates the note type's `.card` rules (fonts, centering,
        // backgrounds). Turning the toggle on switches to the v2 renderer,
        // which applies them in full (renderer/card.js). The note's CSS is
        // still injected either way — only the `.card` activation differs.
        const nightCapable = /night_?mode/i.test(card.css || '');
        const cardClasses = '';
        const forceTextColor = darkMode && !nightCapable;
        const internalCSS = buildInternalCSS(theme, isLockdownActive, cardState, darkMode, card.css, forceTextColor);

        // Sanitized again after media processing: the MathJax step decodes
        // entities, which could otherwise turn escaped text back into markup.
        let processedQuestion = sanitizeCardHtml(processCardMedia(sanitizeCardHtml(card.question), card));
        let processedAnswer = sanitizeCardHtml(processCardMedia(sanitizeCardHtml(card.answer), card));

        // {{type:...}} support: swap the [[type:Field]] marker for a real
        // input (question) and a diff placeholder (answer).
        const typing = prepareTypeIn(card, processedQuestion, processedAnswer);
        processedQuestion = typing.question;
        processedAnswer = typing.answer;
        typeInState = typing.state;

        // The stylesheet carries the note type's own CSS, which comes from the
        // deck and is not sanitized. It must go in as text: interpolated into
        // innerHTML, a `</style>` in it would close the tag and the rest would
        // be parsed as markup in the page the user is visiting.
        shadowRoot.innerHTML = `
            <style></style>
            ${buildContainerHTML(processedQuestion, processedAnswer, card, cardClasses, showCardTags === true)}
        `;
        shadowRoot.querySelector('style').textContent = internalCSS;
        currentCard = card;

        wireImageOcclusionControls();
        wireTypeInput();

        // Fade the card in once images are loaded (avoids a layout flash). But
        // on a freshly-navigated page (blacklist sessions) an image load can
        // stall and never fire onload/onerror, which would strand the card at
        // opacity:0 until the tab is re-focused. So we reveal after the images
        // OR a short timeout, whichever wins. This is the "overlay shows but no
        // card visible" fix.
        const images = shadowRoot.querySelectorAll('img');
        const imagePromises = Array.from(images).map(img => {
            if (img.complete) return Promise.resolve();
            return new Promise(resolve => {
                img.onload = resolve;
                img.onerror = resolve;
            });
        });
        const revealCard = () => {
            const container = shadowRoot.getElementById('anki-review-container');
            if (container) container.classList.add('card-loaded');
        };
        Promise.race([
            Promise.all(imagePromises),
            new Promise(resolve => setTimeout(resolve, 600)),
        ]).then(revealCard);

        applyShadowHostPosition();
        wireDragAndResize();

        // A re-render (tab switch, card-follows-you) must not cut a running
        // 15s pause short — re-hide until the stored deadline passes.
        if (isLockdownActive) applyPauseIfActive();

        // Initialize progress bar immediately
        if (isLockdownActive) {
            chrome.storage.local.get(['lockdownCardsCompleted', 'lockdownTotalCards'], (data) => {
                const completed = data.lockdownCardsCompleted || 0;
                const total = data.lockdownTotalCards || 5;
                updateLockdownProgress(completed, total);
            });
        }

        dlog("CONTENT: Card HTML and CSS injected into Shadow DOM.");

        // Attach listeners to elements *inside the shadow DOM*
        const showAnswerBtn = shadowRoot.getElementById('anki-show-answer-btn');
        const answerButtonsContainer = shadowRoot.getElementById('anki-answer-buttons');

        showAnswerBtn.addEventListener('click', async () => {
            const questionEl = shadowRoot.getElementById('anki-question');
            const answerEl = shadowRoot.getElementById('anki-answer');

            // Type-in: capture what was typed and render the Anki-style
            // comparison into the answer side before it becomes visible.
            if (typeInState?.active) {
                const input = shadowRoot.getElementById('anki-type-input');
                typeInState.typed = input ? input.value : '';
                const diffEl = shadowRoot.getElementById('anki-type-diff');
                if (diffEl) diffEl.innerHTML = renderTypeDiff(typeInState.typed, typeInState.expected);
            }

            questionEl.style.display = 'none';
            answerEl.style.display = 'block';
            answerEl.classList.add('is-revealed');
            showAnswerBtn.style.display = 'none';

            answerButtonsContainer.style.display = 'flex';

            document.addEventListener('keydown', handleAnswerShortcuts, true);
            document.addEventListener('keydown', handleSpacebarShortcut, true);

            await maybeStartOneByOne();
            // The answer side may contain its own image-occlusion overlay and
            // its own LaTeX. Re-wire IO buttons against the visible side and
            // re-render math on the now-visible answer.
            wireImageOcclusionControls();
            renderMathInCard();
            // Re-check for white-on-white on the freshly-shown answer.
            if (!darkMode) fixWhiteOnWhiteText(theme.text);
            // Play the answer side's (new) audio, like Anki does on flip.
            autoplayCardAudio(card, 'a');
        });

        // Enable spacebar shortcut for showing answer
        document.addEventListener('keydown', handleSpacebarShortcut, true);

        answerButtonsContainer.querySelectorAll('button').forEach(button => {
            button.addEventListener('click', (e) => {
                if (!ensureAlive()) return;
                // currentTarget, not target: clicks land on the inner
                // interval/label spans, which carry no data-ease.
                const ease = parseInt(e.currentTarget.dataset.ease, 10);
                dlog(`CONTENT: Answer button clicked. Ease: ${ease}`);
                
                // Clean up keyboard listeners before answering
                removeCardKeyListeners();

                // cardId lets the background drop this if it arrives stale
                // (double-click racing the advance) instead of rating the
                // next card blind.
                markAnswered(ease);
                chrome.runtime.sendMessage({ type: 'ANSWER_CARD', ease: ease, cardId: card.cardId });
            });
        });

        /* ... inside showCard function, near other listeners ... */

        // Logic for the close button
        const closeBtn = shadowRoot.getElementById('anki-close-btn');
        if (closeBtn) {
            // Hide the close button if we are in Lockdown mode (no escape!)
            if (isLockdownActive) {
                closeBtn.style.display = 'none';
            } else {
                closeBtn.addEventListener('click', (e) => {
                    e.stopPropagation(); // Prevent triggering other clicks
                    hideCard(); // Call your existing hide function
                });
            }
        }
        attachMediaListeners(); // This function now uses the definitive playback method.
        showScriptHint(card);
        positionCornerButtons();
        updateQueueStatus(queueSize);
        renderMathInCard();
        if (!darkMode) fixWhiteOnWhiteText(theme.text);
        wireLockdownPauseButton();

        // In-session field editing (typo fixes without leaving the session).
        const editBtn = shadowRoot.getElementById('anki-edit-btn');
        if (editBtn) {
            if (!card.noteId || !card.fields || Object.keys(card.fields).length === 0) {
                editBtn.style.visibility = 'hidden'; // keep the bar's spacing
            } else {
                editBtn.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    openFieldEditor(card);
                });
            }
        }
        buildMoreMenu(card);

        // Auto-play the question side's audio (background dedupes re-renders).
        autoplayCardAudio(card, 'q');
    }

    // -------- KaTeX math rendering --------
    // KaTeX is bundled, but not loaded into every page: it is about 300 KB of
    // script and most pages never show a card with math. The first card that
    // contains math asks the background to inject it into this script's own
    // isolated world (see loadKatex) — still no MAIN-world injection and no
    // Trusted-Types violations (KaTeX builds output via createElement, never
    // innerHTML=). CSS is loaded from the extension
    // package, with font URLs rewritten to absolute chrome-extension:// URLs
    // so the @font-face rules resolve inside the shadow root.

    const MATH_DELIMS = [
        { open: '\\[', close: '\\]', display: true },
        { open: '\\(', close: '\\)', display: false },
        { open: '[$$]', close: '[/$$]', display: true },
        { open: '[$]', close: '[/$]', display: false },
    ];
    const MATH_SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'TEXTAREA', 'PRE', 'CODE', 'NOSCRIPT']);
    let _katexCssCache = null;

    async function getKatexCSS() {
        if (_katexCssCache) return _katexCssCache;
        try {
            const cssUrl = chrome.runtime.getURL('vendor/katex/katex.min.css');
            const fontsBase = chrome.runtime.getURL('vendor/katex/fonts/');
            const res = await fetch(cssUrl);
            let css = await res.text();
            // KaTeX CSS uses `url(fonts/Name.woff2)` etc. Rewrite to absolute
            // extension URLs so the shadow root can load them. (URLs in CSS
            // inside a shadow root resolve against the host document, not the
            // CSS file location.)
            css = css.replace(/url\((['"]?)fonts\/([^)'"]+)\1\)/g,
                (_m, q, file) => `url(${fontsBase}${file})`);
            _katexCssCache = css;
            return css;
        } catch (e) {
            console.warn('CONTENT: failed to load KaTeX CSS:', e);
            return '';
        }
    }

    async function injectKatexCSSIntoShadow() {
        if (!shadowRoot) return;
        if (shadowRoot.getElementById('anki-katex-css')) return;
        const css = await getKatexCSS();
        if (!css) return;
        const style = document.createElement('style');
        style.id = 'anki-katex-css';
        style.textContent = css;
        shadowRoot.appendChild(style);
    }

    // Walk text nodes under `root`, splitting on the first math delimiter we
    // find and replacing the math span with a KaTeX-rendered <span>. We loop
    // on the post-split tail so multiple equations in one text node all get
    // picked up. Non-text / skip-tag nodes are recursed into.
    function renderMathIn(root) {
        if (!root || typeof katex === 'undefined') return;
        const walk = (node) => {
            if (!node) return;
            if (node.nodeType === Node.TEXT_NODE) {
                renderTextNode(node);
                return;
            }
            if (node.nodeType !== Node.ELEMENT_NODE) return;
            if (MATH_SKIP_TAGS.has(node.tagName)) return;
            // Snapshot children — we may mutate during iteration.
            const kids = Array.from(node.childNodes);
            for (const k of kids) walk(k);
        };

        const findFirstDelim = (text) => {
            let best = null;
            for (const d of MATH_DELIMS) {
                const i = text.indexOf(d.open);
                if (i === -1) continue;
                const j = text.indexOf(d.close, i + d.open.length);
                if (j === -1) continue;
                if (!best || i < best.start) best = { d, start: i, end: j };
            }
            return best;
        };

        const renderTextNode = (textNode) => {
            const parent = textNode.parentNode;
            if (!parent) return;
            const m = findFirstDelim(textNode.textContent);
            if (!m) return;

            const text = textNode.textContent;
            const before = text.slice(0, m.start);
            const tex = text.slice(m.start + m.d.open.length, m.end);
            const after = text.slice(m.end + m.d.close.length);

            const frag = document.createDocumentFragment();
            if (before) frag.appendChild(document.createTextNode(before));

            const span = document.createElement('span');
            try {
                // Not katex.render(): KaTeX disables it on pages without a
                // doctype (quirks mode) and the card would show raw TeX.
                // This is the same DOM build render() does, minus that check.
                span.appendChild(katex.__renderToDomTree(tex, {
                    displayMode: m.d.display,
                    throwOnError: false,
                    strict: 'ignore',
                }).toNode());
            } catch (e) {
                // Last-resort fallback: leave the raw TeX visible rather than
                // silently dropping it.
                span.textContent = m.d.open + tex + m.d.close;
            }
            frag.appendChild(span);

            let afterNode = null;
            if (after) {
                afterNode = document.createTextNode(after);
                frag.appendChild(afterNode);
            }

            parent.replaceChild(frag, textNode);
            // Continue scanning the tail for more delimiters.
            if (afterNode) renderTextNode(afterNode);
        };

        walk(root);
    }

    let katexLoading = null;
    function loadKatex() {
        if (typeof katex !== 'undefined') return Promise.resolve(true);
        if (!katexLoading) {
            katexLoading = chrome.runtime.sendMessage({ type: 'LOAD_KATEX' })
                .then(r => !!r?.ok && typeof katex !== 'undefined')
                .catch(() => false)
                .finally(() => { katexLoading = null; });
        }
        return katexLoading;
    }
    function hasMath(el) {
        const text = el?.textContent || '';
        return MATH_DELIMS.some(d => text.includes(d.open));
    }

    function renderMathInCard() {
        if (!shadowRoot) return;
        const qEl = shadowRoot.getElementById('anki-question');
        const aEl = shadowRoot.getElementById('anki-answer');
        if (!hasMath(qEl) && !hasMath(aEl)) return;
        if (typeof katex === 'undefined') {
            // Render whatever card is on screen once it has loaded (it may be
            // a different card by then; this re-reads the DOM). A failed load
            // leaves the TeX source visible, as a missing KaTeX always did.
            loadKatex().then(ok => { if (ok) renderMathInCard(); });
            return;
        }
        // Async CSS inject is safe to fire-and-forget; math rendering doesn't
        // depend on the stylesheet being present, it just looks plain until
        // it lands.
        injectKatexCSSIntoShadow();
        const q = shadowRoot.getElementById('anki-question');
        const a = shadowRoot.getElementById('anki-answer');
        if (q) renderMathIn(q);
        if (a) renderMathIn(a);
    }

    // The pause button lives in the lockdown header. It hides the card
    // overlay for 15 seconds so the user can do one quick thing (close a tab,
    // grab water, etc.), then forces the lockdown back. Storage flag
    // `lockdownPauseUsed` enforces one-shot-per-session — background resets it
    // when a fresh lockdown session begins.
    const LOCKDOWN_PAUSE_SECONDS = 15;

    // The pause deadline lives in storage (`lockdownPauseUntil`), NOT in a
    // local timer alone: tab switches re-render the overlay (ENABLE_LOCKDOWN,
    // card-follows-you) and used to resurrect it mid-break. Every render path
    // calls this to re-hide until the stored deadline passes — so the break
    // survives switching tabs and even applies on the tab you switch to.
    let pauseResumeTimer = null;
    let pausePill = null, pausePillTick = null;

    // During the break the page is fully usable: scrolling and media work,
    // card keys are ignored, and a small pill counts down to the resume.
    function beginPause(until) {
        pauseActive = true;
        unlockPageScroll();
        releaseBackgroundMedia();
        if (!pausePill) {
            pausePill = document.createElement('div');
            pausePill.style.cssText = 'all:initial;position:fixed;right:16px;bottom:16px;z-index:2147483647;'
                + 'padding:6px 12px;border-radius:999px;background:#1f1f1f;color:#fff;'
                + 'font:500 12px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;'
                + 'box-shadow:0 2px 8px rgba(0,0,0,.25);pointer-events:none;';
            document.documentElement.appendChild(pausePill);
        }
        const paint = () => {
            const left = Math.max(0, Math.ceil((until - Date.now()) / 1000));
            if (pausePill) pausePill.textContent = `Focus resumes in ${left}s`;
        };
        paint();
        clearInterval(pausePillTick);
        pausePillTick = setInterval(paint, 500);
    }
    function endPause() {
        pauseActive = false;
        clearInterval(pausePillTick); pausePillTick = null;
        if (pausePill) { pausePill.remove(); pausePill = null; }
    }

    function applyPauseIfActive() {
        if (!shadowHost || !isLockdownActive) return;
        chrome.storage.local.get('lockdownPauseUntil').then(({ lockdownPauseUntil }) => {
            const ms = (lockdownPauseUntil || 0) - Date.now();
            if (ms <= 0) return;
            shadowHost.style.setProperty('display', 'none', 'important');
            beginPause(lockdownPauseUntil);
            clearTimeout(pauseResumeTimer);
            pauseResumeTimer = setTimeout(() => {
                endPause();
                if (shadowHost && isLockdownActive) {
                    shadowHost.style.setProperty('display', 'flex', 'important');
                    lockPageScroll();
                    pauseBackgroundMedia();
                }
            }, ms);
        }).catch(() => {});
    }

    // Emergency Unlock, mirroring the v2 shell: hidden while skip-debt is
    // outstanding (you can't skip twice in a row), confirms before firing, and
    // the background owns what "unlock" actually does.
    function wireLockdownUnlockButton() {
        if (!shadowRoot || !isLockdownActive) return;
        const btn = shadowRoot.getElementById('anki-lockdown-unlock-btn');
        if (!btn) return;

        chrome.storage.local.get(['lockdownDebt']).then(({ lockdownDebt }) => {
            btn.hidden = !!lockdownDebt;
        }).catch(() => {});

        btn.onclick = (e) => {
            e.preventDefault();
            e.stopPropagation();
            const ok = confirm(
                "Skip this session?\n\nThe next one is 2× the cards, "
                + "and you can't skip again until it's done.");
            if (!ok) return;
            btn.disabled = true;
            chrome.runtime.sendMessage({ type: 'EMERGENCY_UNLOCK' }).catch(() => {});
        };
    }

    function wireLockdownPauseButton() {
        if (!shadowRoot || !isLockdownActive) return;
        wireLockdownUnlockButton();
        const btn = shadowRoot.getElementById('anki-lockdown-pause-btn');
        if (!btn) return;

        const usedLabel = `${LOCKDOWN_PAUSE_SECONDS}s used`;

        chrome.storage.local.get(['lockdownPauseUsed']).then(({ lockdownPauseUsed }) => {
            if (lockdownPauseUsed) {
                btn.disabled = true;
                btn.textContent = usedLabel;
                btn.title = 'You\'ve already used this break this session.';
            }
        }).catch(() => {});

        btn.onclick = async (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (btn.disabled) return;
            // Session state is background-owned: request the pause and let the
            // background arbitrate (it enforces one-shot-per-session, so two
            // tabs racing for the break resolve there).
            let resp = null;
            try {
                resp = await chrome.runtime.sendMessage({ type: 'REQUEST_LOCKDOWN_PAUSE' });
            } catch (_) {}
            if (!resp?.granted) {
                btn.disabled = true;
                btn.textContent = usedLabel;
                return;
            }
            btn.disabled = true;
            btn.textContent = usedLabel;

            // Hide until the stored deadline (survives re-renders/tab switches;
            // lockdown's cssText sets `display:flex !important`, so the hide
            // must also go through setProperty with the !important flag).
            applyPauseIfActive();
        };
    }

    // In-session field editor: a panel over the card (inside the same shadow
    // root, so it works during lockdown) listing every note field as a raw
    // textarea. Save writes through the background via updateNoteFields, which
    // then re-fetches the card — the fresh SHOW_CARD replaces this overlay.
    function openFieldEditor(card) {
        if (!shadowRoot) return;
        if (shadowRoot.getElementById('anki-field-editor')) return;
        const container = shadowRoot.getElementById('anki-review-container');
        if (!container) return;

        const names = Object.keys(card.fields || {}).sort(
            (a, b) => (card.fields[a]?.order || 0) - (card.fields[b]?.order || 0));
        if (!names.length) return;

        const panel = document.createElement('div');
        panel.id = 'anki-field-editor';
        panel.innerHTML = `
            <div class="afe-inner">
                <div class="afe-title">Edit note fields
                    <span class="afe-hint">(raw field content, saved straight into Anki)</span>
                </div>
                ${names.map(n => `
                    <label class="afe-label">${escapeHTML(n)}</label>
                    <textarea class="afe-field" data-field="${escapeHTML(n)}" rows="3"></textarea>
                `).join('')}
                <div class="afe-actions">
                    <button id="afe-cancel">Cancel</button>
                    <button id="afe-save">Save to Anki</button>
                </div>
                <div id="afe-status"></div>
            </div>`;
        container.appendChild(panel);

        // Fill via .value so field HTML can't escape the textarea.
        const areas = panel.querySelectorAll('.afe-field');
        areas.forEach(a => { a.value = card.fields[a.dataset.field]?.value ?? ''; });

        panel.querySelector('#afe-cancel').addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            panel.remove();
        });

        panel.querySelector('#afe-save').addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const fields = {};
            areas.forEach(a => { fields[a.dataset.field] = a.value; });
            const status = panel.querySelector('#afe-status');
            status.textContent = 'Saving…';
            try {
                chrome.runtime.sendMessage(
                    { type: 'UPDATE_NOTE_FIELDS', noteId: card.noteId, fields },
                    (resp) => {
                        if (chrome.runtime.lastError || !resp?.ok) {
                            status.textContent = 'Save failed, is Anki open?';
                            return;
                        }
                        // Saved. The background re-fetches the card and its
                        // SHOW_CARD re-render shows the new text.
                        panel.remove();
                    }
                );
            } catch (err) {
                status.textContent = 'Save failed, extension was reloaded.';
            }
        });

        const first = panel.querySelector('.afe-field');
        if (first) setTimeout(() => { try { first.focus(); } catch (_) {} }, 50);
    }

    // Climb from `el` to the shadow-root boundary looking for the first
    // painted (non-transparent) background-color, and report whether it's
    // light. With note-type `.card` styles now active, a template may paint
    // its own dark background — white text on it is intentional and must NOT
    // be "fixed".
    function effectiveBackgroundIsLight(el) {
        let node = el;
        while (node && node.nodeType === 1) {
            const bg = getComputedStyle(node).backgroundColor;
            const m = bg && bg.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\)/);
            if (m && (m[4] === undefined || parseFloat(m[4]) > 0.05)) {
                return ((+m[1]) + (+m[2]) + (+m[3])) / 3 >= 128;
            }
            node = node.parentElement;
        }
        return true; // nothing painted → our light theme card shows through
    }

    // Many Anki templates hard-code `color: white` (or a near-white value)
    // assuming the reviewer has a dark background. Our light theme uses a
    // near-white card background, so those rules render invisible text. Walk
    // the question/answer subtrees and override near-white computed colors
    // to the theme's text color — but only where the effective background is
    // actually light. Light mode only.
    function fixWhiteOnWhiteText(themeText) {
        if (!shadowRoot) return;
        const containers = [
            shadowRoot.getElementById('anki-question'),
            shadowRoot.getElementById('anki-answer'),
        ].filter(Boolean);
        for (const root of containers) {
            const els = root.querySelectorAll('*');
            for (const el of els) {
                const c = getComputedStyle(el).color;
                const m = c.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
                if (!m) continue;
                const r = +m[1], g = +m[2], b = +m[3];
                // Threshold 235 catches pure white plus light grays like #eee.
                if (r >= 235 && g >= 235 && b >= 235 && effectiveBackgroundIsLight(el)) {
                    el.style.setProperty('color', themeText, 'important');
                }
            }
        }
    }

    // Single teardown for the per-card keyboard handlers (they're re-attached
    // by every showCard / Show-Answer). Was copy-pasted in six places.
    function removeCardKeyListeners() {
        document.removeEventListener('keydown', handleAnswerShortcuts, true);
        document.removeEventListener('keydown', handleSpacebarShortcut, true);
    }

    function hideCard() {
        if (oneByOneInstance) {
            oneByOneInstance.dispose();
            oneByOneInstance = null;
        }
        if (shadowHost) {
            shadowHost.style.display = 'none';
        }
        removeCardKeyListeners();
    }

    // "Card follows you" (Focus mode): when the card moves to whichever tab the
    // user just focused, the tab it leaves drops its card content but KEEPS the
    // blur overlay (which lives on shadowHost, not in shadowRoot) so the tab
    // stays blocked. It re-acquires the current card when refocused — see
    // claimCardIfFocused.
    function clearCardKeepOverlay() {
        if (oneByOneInstance) {
            oneByOneInstance.dispose();
            oneByOneInstance = null;
        }
        if (shadowRoot) shadowRoot.innerHTML = '';
        removeCardKeyListeners();
    }

    function updateQueueStatus(size) {
        if (!shadowRoot) return;
        const statusEl = shadowRoot.getElementById('anki-queue-status');
        if (!statusEl) return;

        // Don't show queue status during lockdown mode
        if (isLockdownActive) {
            statusEl.style.display = 'none';
            return;
        }

        if (size > 1) {
            statusEl.textContent = `1 / ${size}`;
            statusEl.style.display = 'block';
        } else {
            statusEl.style.display = 'none';
        }
    }

    // Focus is active but Anki stopped answering. The page stays covered and
    // this asks for the card again every few seconds until Anki is back (the
    // SHOW_CARD re-render replaces this panel) or the session ends.
    // The rating shows as taken the instant it is pressed; Anki's round trip
    // can take a second or more, and an unchanged card reads as a missed key.
    // Re-enabled after a while in case the answer never lands.
    function markAnswered(ease) {
        if (!shadowRoot) return;
        const buttons = [...shadowRoot.querySelectorAll('#anki-answer-buttons button')];
        if (!buttons.length) return;
        for (const b of buttons) {
            b.disabled = true;
            b.classList.toggle('is-chosen', parseInt(b.dataset.ease, 10) === ease);
        }
        setTimeout(() => {
            for (const b of buttons) {
                if (!b.isConnected) return;
                b.disabled = false;
                b.classList.remove('is-chosen');
            }
        }, 8000);
    }

    let ankiWaitTimer = null;
    let lockdownAfterText = ''; // "then a 5 min break", from the background
    function showAnkiWaiting() {
        if (!isLockdownActive) return;
        if (oneByOneInstance) { oneByOneInstance.dispose(); oneByOneInstance = null; }
        if (!shadowHost) createShadowDOM();
        removeCardKeyListeners();
        shadowRoot.innerHTML = `
            <style>
                .wait { font: 15px/1.5 -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
                        color: #fff; text-align: center; max-width: 320px; }
                .wait h2 { margin: 0 0 6px; font-size: 18px; font-weight: 600; }
                .wait p { margin: 0; color: rgba(255,255,255,.7); }
            </style>
            <div class="wait" id="anki-waiting" role="status">
                <h2>Open Anki to continue</h2>
                <p>Focus is still on. Your cards come back when Anki does.</p>
                <p style="margin-top:10px; font-size:13px;">Emergency Unlock is in the TabDeck popup.</p>
            </div>`;
        clearInterval(ankiWaitTimer);
        ankiWaitTimer = setInterval(() => {
            const waiting = isLockdownActive && shadowRoot && shadowRoot.getElementById('anki-waiting');
            if (!waiting) { clearInterval(ankiWaitTimer); return; }
            try { chrome.runtime.sendMessage({ type: 'RETRY_CARD' }).catch(() => {}); } catch (_) {}
        }, 5000);
    }

    function showNoCardsMessage(deck, disconnected = false, unsaved = false) {
        dlog(`CONTENT: showNoCardsMessage called for deck: ${deck}.`);
        if (oneByOneInstance) {
            oneByOneInstance.dispose();
            oneByOneInstance = null;
        }
        if (!shadowHost) createShadowDOM();

        // If we were inside a lockdown/focus overlay, drop the fullscreen
        // frosted styling and flag so the "finished" toast renders as a normal
        // bottom-right toast instead of flashing behind the dark overlay.
        isLockdownActive = false;
        shadowHost.style.cssText = '';

        // --- OBSIDIAN / NOTION MINIMALIST "DONE" CSS ---
        const doneCSS = `
            :host { all: initial; }
            #anki-review-container {
                position: fixed;
                bottom: 20px;
                right: 20px;
                width: 300px;
                background-color: #ffffff;
                color: #37352f;
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
                border: 1px solid #e0e0e0;
                border-radius: 8px;
                box-shadow: 0 8px 30px rgba(0,0,0,0.12);
                overflow: hidden;
                z-index: 2147483647;
                animation: slideIn 0.3s ease-out;
            }

            @keyframes slideIn {
                from { opacity: 0; transform: translateY(20px); }
                to { opacity: 1; transform: translateY(0); }
            }

            .done-content {
                padding: 24px;
                text-align: center;
            }

            h2 {
                margin: 0 0 8px 0;
                font-size: 18px;
                font-weight: 600;
                color: #37352f;
            }

            p {
                margin: 0 0 16px 0;
                font-size: 14px;
                color: #9b9a97;
                line-height: 1.5;
            }

            .icon {
                font-size: 32px;
                margin-bottom: 12px;
                display: block;
            }

            button {
                background: #37352f; /* Notion Black */
                color: white;
                border: none;
                border-radius: 4px;
                padding: 6px 12px;
                font-size: 13px;
                cursor: pointer;
                transition: background 0.1s;
            }
            button:hover { background: #555; }
        `;

        shadowRoot.innerHTML = `
            <style>${doneCSS}</style>
            <div id="anki-review-container">
                <div class="done-content">
                    ${disconnected
                        ? `<h2>Can't reach Anki</h2>
                    <p>${unsaved
                        ? "Your last rating wasn't saved. Open Anki and the card will come back."
                        : "The session stopped because Anki isn't responding. Open Anki, then start again."}</p>`
                        : `<h2>Deck finished</h2>
                    <p>No more cards are due in <b>${escapeHTML(deck)}</b> for now.</p>`}
                    <button id="close-msg-btn">Close</button>
                </div>
            </div>
        `;

        shadowHost.style.display = 'block';

        // Add close listener
        const btn = shadowRoot.getElementById('close-msg-btn');
        if (btn) btn.addEventListener('click', hideCard);

        // Auto-hide after 6 seconds (optional, but nice)
        setTimeout(hideCard, 6000);
        
        dlog(`CONTENT: Displayed 'No due cards...' message.`);
    }

    // While a session (focus or blacklist) is up, pause any media playing on
    // the page behind the overlay and keep it paused — otherwise the spacebar
    // used to answer cards leaks through and toggles the video. We don't
    // auto-resume on exit; the user can press play again themselves.
    function pauseBackgroundMedia() {
        try {
            document.querySelectorAll('video, audio').forEach(m => {
                try { m.pause(); } catch (_) {}
            });
        } catch (_) {}
        document.addEventListener('play', enforceMediaPause, true);
    }
    function enforceMediaPause(e) {
        if (pauseActive) return;
        if (!isLockdownActive && v2Mode !== 'lockdown') return;
        const el = e.target;
        if (!el || (el.tagName !== 'VIDEO' && el.tagName !== 'AUDIO')) return;
        // Leave our own overlay's (shadow-DOM) media alone.
        if (el.getRootNode && el.getRootNode() !== document) return;
        try { el.pause(); } catch (_) {}
    }
    function releaseBackgroundMedia() {
        document.removeEventListener('play', enforceMediaPause, true);
    }

    /**
     * Enters lockdown mode - creates fullscreen blocking overlay with "Focus Mode" aesthetics
     */
    // ---- Host page scroll lock (Focus only) -----------------------------
    // The overlay is a fixed blocking layer, but the page underneath still
    // scrolls: any wheel that isn't over one of our scroll containers (or that
    // is over one already at its end) moves the blurred page behind us. That's
    // both a Focus-integrity leak and why the More menu "scrolled the page".
    // overscroll-behavior can't cover this — it only applies to elements that
    // are themselves scrollable.
    //
    // This writes to the HOST page, so every exit path must put it back —
    // including orphanTeardown(), or an extension reload during Focus would
    // leave the page permanently unscrollable (the exact zombie state the
    // fail-open watchdog exists to prevent).
    let savedRootOverflow = null;

    function lockPageScroll() {
        if (savedRootOverflow !== null) return; // already locked
        try {
            savedRootOverflow = document.documentElement.style.overflow || '';
            document.documentElement.style.setProperty('overflow', 'hidden', 'important');
        } catch (_) { savedRootOverflow = null; }
    }

    function unlockPageScroll() {
        if (savedRootOverflow === null) return;
        try {
            document.documentElement.style.removeProperty('overflow');
            if (savedRootOverflow) document.documentElement.style.overflow = savedRootOverflow;
        } catch (_) {}
        savedRootOverflow = null;
    }

    function enterLockdownMode() {
        dlog("CONTENT: Entering LOCKDOWN mode");
        isLockdownActive = true;
        lockPageScroll();

        if (!shadowHost) createShadowDOM();
        
        // Make shadow host fullscreen and blocking with BLUR
        shadowHost.style.cssText = `
            position: fixed !important;
            top: 0 !important;
            left: 0 !important;
            width: 100vw !important;
            height: 100vh !important;
            z-index: 2147483647 !important;
            display: flex !important;
            align-items: center !important;
            justify-content: center !important;
            background: rgba(0, 0, 0, 0.85) !important; /* 85% opacity black */
            backdrop-filter: blur(10px) !important;      /* The "Frosted Glass" blur effect */
            transition: opacity 0.3s ease-in-out;
        `;
        // Block escape key and page refresh
        document.addEventListener('keydown', blockEscapeKeys, true);

        // Pause (and pin) any background video/audio so it can't play behind
        // the overlay or get toggled by the spacebar while answering.
        pauseBackgroundMedia();

        // Respect an in-flight 15s pause — entering lockdown on this tab
        // (e.g. after a tab switch) must not cut the break short.
        applyPauseIfActive();
        
        // DON'T create any content here - let showCard handle it
        // The fullscreen overlay is ready for the card to appear

        // If the user is looking at THIS tab right now, the background's initial
        // dispatch may have sent the card to a different tab/window — which would
        // leave this tab a blank blur. Give the normal SHOW_CARD a moment to
        // land; if it never does, claim the card for this (focused) tab.
        if (document.visibilityState === 'visible') {
            const claimIfEmpty = () => {
                if (!isLockdownActive) return;
                if (document.visibilityState !== 'visible') return;
                const hasCard = shadowRoot && shadowRoot.getElementById('anki-review-container');
                if (!hasCard) {
                    try { chrome.runtime.sendMessage({ type: 'REQUEST_CARD_HERE' }); } catch (_) {}
                }
            };
            // Two passes: the first covers a quick mismatch, the second a slow
            // AnkiConnect fetch that hasn't produced a card yet.
            setTimeout(claimIfEmpty, 900);
            setTimeout(claimIfEmpty, 2200);
        }

        dlog("CONTENT: Lockdown overlay activated - waiting for card");
    }
    /**
     * Exits lockdown mode - removes blocking overlay
     */
    function exitLockdownMode() {
        dlog("CONTENT: Exiting LOCKDOWN mode");
        isLockdownActive = false;
        clearTimeout(pauseResumeTimer);
        endPause();
        unlockPageScroll();

        if (shadowHost) {
            shadowHost.style.cssText = '';
            shadowHost.style.display = 'none';
        }
        
        // Remove event listeners and stop pinning background media.
        document.removeEventListener('keydown', blockEscapeKeys, true);
        removeCardKeyListeners();
        releaseBackgroundMedia();
        
        dlog("CONTENT: Lockdown overlay removed");
    }

    /**
     * Blocks escape keys during lockdown
     */
    function blockEscapeKeys(e) {
        if (!ensureAlive()) return; // orphaned: stop blocking F5 — let them out
        if (isLockdownActive) {
            // Block Escape, F5, Ctrl+R, Ctrl+W
            if (e.key === 'Escape' || 
                e.key === 'F5' || 
                ((e.ctrlKey || e.metaKey) && (e.key === 'r' || e.key === 'w'))) {
                e.preventDefault();
                e.stopPropagation();
                dlog("CONTENT: Blocked escape attempt during lockdown");
            }
        }
    }

    /**
     * Handles keyboard shortcuts for answering cards (1-4 keys)
     */
    function handleAnswerShortcuts(e) {
        if (ignoreKey(e)) return;
        if (!ensureAlive()) return;
        if (!shadowRoot) return;
        if (isEditableTarget(eventTarget(e)) || isFieldEditorOpen()) return;
        if (!cardHasAttention()) return;

        // Only work if answer buttons are visible
        const answerButtons = shadowRoot.getElementById('anki-answer-buttons');
        if (!answerButtons || answerButtons.style.display === 'none') {
            // If answer buttons aren't visible, ignore the shortcut
            return;
        }

        // Map keys 1-4 to ease values
        const keyToEase = {
            '1': 1, // Again
            '2': 2, // Hard
            '3': 3, // Good
            '4': 4  // Easy
        };

        if (keyToEase[e.key]) {
            e.preventDefault();
            e.stopPropagation();
            const ease = keyToEase[e.key];
            dlog(`CONTENT: Keyboard shortcut ${e.key} pressed, answering with ease: ${ease}`);
            
            // Clean up listeners before answering
            removeCardKeyListeners();

            markAnswered(ease);
            chrome.runtime.sendMessage({ type: 'ANSWER_CARD', ease: ease, cardId: currentCard?.cardId });
        }
    }

/**
 * Spacebar: before Show Answer → reveal the answer (like Anki).
 *           after Show Answer  → rate as Good (ease=3), so the user can
 *           keep their hand on space and rip through reviews without
 *           reaching for the number keys.
 */
function handleSpacebarShortcut(e) {
    if (ignoreKey(e)) return;
    if (!ensureAlive()) return;
    if (!shadowRoot) return;
    if (isEditableTarget(eventTarget(e)) || isFieldEditorOpen()) return;
    if (!cardHasAttention()) return;
    // Enter is an alias for Space (matters for type-in cards, where the flow
    // is: type → Enter reveals → Enter/Space rates Good).
    const isSpace = e.key === ' ' || e.code === 'Space';
    if (!isSpace && e.key !== 'Enter') return;

    const showAnswerBtn = shadowRoot.getElementById('anki-show-answer-btn');
    const answerButtons = shadowRoot.getElementById('anki-answer-buttons');

    // Phase 1: question is still showing → reveal answer.
    if (showAnswerBtn && showAnswerBtn.style.display !== 'none') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        dlog('CONTENT: Spacebar pressed, showing answer');
        showAnswerBtn.click();
        return;
    }

    // Phase 2: answer buttons are up → rate Good (ease 3).
    if (answerButtons && answerButtons.style.display !== 'none') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        dlog('CONTENT: Space/Enter pressed on answer side, rating Good (3)');
        removeCardKeyListeners();
        markAnswered(3);
        chrome.runtime.sendMessage({ type: 'ANSWER_CARD', ease: 3, cardId: currentCard?.cardId });
    }
}

    // ---- "More" menu (legacy renderer) ----------------------------------
    // Model lives in shared/card-menu.js (loaded as a content script before
    // this file); every action is performed by the worker over CARD_ACTION.
    let moreToastTimer = null;

    function moreToast(text, ok = true) {
        if (!shadowRoot || !text) return;
        const container = shadowRoot.getElementById('anki-review-container');
        if (!container) return;
        shadowRoot.getElementById('anki-toast')?.remove();
        const el = document.createElement('div');
        el.id = 'anki-toast';
        el.className = 'anki-toast' + (ok ? '' : ' bad');
        el.textContent = text;
        container.appendChild(el);
        clearTimeout(moreToastTimer);
        moreToastTimer = setTimeout(() => el.remove(), 2600);
    }

    function closeMoreMenu() {
        const m = shadowRoot?.getElementById('anki-more-menu');
        if (m) m.style.display = 'none';
    }

    function closeCardInfoPanel() {
        shadowRoot?.getElementById('anki-card-info')?.remove();
    }

    function showCardInfoPanel(info) {
        if (!shadowRoot) return;
        closeCardInfoPanel();
        const container = shadowRoot.getElementById('anki-review-container');
        if (!container) return;
        const rows = globalThis.CardMenu.cardInfoRows(info);
        const panel = document.createElement('div');
        panel.id = 'anki-card-info';
        const h = document.createElement('h3');
        h.textContent = 'Card Info';
        const table = document.createElement('table');
        rows.forEach(([k, v]) => {
            const tr = document.createElement('tr');
            const td1 = document.createElement('td');
            const td2 = document.createElement('td');
            // textContent: nothing from the collection is parsed as HTML.
            td1.textContent = k;
            td2.textContent = v;
            tr.append(td1, td2);
            table.appendChild(tr);
        });
        const close = document.createElement('button');
        close.textContent = 'Close';
        close.addEventListener('click', closeCardInfoPanel);
        panel.append(h, table, close);
        container.appendChild(panel);
    }

    async function runCardAction(id, card, value) {
        closeMoreMenu();
        const CM = globalThis.CardMenu;
        const target = card || currentCard;
        if (!CM || !target) return;
        if (CM.CONFIRM[id] && !confirm(CM.CONFIRM[id])) return;
        let v = value;
        if (CM.PROMPT[id]) {
            v = prompt(CM.PROMPT[id].text, CM.PROMPT[id].def);
            if (v === null) return;
        }
        if (!ensureAlive()) return;
        let resp = null;
        try {
            resp = await chrome.runtime.sendMessage({
                type: 'CARD_ACTION',
                action: id,
                cardId: target.cardId,
                noteId: target.noteId,
                value: v,
                filenames: currentSideAudioFiles(),
            });
        } catch (_) {
            moreToast('Extension is reloading, try again.', false);
            return;
        }
        if (!resp) return;
        if (id === 'cardInfo' && resp.ok) showCardInfoPanel(resp.data);
        else if (resp.message) moreToast(resp.message, resp.ok);
    }

    // Files for the side currently visible (mirrors replayCardAudio).
    function currentSideAudioFiles() {
        if (!shadowRoot) return [];
        const answerEl = shadowRoot.getElementById('anki-answer');
        const onAnswer = answerEl && answerEl.style.display !== 'none';
        return audioFilenamesIn(onAnswer ? answerEl : shadowRoot.getElementById('anki-question'));
    }

    function buildMoreMenu(card) {
        if (!shadowRoot) return;
        const CM = globalThis.CardMenu;
        const menu = shadowRoot.getElementById('anki-more-menu');
        const btn = shadowRoot.getElementById('anki-more-btn');
        if (!CM || !menu || !btn) return;
        menu.innerHTML = '';

        const addHead = (text) => {
            const d = document.createElement('div');
            d.className = 'anki-menu-head';
            d.textContent = text;
            menu.appendChild(d);
        };
        [['card', 'Card'], ['note', 'Note'], ['audio', 'Audio']].forEach(([section, title], i) => {
            if (i > 0) {
                const sep = document.createElement('div');
                sep.className = 'anki-menu-sep';
                menu.appendChild(sep);
            }
            addHead(title);
            CM.ITEMS.filter(it => it.section === section).forEach(item => {
                if (item.kind === 'flags') {
                    addHead(item.label);
                    const row = document.createElement('div');
                    row.className = 'anki-flag-row';
                    CM.FLAGS.forEach(f => {
                        const dot = document.createElement('button');
                        dot.className = 'anki-flag-dot';
                        dot.style.background = f.color;
                        dot.title = f.n === 0 ? 'Clear flag' : `Flag: ${f.name}`;
                        if (f.n === 0) dot.textContent = '✕';
                        dot.addEventListener('click', (e) => {
                            e.stopPropagation();
                            runCardAction('flag', card, f.n);
                        });
                        row.appendChild(dot);
                    });
                    menu.appendChild(row);
                    return;
                }
                const b = document.createElement('button');
                b.className = 'anki-menu-item' + (item.danger ? ' anki-menu-danger' : '');
                if (item.audio) b.dataset.audio = '1';
                b.appendChild(document.createTextNode(item.label));
                if (item.kbd) {
                    const k = document.createElement('span');
                    k.className = 'anki-menu-kbd';
                    k.textContent = item.kbd;
                    b.appendChild(k);
                }
                b.addEventListener('click', (e) => {
                    e.stopPropagation();
                    runCardAction(item.id, card);
                });
                menu.appendChild(b);
            });
        });

        // Bound the menu to the space actually above the More button inside
        // the card. The card is resizable and drag-positioned, and Focus mode
        // (90vh) is far taller than a passive card (300px default), so this is
        // measured per open rather than baked into the stylesheet.
        const sizeMenuToCard = () => {
            const container = shadowRoot?.getElementById('anki-review-container');
            if (!container) return;
            const room = btn.getBoundingClientRect().top
                - container.getBoundingClientRect().top - 16;
            menu.style.maxHeight = `${Math.max(120, Math.round(room))}px`;
        };

        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const open = menu.style.display !== 'none';
            // Audio rows only matter when this side actually has audio.
            const hasAudio = currentSideAudioFiles().length > 0;
            menu.querySelectorAll('[data-audio="1"]').forEach(el => {
                el.style.display = hasAudio ? '' : 'none';
            });
            if (!open) sizeMenuToCard();
            menu.style.display = open ? 'none' : 'block';
            if (!open) menu.scrollTop = 0;
        });
        menu.addEventListener('click', (e) => e.stopPropagation());
        shadowRoot.addEventListener('click', closeMoreMenu);
    }

    // Corner buttons (↺ Hide All, IO reveals) float above the
    // controls bar, whose height changes (Show Answer vs the four ease
    // buttons, plus the optional tag strip). The old fixed 78px offset
    // overlapped one or the other — measure the real clearance instead and
    // keep tracking it with a ResizeObserver.
    let cornerBtnObserver = null;
    function positionCornerButtons() {
        if (!shadowRoot) return;
        const controls = shadowRoot.querySelector('.anki-card-controls');
        if (!controls) return;
        const apply = () => {
            if (!shadowRoot) return;
            const tagStrip = shadowRoot.querySelector('.anki-tag-strip');
            const clearance = controls.offsetHeight + (tagStrip ? tagStrip.offsetHeight : 0) + 10;
            [['#anki-hide-all-btn', 0],
             ['#anki-io-reveal-all', 0], ['#anki-io-reveal-answer', 40]].forEach(([sel, extra]) => {
                const el = shadowRoot.querySelector(sel);
                if (el) el.style.bottom = `${clearance + extra}px`;
            });
        };
        apply();
        if (cornerBtnObserver) cornerBtnObserver.disconnect();
        cornerBtnObserver = new ResizeObserver(apply);
        cornerBtnObserver.observe(controls);
        const tagStrip = shadowRoot.querySelector('.anki-tag-strip');
        if (tagStrip) cornerBtnObserver.observe(tagStrip);
    }

    /**
     * Updates lockdown progress display (Bar + Text)
     */
    function updateLockdownProgress(completed, total) {
        if (!shadowRoot) return;

        // Update Bar
        const percentage = total > 0 ? (completed / total) * 100 : 0;
        const fill = shadowRoot.getElementById('lockdown-progress-fill');
        if (fill) {
            fill.style.width = `${percentage}%`;
        }

        // Update Text (Minimalist style)
        const text = shadowRoot.getElementById('lockdown-status-text');
        if (text) {
            const next = `${completed} / ${total}`;
            if (text.textContent !== next && text.textContent !== '-- / --') {
                text.classList.remove('is-bumped');
                void text.offsetWidth; // restart the animation
                text.classList.add('is-bumped');
            }
            text.textContent = next;
        }
    }
    // ===================== RENDERER V2 (user setting) =====================
    // The two-frame architecture from docs/ARCHITECTURE.md: this script only
    // MOUNTS the privileged overlay iframe and forwards data-free pokes; the
    // overlay pulls card data itself over chrome.runtime.
    //
    // Which renderer runs is a USER SETTING (popup → Settings → Card display),
    // stored as `rendererV2`. Default is the classic path below — the user
    // prefers its look, and it is the one with real mileage on it.
    //
    // ABSENT MEANS CLASSIC — every reader of this flag tests `=== true`. The
    // other two live in popup.js (Settings control + About line) and
    // shared/diagnostics.js (bug reports must name the renderer that ran).
    //
    // The tradeoff the setting exposes: classic renders card HTML with
    // innerHTML, which cannot execute deck template <script>s at all, so
    // JS-driven shared decks (AnKing one-by-one, Persistence, pixorize)
    // silently half-render. v2 runs them in a sandboxed frame. Neither is
    // strictly better yet, which is exactly why it is a setting.
    let useV2 = false;
    let v2Frame = null, v2Backdrop = null, v2Mode = null, v2PauseTimer = null, v2DoneTimer = null;
    let v2FrameLoaded = false, v2PendingPokes = [];
    const V2_ORIGIN = new URL(chrome.runtime.getURL('')).origin;

    chrome.storage.local.get('rendererV2').then(({ rendererV2 }) => { useV2 = rendererV2 === true; }).catch(() => {});
    // Mid-SESSION renderer switches must hand the live session over, not just
    // flip a flag: the outgoing renderer's UI is torn down and the incoming
    // one re-requests the current card (SHOW_CARD carries the lockdown flag,
    // so the v2 shell mounts in the right mode). Without this, switching to
    // v2 mid-Focus left the classic overlay frozen on the old card and
    // mounted the next card as a PASSIVE corner card.
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !('rendererV2' in changes)) return;
        const next = changes.rendererV2.newValue === true;
        if (next === useV2) return;
        useV2 = next;
        // REQUEST_CARD_HERE re-pins a Focus session's card to this tab;
        // outside Focus it no-ops, so a visible passive card re-shows via
        // SHOW_CARD_NOW instead. Nothing visible → nothing to hand over.
        const rerequest = (wasLockdown) => {
            try {
                chrome.runtime.sendMessage({
                    type: wasLockdown ? 'REQUEST_CARD_HERE' : 'SHOW_CARD_NOW',
                });
            } catch (_) {}
        };
        if (useV2) {
            const wasLockdown = isLockdownActive;
            const hadSomething = wasLockdown ||
                (shadowHost && shadowHost.style.display !== 'none');
            if (wasLockdown) exitLockdownMode(); else hideCard();
            if (hadSomething) rerequest(wasLockdown);
        } else {
            const wasLockdown = v2Mode === 'lockdown';
            const hadSomething = v2Frame !== null;
            v2Unmount();
            if (wasLockdown) enterLockdownMode();
            if (hadSomething) rerequest(wasLockdown);
        }
    });

    function v2ApplyFrameStyles(mode) {
        const s = v2Frame.style;
        const set = (k, v) => s.setProperty(k, v, 'important');
        set('position', 'fixed'); set('z-index', '2147483647'); set('border', 'none');
        set('background', 'transparent'); set('color-scheme', 'normal');
        if (mode === 'lockdown') {
            set('inset', '0'); set('width', '100vw'); set('height', '100vh');
        } else {
            // Passive corner card. Deliberately landscape-ish and modest: this
            // floats over the page the user is actually reading, so it has to
            // stay out of the way. (It used to be 420x540 — a portrait slab
            // that ate most of a laptop screen.) Roughly matches the classic
            // renderer's 400x300 default, plus room for the bottom bar.
            set('inset', 'auto 18px 18px auto');
            set('width', 'min(400px, 92vw)'); set('height', 'min(400px, 62vh)');
        }
    }

    function v2Mount(mode) {
        if (v2Frame && v2Mode === mode) return;
        v2Unmount();
        v2Mode = mode;
        if (mode === 'lockdown') {
            v2Backdrop = document.createElement('div');
            const b = v2Backdrop.style;
            b.setProperty('position', 'fixed', 'important');
            b.setProperty('inset', '0', 'important');
            b.setProperty('z-index', '2147483646', 'important');
            // Same dimming as the classic lockdown backdrop
            // (applyShadowHostPosition) so the two renderers stage the
            // session identically.
            b.setProperty('background', 'rgba(0,0,0,0.85)', 'important');
            b.setProperty('backdrop-filter', 'blur(10px)', 'important');
            document.documentElement.appendChild(v2Backdrop);
        }
        // Same rule as the classic path: session media must not keep playing
        // (or get spacebar-toggled) behind a Focus overlay, however the
        // mount was reached (ENABLE_LOCKDOWN, SHOW_CARD, renderer switch).
        if (mode === 'lockdown') pauseBackgroundMedia();
        const frame = v2Frame = document.createElement('iframe');
        v2Frame.src = chrome.runtime.getURL('overlay/overlay.html') + '#' + mode;
        v2FrameLoaded = false;
        v2PendingPokes = [];
        v2ApplyFrameStyles(mode);
        // Per-mount key: registered with the background from here (a channel
        // the page can't use), then handed to the frame. The shell does
        // nothing until the background confirms the two match.
        const key = v2Key = Array.from(crypto.getRandomValues(new Uint8Array(16)),
            b => b.toString(16).padStart(2, '0')).join('');
        const registered = chrome.runtime.sendMessage({ type: 'V2_REGISTER', key }).catch(() => {});
        document.documentElement.appendChild(v2Frame);
        v2Frame.addEventListener('load', async () => {
            await registered;
            if (v2Frame !== frame || !frame.contentWindow) return;
            frame.contentWindow.postMessage({ __ankiV2: true, event: 'init', key }, V2_ORIGIN);
            // Pokes sent while the document was still loading would have gone
            // to the wrong origin and been DROPPED (observed as the permanent
            // "Fetching card…": the SHOW_CARD poke fired into a half-loaded
            // frame). They were buffered instead — flush them now.
            v2FrameLoaded = true;
            const q = v2PendingPokes;
            v2PendingPokes = [];
            q.forEach(v2Poke);
            // Land keyboard focus inside the shell so its shortcuts work.
            try { v2Frame.focus(); } catch (_) {}
        });
    }

    let v2Key = null;
    function v2Unmount() {
        clearTimeout(v2PauseTimer); clearTimeout(v2DoneTimer);
        endPause();
        if (v2Frame) { v2Frame.remove(); v2Frame = null; }
        if (v2Backdrop) { v2Backdrop.remove(); v2Backdrop = null; }
        v2Mode = null;
        v2FrameLoaded = false;
        v2PendingPokes = [];
    }

    function v2Poke(evt) {
        if (!v2Frame) return;
        if (!v2FrameLoaded) { v2PendingPokes.push(evt); return; }
        if (v2Frame.contentWindow) {
            v2Frame.contentWindow.postMessage({ __ankiV2: true, key: v2Key, ...evt }, V2_ORIGIN);
        }
    }

    // Overlay → content control channel (source-checked): the shell can't hide
    // its own iframe, so the 15s pause visibility lives here.
    window.addEventListener('message', (event) => {
        if (!v2Frame || event.source !== v2Frame.contentWindow) return;
        const msg = event.data;
        if (!msg || msg.__ankiOverlayCtl !== true) return;
        if (msg.action === 'pause' && typeof msg.until === 'number') {
            const ms = msg.until - Date.now();
            if (ms <= 0) return;
            v2Frame.style.setProperty('display', 'none', 'important');
            if (v2Backdrop) v2Backdrop.style.setProperty('display', 'none', 'important');
            beginPause(msg.until);
            clearTimeout(v2PauseTimer);
            v2PauseTimer = setTimeout(() => {
                endPause();
                if (!v2Frame) return;
                if (v2Mode === 'lockdown') pauseBackgroundMedia();
                v2Frame.style.setProperty('display', 'block', 'important');
                if (v2Backdrop) v2Backdrop.style.setProperty('display', 'block', 'important');
                v2Poke({ event: 'refresh' });
            }, ms);
        }
    });

    function v2HandleMessage(request) {
        switch (request.type) {
            case 'SHOW_CARD':
                // The background says whether this card belongs to a Focus
                // session — trust it. Guessing from v2Mode mounted PASSIVE
                // when v2 took over mid-Focus (renderer switch, late inject).
                v2Mount(request.lockdown === true ? 'lockdown'
                    : request.lockdown === false ? 'passive'
                    : (v2Mode || 'passive'));
                v2Poke({ event: 'refresh' });
                break;
            case 'HIDE_CARD':
                if (v2Mode === 'passive') v2Unmount();
                else v2Poke({ event: 'refresh' });
                break;
            case 'ENABLE_LOCKDOWN':
                v2Mount('lockdown');
                v2Poke({ event: 'refresh' });
                // Same rule as legacy: background media must not play (or be
                // spacebar-toggled) behind the session overlay.
                pauseBackgroundMedia();
                break;
            case 'DISABLE_LOCKDOWN':
                if (v2Mode === 'lockdown') {
                    v2Unmount();
                    releaseBackgroundMedia();
                }
                break;
            case 'ANKI_WAITING':
                if (v2Frame) v2Poke({ event: 'anki-waiting' });
                break;
            case 'NO_CARDS_FOUND':
                if (v2Frame) {
                    v2Poke({ event: 'no-cards', deck: request.deck, disconnected: request.disconnected === true, unsaved: request.unsaved === true });
                    if (v2Mode === 'passive') {
                        clearTimeout(v2DoneTimer);
                        v2DoneTimer = setTimeout(v2Unmount, 6000);
                    }
                }
                break;
            case 'UPDATE_LOCKDOWN_PROGRESS':
            case 'CLEAR_CARD':
                v2Poke({ event: 'refresh' });
                break;
        }
    }
    // Passive-mode keyboard: when the page (not our iframe) has focus, keys
    // never reach the overlay — forward the shortcut set as data-free pokes.
    // Capture phase for the same reason as the legacy undo listener: page
    // handlers (YouTube etc.) must not swallow the shortcut first. When focus
    // is INSIDE the overlay/sandbox, this listener never fires (separate
    // document), so there is no double-handling.
    document.addEventListener('keydown', (e) => {
        if (ignoreKey(e)) return;
        if (!useV2 || !v2Frame) return;
        if (!ensureAlive()) return;
        if (isEditableTarget(eventTarget(e))) return;
        const lower = (e.key || '').toLowerCase();
        const forward =
            ((e.ctrlKey || e.metaKey) && lower === 'z' && !e.shiftKey && !e.altKey) ||
            (!e.ctrlKey && !e.metaKey && !e.altKey &&
                (e.key === ' ' || e.key === 'Enter' || ['1', '2', '3', '4'].includes(e.key) ||
                 ['r', 'e', 'n', 'i'].includes(lower) || e.key === ',' ||
                 !!globalThis.CardMenu?.actionForKey(e)));
        if (!forward) return;
        // Ctrl/Cmd+Z stays page-wide (a deliberate chord); plain keys need
        // the card's attention outside Focus.
        if (!(e.ctrlKey || e.metaKey) && !cardHasAttention()) return;
        e.preventDefault();
        e.stopPropagation();
        v2Poke({
            event: 'key',
            key: e.key,
            ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey, altKey: e.altKey,
        });
    }, true);
    // =================== end RENDERER V2 block ===================

    // Initial log to confirm content script injection
    dlog("CONTENT: Anki Reviewer content script loaded and listening for messages.");

    chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
        dlog(`CONTENT: Received message from background: '${request.type}'.`);

        if (useV2) {
            v2HandleMessage(request);
            return;
        }

        if (request.type === 'SHOW_CARD') {
            lockdownAfterText = typeof request.after === 'string' ? request.after : '';
            // Pass both card and queueSize
            showCard(request.card, request.queueSize);
        } else if (request.type === 'HIDE_CARD') {
            hideCard();
        } else if (request.type === 'UPDATE_QUEUE_DISPLAY') {
            updateQueueStatus(request.queueSize);
        } else if (request.type === 'NO_CARDS_FOUND') {
            showNoCardsMessage(request.deck, request.disconnected === true, request.unsaved === true);
        } else if (request.type === 'ANKI_WAITING') {
            showAnkiWaiting();
        } 
        // Lockdown handlers
        else if (request.type === 'ENABLE_LOCKDOWN') {
            enterLockdownMode();
        } else if (request.type === 'DISABLE_LOCKDOWN') {
            exitLockdownMode();
        } else if (request.type === 'UPDATE_LOCKDOWN_PROGRESS') {
            updateLockdownProgress(request.completed, request.total);
        } else if (request.type === 'CLEAR_CARD') {
            clearCardKeepOverlay();
        }
    });

    // ONE-BY-ONE CLOZE: handled per-card by setupAnkingOneByOne (see top of file).

    // --- UNDO LISTENER ---
    // Only fire when our card is on-screen AND focus isn't in an editable
    // (host page OR our own type-in/field-editor inputs, where Ctrl+Z must
    // stay native text-undo). Capture phase so page-level handlers (YouTube,
    // Docs, etc.) can't swallow the shortcut before we see it — that was why
    // undo "did nothing" on some sites during lockdown.
    document.addEventListener('keydown', (e) => {
        if (ignoreKey(e)) return;
        if (!((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z'))) return;
        if (e.shiftKey || e.altKey) return;
        if (isEditableTarget(eventTarget(e)) || isFieldEditorOpen()) return;
        if (!shadowHost || shadowHost.style.display === 'none') return;
        e.preventDefault();
        e.stopPropagation();
        dlog("CONTENT: Undo shortcut detected (Ctrl/Cmd+Z)");
        try {
            chrome.runtime.sendMessage({ type: 'UNDO_ANSWER' });
        } catch (_) {}
    }, true);

    // --- ANKI-PARITY SHORTCUTS ---
    // E = edit fields; the rest (@ ! * I R 5 6 7) come from the shared More
    // menu model, so the menu and the keyboard can never drift apart.
    document.addEventListener('keydown', (e) => {
        if (ignoreKey(e)) return;
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        if (isEditableTarget(eventTarget(e)) || isFieldEditorOpen()) return;
        if (!shadowHost || shadowHost.style.display === 'none' || !shadowRoot) return;
        if (!cardHasAttention()) return;
        if (!ensureAlive()) return;
        // Require a real card (the "finished" toast reuses the container id).
        if (!shadowRoot.getElementById('anki-question')) return;

        const lower = (e.key || '').toLowerCase();
        if (!e.shiftKey && lower === 'e') {
            e.preventDefault();
            e.stopPropagation();
            if (currentCard?.noteId) openFieldEditor(currentCard);
            return;
        }
        const action = globalThis.CardMenu?.actionForKey(e);
        if (!action) return;
        e.preventDefault();
        e.stopPropagation();
        runCardAction(action, currentCard);
    }, true);

    // "Card follows you" (Focus mode): whenever this tab becomes the one the
    // user is actually looking at, make sure the card is here.
    //  - If we already have the card, force the reveal. A tab that was in the
    //    background when showCard ran can strand the card at opacity:0 (throttled
    //    timers + no compositing) until something forces a repaint — this is the
    //    "card shows blank until I click a different page" bug.
    //  - If we only have the blur overlay, ask the background to move the current
    //    card to this tab.
    // Gated on visibilityState only (NOT hasFocus): a background alarm often
    // raises the overlay while page focus is elsewhere (omnibox/another app), and
    // requiring hasFocus there would leave the tab a permanent blank blur.
    function claimCardIfFocused() {
        if (useV2) {
            // v2: the overlay pulls its own state; we just re-pin the card to
            // this tab and nudge the shell to re-pull.
            if (v2Mode === 'lockdown' && document.visibilityState === 'visible') {
                try { chrome.runtime.sendMessage({ type: 'REQUEST_CARD_HERE' }); } catch (_) {}
                v2Poke({ event: 'refresh' });
            }
            return;
        }
        if (!isLockdownActive) return;
        if (document.visibilityState !== 'visible') return;
        const container = shadowRoot && shadowRoot.getElementById('anki-review-container');
        if (container) {
            container.classList.add('card-loaded');
            void container.offsetHeight; // force reflow so the opacity paints
        } else {
            chrome.runtime.sendMessage({ type: 'REQUEST_CARD_HERE' });
        }
    }
    // visibilitychange covers tab switches within a window; window 'focus'
    // covers switching between separate browser windows (no visibilitychange).
    document.addEventListener('visibilitychange', claimCardIfFocused);
    window.addEventListener('focus', claimCardIfFocused);
})();
