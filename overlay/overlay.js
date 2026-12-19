// overlay/overlay.js — the privileged shell.
//
// Data flow (see docs/ARCHITECTURE.md §1): this frame PULLS card + session
// state straight from the background (GET_CURRENT_CARD) over chrome.runtime —
// an authenticated channel the host page cannot forge. Pokes arriving from the
// content script via postMessage are treated as hints only ("something
// changed — re-pull"); card data never rides them and never exists in any
// page-context script.
//
// The sandboxed renderer iframe is recreated PER CARD SIDE (fresh document,
// matching Anki's per-side page lifecycle); cross-side template state lives in
// this frame's in-memory storage snapshot, hydrated into the sandbox's
// storage shim on each render.

(() => {
    'use strict';

    const mode = (location.hash || '').includes('lockdown') ? 'lockdown' : 'passive';

    // This page is web-accessible, so any site can iframe it. It stays inert
    // until the content script hands over a key the background confirms was
    // registered for this tab; every message to the background carries it.
    let shellKey = null;
    function bg(message, callback) {
        const payload = { ...message, shellKey };
        return callback
            ? chrome.runtime.sendMessage(payload, callback)
            : chrome.runtime.sendMessage(payload);
    }
    let helloInFlight = false;
    async function tryInit(key) {
        if (shellKey || helloInFlight || typeof key !== 'string') return;
        helloInFlight = true;
        let resp = null;
        try { resp = await chrome.runtime.sendMessage({ type: 'V2_HELLO', shellKey: key }); } catch (_) {}
        helloInFlight = false;
        if (!resp?.ok || shellKey) return;
        shellKey = key;
        connectShellPort();
        refresh();
    }
    // Keys template JavaScript may relay up from the sandbox: reveal, rate and
    // one-by-one stepping. Never the More-menu actions (suspend, delete…).
    const SANDBOX_RELAY_KEYS = new Set([' ', 'Enter', '1', '2', '3', '4', 'n', 'N', ',']);
    document.body.classList.add(mode);
    // Same theme source as the classic renderer: the extension's darkMode
    // setting, NOT prefers-color-scheme — switching Card display must never
    // flip the palette. Applied async; the shell starts light like classic.
    let dark = false;
    function applyDark(value) {
        const next = value === true;
        if (next === dark) return;
        dark = next;
        document.body.classList.toggle('dark', dark);
        // Re-render the current side so the sandbox picks up the night
        // classes (skipped mid-edit; the next card gets it instead).
        if (currentCard && !fieldEditorOpen()) renderSide(side);
    }
    chrome.storage.local.get('darkMode').then(({ darkMode }) => applyDark(darkMode)).catch(() => {});

    const $ = id => document.getElementById(id);
    const cardArea = $('card-area'), statusEl = $('status');
    const controls = $('controls'), showAnswerBtn = $('btn-show-answer'), easeRow = $('ease-row');
    const progressEl = $('progress'), progressText = $('progress-text');
    const pauseBtn = $('btn-pause'), unlockBtn = $('btn-unlock');
    const undoBtn = $('btn-undo');
    const editBtn = $('btn-edit'), moreBtn = $('btn-more'), moreMenu = $('more-menu');
    const moreItems = $('more-items'), toastEl = $('toast');
    const connBanner = $('conn-banner');
    const deckNameEl = $('deck-name'), tagStrip = $('tag-strip');
    const progressBar = $('progress-bar'), progressFill = $('progress-fill');

    // Settings → "Show tags under the card", shared with the classic renderer.
    let showTags = false;
    chrome.storage.local.get('showCardTags').then(({ showCardTags }) => {
        showTags = showCardTags === true;
        if (currentCard) renderTagStrip(currentCard.tags);
    }).catch(() => {});
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local') return;
        if (changes.showCardTags) {
            showTags = changes.showCardTags.newValue === true;
            renderTagStrip(currentCard?.tags);
        }
        if ('darkMode' in changes) applyDark(changes.darkMode.newValue);
    });

    let currentCard = null;
    let side = 'question';
    let awaitingNext = false;  // rated, waiting for the next card (old card stays up)
    let sandboxFrame = null;
    let sandboxNonce = null;
    let autoplayFiles = [];
    let replayFiles = [];
    let typedAnswer = '';          // {{type:...}} input, carried question → answer
    // Per-review-session template storage (cleared with this frame's lifetime).
    let storageSnapshot = { local: {}, session: {} };
    let refreshSeq = 0;

    function setStatus(text) {
        statusEl.textContent = text;
        statusEl.style.display = text ? 'flex' : 'none';
    }

    // Self-healing pull: a lost poke (frame still loading when it was sent,
    // worker asleep) must never strand the shell — ask again shortly.
    // Single-flight; cheap no-op when the answer hasn't changed.
    let retryTimer = null;
    function scheduleRetry(ms = 1200) {
        if (retryTimer) return;
        retryTimer = setTimeout(() => { retryTimer = null; refresh(); }, ms);
    }

    // ---- Sandbox lifecycle ----
    function destroySandbox() {
        if (sandboxFrame) { sandboxFrame.remove(); sandboxFrame = null; }
        sandboxNonce = null;
    }

    function mountSandbox(renderPayload) {
        destroySandbox();
        sandboxNonce = crypto.randomUUID();
        const frame = document.createElement('iframe');
        // Same flags as the manifest's sandbox CSP for card.html. That CSP
        // only covers card.html itself; the attribute stays with the frame, so
        // deck script that navigates the frame elsewhere is still sandboxed.
        frame.setAttribute('sandbox', 'allow-scripts allow-modals');
        frame.src = `../renderer/card.html#${sandboxNonce}`;
        // The frame loads once, for card.html. A second load means the card
        // sent it somewhere else (a <meta refresh>, or script setting
        // location): any web page would then sit inside this card, above the
        // rating buttons, looking like part of it. Close it instead. The
        // buttons stay, so the card can still be rated or suspended.
        let loads = 0;
        frame.addEventListener('load', () => {
            if (++loads < 2 || sandboxFrame !== frame) return;
            destroySandbox();
            setStatus('This card tried to open another page, so its content was closed.');
        });
        cardArea.appendChild(frame);
        sandboxFrame = frame;
        // The renderer signals 'ready'; we answer with the payload (see the
        // message handler below). Stash it on the element to avoid races.
        frame._payload = renderPayload;
    }

    window.addEventListener('message', (event) => {
        // Sandbox → shell: strict source check; the host page can obtain the
        // grandchild's window ref, but its messages arrive with ITS source.
        if (sandboxFrame && event.source === sandboxFrame.contentWindow) {
            const msg = event.data;
            if (!msg || msg.__ankiCard !== true || msg.nonce !== sandboxNonce) return;
            if (msg.t === 'ready') {
                event.source.postMessage(
                    { __ankiOverlay: true, nonce: sandboxNonce, t: 'render', payload: sandboxFrame._payload },
                    '*',
                );
            } else if (msg.t === 'rendered') {
                autoplayFiles = msg.autoplayFiles || [];
                replayFiles = msg.replayFiles || [];
                syncAudioItems();
                if (autoplayFiles.length && currentCard) {
                    bg({
                        type: 'AUTOPLAY_CARD_AUDIO',
                        cardId: currentCard.cardId,
                        side,
                        filenames: autoplayFiles,
                    });
                }
            } else if (msg.t === 'audio') {
                bg({ type: 'PLAY_AUDIO_IN_BACKGROUND', filename: msg.filename });
            } else if (msg.t === 'storage-sync') {
                storageSnapshot = msg.data || storageSnapshot;
            } else if (msg.t === 'type-input') {
                typedAnswer = String(msg.value ?? '');
            } else if (msg.t === 'type-enter') {
                showAnswer();
            } else if (msg.t === 'scroll') {
                if (side === 'question') questionScrollY = Number(msg.y) || 0;
            } else if (msg.t === 'bridge') {
                // The template's own buttons (see pycmd in renderer/card.js).
                if (msg.cmd === 'ans') showAnswer();
                else if (/^ease[1-4]$/.test(msg.cmd)) answer(parseInt(msg.cmd.slice(4), 10));
            } else if (msg.t === 'key') {
                if (SANDBOX_RELAY_KEYS.has(msg.key) && !msg.ctrlKey && !msg.metaKey) handleKey(msg);
            }
            return;
        }

        // Content script → shell pokes (page context — hints only, no data;
        // key pokes carry only the key identity, and handleKey re-validates
        // everything against pulled state before acting).
        const poke = event.data;
        if (!poke || poke.__ankiV2 !== true || event.source !== window.parent) return;
        if (poke.event === 'init') { tryInit(poke.key); return; }
        if (!shellKey || poke.key !== shellKey) return;
        if (poke.event === 'refresh') refresh();
        else if (poke.event === 'no-cards') showDone(poke.deck, poke.disconnected === true, poke.unsaved === true);
        else if (poke.event === 'anki-waiting') showAnkiWaiting();
        else if (poke.event === 'key') handleKey(poke);
    });

    let questionScrollY = 0;
    function renderSide(newSide) {
        if (newSide === 'question') questionScrollY = 0;
        side = newSide;
        setStatus('');
        closeFieldEditor();
        closeCardInfo();
        // Un-freeze the ease buttons a mid-advance answer() disabled.
        easeRow.querySelectorAll('.ease').forEach(b => { b.disabled = false; });
        mountSandbox({
            side,
            question: currentCard.question || '',
            answer: currentCard.answer || '',
            css: currentCard.css || '',
            ord: currentCard.ord,
            fields: currentCard.fields || {},
            typedAnswer,
            imageDataUrls: currentCard.imageDataUrls || {},
            audio: currentCard.audio || [],
            audioQ: currentCard.audioQ,
            audioA: currentCard.audioA,
            storage: storageSnapshot,
            theme: { dark },
            mode,
            scrollY: newSide === 'answer' ? questionScrollY : 0,
        });
        controls.hidden = false;
        showAnswerBtn.hidden = side !== 'question';
        easeRow.hidden = side !== 'answer';
        if (side === 'answer') fillIntervals();
    }

    function fillIntervals() {
        // Classic-design ease buttons carry no interval sublabel — keep the
        // next-review times reachable as hover tooltips instead.
        const ivls = currentCard.nextReviews || [];
        easeRow.querySelectorAll('.ease').forEach((btn, i) => {
            btn.title = ivls[i] ? `Next review: ${ivls[i]}` : '';
        });
    }

    function showAnswer() {
        if (!currentCard || side !== 'question') return;
        renderSide('answer');
    }

    function answer(ease) {
        if (!currentCard || side !== 'answer') return;
        const answered = currentCard.cardId;
        currentCard = null;
        awaitingNext = true;
        typedAnswer = '';
        closeFieldEditor();
        // The rated card STAYS on screen until the next one is ready — no
        // "Fetching card…" blank between cards. Freeze the ease buttons so
        // it can't look ratable twice (every control no-ops on
        // currentCard === null, and the background drops stale ratings by
        // cardId anyway — this is just honest UI).
        easeRow.querySelectorAll('.ease').forEach(b => { b.disabled = true; });
        try {
            bg({ type: 'ANSWER_CARD', ease, cardId: answered }).catch(() => {});
        } catch (_) {}
        // Lockdown: background pushes the next card (SHOW_CARD → poke).
        // Passive: background hides us. Either way a refresh poke or unmount
        // arrives; the fallback pull below covers a lost poke.
        setTimeout(refresh, 2500);
    }

    // Focus stays locked while Anki is unreachable; ask again until it's back.
    let ankiWaitTimer = null;
    function showAnkiWaiting() {
        currentCard = null;
        awaitingNext = false;
        destroySandbox();
        controls.hidden = true;
        setStatus('Open Anki to continue. Focus is still on.');
        clearInterval(ankiWaitTimer);
        ankiWaitTimer = setInterval(() => {
            if (currentCard) { clearInterval(ankiWaitTimer); return; }
            try { bg({ type: 'RETRY_CARD' }).catch(() => {}); } catch (_) {}
        }, 5000);
    }

    function showDone(deck, disconnected = false, unsaved = false) {
        clearInterval(ankiWaitTimer);
        currentCard = null;
        awaitingNext = false;
        destroySandbox();
        controls.hidden = true;
        setStatus(unsaved ? "Can't reach Anki. Your last rating wasn't saved."
            : disconnected ? "Can't reach Anki. Open Anki, then start again."
            : deck ? `"${deck}" is finished for now.` : 'Finished for now.');
    }

    // ---- Live shell state (progress + connection) ----
    function applyLockdownUi(lockdown) {
        if (lockdown?.active) {
            progressEl.hidden = false;
            progressText.textContent = `${lockdown.completed} / ${lockdown.total}`;
            pauseBtn.hidden = false;
            pauseBtn.disabled = !!lockdown.pauseUsed;
            if (lockdown.pauseUsed) pauseBtn.textContent = '15s used';
            unlockBtn.hidden = !!lockdown.debt;
            // Same furniture as the classic renderer: a top progress bar and a
            // "FOCUS MODE" label in place of the deck name.
            deckNameEl.textContent = 'Focus Mode';
            progressBar.hidden = false;
            const pct = lockdown.total > 0
                ? Math.min(100, (lockdown.completed / lockdown.total) * 100) : 0;
            progressFill.style.width = `${pct}%`;
        } else {
            progressEl.hidden = true;
            pauseBtn.hidden = true;
            unlockBtn.hidden = true;
            progressBar.hidden = true;
            deckNameEl.textContent = currentCard?.deckName || '';
        }
    }

    // Tag strip: leaf label only, full path in the tooltip — the deep AnKing
    // paths are unreadable as pills (same rule as content.js tagLeaf).
    function renderTagStrip(tags) {
        if (!showTags || !Array.isArray(tags) || tags.length === 0) {
            tagStrip.hidden = true;
            tagStrip.textContent = '';
            return;
        }
        tagStrip.textContent = '';
        for (const t of tags) {
            const parts = String(t).split('::').filter(Boolean);
            const leaf = parts.length ? parts[parts.length - 1] : String(t);
            const chip = document.createElement('span');
            chip.className = 'tag-chip';
            chip.title = t;
            chip.textContent = /^[#$!^]/.test(leaf) ? leaf : `#${leaf}`;
            tagStrip.appendChild(chip);
        }
        tagStrip.hidden = false;
    }

    // Persistent-failure surfacing: a lockdown session must explain itself
    // when Anki stops answering instead of hanging on "Fetching card…".
    const CONNECTION_COPY = {
        UNREACHABLE: "Anki isn't reachable. Reopen Anki and this session will continue.",
        TIMEOUT: 'Anki is busy or showing a dialog. Bring the Anki window to the front.',
        PROFILE_NOT_OPEN: 'No Anki profile is open. Pick your profile in the Anki window.',
        ORIGIN_BLOCKED: 'Anki refused the connection. Open the extension popup for a one-click fix.',
        APIKEY_REQUIRED: 'AnkiConnect needs its API key. Set it in the extension popup (Settings).',
        FOREIGN_SERVICE: "Something else is using Anki's port. Open the extension popup for fixes.",
        OLD_ANKICONNECT: 'The AnkiConnect add-on needs an update (Tools → Add-ons → Check for Updates).',
        PERMISSION_DENIED: 'Anki declined access. Open the extension popup to request it again.',
    };

    function applyShellState(msg) {
        applyLockdownUi(msg.lockdown);
        const copy = mode === 'lockdown' && msg.connection
            ? CONNECTION_COPY[msg.connection.state]
            : null;
        connBanner.hidden = !copy;
        if (copy) connBanner.textContent = '⚠ ' + copy;
    }

    // Data-light Port from the background: session progress and connection
    // health arrive PUSHED (no pokes, no polling). Card data never rides it —
    // cards stay on the authenticated GET_CURRENT_CARD pull below. When the
    // MV3 worker idles out, Chrome closes the port; refresh() reconnects
    // lazily and the fresh connection receives a full snapshot.
    let shellPort = null;
    function connectShellPort() {
        if (shellPort) return;
        try {
            shellPort = chrome.runtime.connect({ name: 'overlay-shell' });
        } catch (_) { shellPort = null; return; }
        shellPort.onMessage.addListener((msg) => {
            if (msg && msg.t === 'shell-state') applyShellState(msg);
        });
        shellPort.onDisconnect.addListener(() => { shellPort = null; });
    }

    // ---- Authoritative pull ----
    async function refresh() {
        if (!shellKey) return;
        connectShellPort();
        const seq = ++refreshSeq;
        let resp = null;
        try {
            resp = await bg({ type: 'GET_CURRENT_CARD' });
        } catch (_) {}
        if (seq !== refreshSeq) return;               // superseded
        if (!resp) {
            // Worker asleep/restarting. Keep whatever is on screen and ask
            // again — a status message only when the card area is empty.
            if (!sandboxFrame) setStatus('Reconnecting…');
            scheduleRetry();
            return;
        }

        const { card, lockdown } = resp;
        applyLockdownUi(lockdown);

        if (!card) {
            // Mid-advance (rated, next not fetched yet) or a session still
            // warming up. The old card stays visible; only a genuinely empty
            // card area gets a status line. Re-pull until the card arrives —
            // this is what un-sticks a lost SHOW_CARD poke.
            if (!sandboxFrame) setStatus(mode === 'lockdown' ? 'Fetching card…' : 'Waiting…');
            if (mode === 'lockdown' || awaitingNext) scheduleRetry();
            return;
        }
        if (!awaitingNext && currentCard && card.cardId === currentCard.cardId) {
            currentCard = card;                        // refreshed data, keep side
            return;
        }
        // After an answer, even the SAME cardId is a fresh serving (Again on
        // the last learning card) and renders from the question side.
        currentCard = card;
        typedAnswer = '';
        awaitingNext = false;
        // In Focus the label stays "Focus Mode" (applyLockdownUi owns it);
        // outside it, the deck name.
        if (!lockdown?.active) deckNameEl.textContent = card.deckName || '';
        renderTagStrip(card.tags);
        renderSide('question');
    }

    // ---- Controls ----
    showAnswerBtn.addEventListener('click', showAnswer);
    easeRow.addEventListener('click', (e) => {
        const btn = e.target.closest('.ease');
        if (btn) answer(parseInt(btn.dataset.ease, 10));
    });
    undoBtn.addEventListener('click', () => {
        moreMenu.hidden = true;
        bg({ type: 'UNDO_ANSWER' });
    });
    editBtn.addEventListener('click', () => openFieldEditor());

    // ---- "More" menu (model in shared/card-menu.js, actions in the worker) ----
    const CM = globalThis.CardMenu;
    let toastTimer = null;

    function toast(text, ok = true) {
        if (!text) return;
        toastEl.textContent = text;
        toastEl.classList.toggle('bad', !ok);
        toastEl.hidden = false;
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { toastEl.hidden = true; }, 2600);
    }

    // Audio rows only make sense while this side actually has audio.
    function syncAudioItems() {
        moreItems.querySelectorAll('[data-audio="1"]').forEach(el => {
            el.hidden = replayFiles.length === 0;
        });
    }

    function buildMoreMenu() {
        const SECTIONS = [['card', 'Card'], ['note', 'Note'], ['audio', 'Audio']];
        moreItems.innerHTML = '';
        SECTIONS.forEach(([section, title], i) => {
            if (i > 0) moreItems.appendChild(Object.assign(document.createElement('div'), { className: 'more-sep' }));
            moreItems.appendChild(Object.assign(document.createElement('div'), {
                className: 'more-head', textContent: title,
            }));
            CM.ITEMS.filter(it => it.section === section).forEach(item => {
                if (item.kind === 'flags') {
                    const row = document.createElement('div');
                    row.className = 'flag-row';
                    CM.FLAGS.forEach(f => {
                        const dot = document.createElement('button');
                        dot.className = 'flag-dot';
                        dot.style.background = f.color;
                        dot.title = f.n === 0 ? 'Clear flag' : `Flag: ${f.name}`;
                        if (f.n === 0) dot.textContent = '✕';
                        dot.addEventListener('click', () => runCardAction('flag', { value: f.n }));
                        row.appendChild(dot);
                    });
                    moreItems.appendChild(Object.assign(document.createElement('div'), {
                        className: 'more-head', textContent: item.label,
                    }));
                    moreItems.appendChild(row);
                    return;
                }
                const btn = document.createElement('button');
                if (item.danger) btn.className = 'danger';
                if (item.audio) btn.dataset.audio = '1';
                btn.innerHTML = '';
                btn.appendChild(document.createTextNode(item.label));
                if (item.kbd) {
                    const k = document.createElement('span');
                    k.className = 'mkbd';
                    k.textContent = item.kbd;
                    btn.appendChild(k);
                }
                btn.addEventListener('click', () => runCardAction(item.id));
                moreItems.appendChild(btn);
            });
        });
        syncAudioItems();
    }

    async function runCardAction(id, { value } = {}) {
        moreMenu.hidden = true;
        if (!currentCard) return;
        if (CM.CONFIRM[id] && !confirm(CM.CONFIRM[id])) return;
        let v = value;
        if (CM.PROMPT[id]) {
            v = prompt(CM.PROMPT[id].text, CM.PROMPT[id].def);
            if (v === null) return;
        }
        let resp = null;
        try {
            resp = await bg({
                type: 'CARD_ACTION',
                action: id,
                cardId: currentCard.cardId,
                noteId: currentCard.noteId,
                value: v,
                filenames: replayFiles,
            });
        } catch (_) {
            toast('Extension is reloading, try again.', false);
            return;
        }
        if (!resp) return;
        if (id === 'cardInfo' && resp.ok) showCardInfo(resp.data);
        else if (resp.message) toast(resp.message, resp.ok);
    }

    function closeCardInfo() { document.getElementById('card-info')?.remove(); }

    function showCardInfo(info) {
        closeCardInfo();
        const panel = document.createElement('div');
        panel.id = 'card-info';
        const rows = CM.cardInfoRows(info)
            .map(([k, v]) => `<tr><td></td><td></td></tr>`).join('');
        panel.innerHTML = `<h3>Card Info</h3><table>${rows}</table><button id="ci-close">Close</button>`;
        // Fill via textContent so nothing from the collection is parsed as HTML.
        const cells = panel.querySelectorAll('td');
        CM.cardInfoRows(info).forEach(([k, v], i) => {
            cells[i * 2].textContent = k;
            cells[i * 2 + 1].textContent = v;
        });
        panel.querySelector('#ci-close').addEventListener('click', closeCardInfo);
        cardArea.appendChild(panel);
    }
    moreBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        moreMenu.hidden = !moreMenu.hidden;
    });
    moreMenu.addEventListener('click', (e) => e.stopPropagation());
    document.addEventListener('click', () => { moreMenu.hidden = true; });
    unlockBtn.addEventListener('click', () => {
        if (confirm("Skip this session?\n\nThe next one is 2× the cards, and you can't skip again until it's done.")) {
            bg({ type: 'EMERGENCY_UNLOCK' });
        }
    });
    pauseBtn.addEventListener('click', async () => {
        if (pauseBtn.disabled) return;
        let resp = null;
        try { resp = await bg({ type: 'REQUEST_LOCKDOWN_PAUSE' }); } catch (_) {}
        pauseBtn.disabled = true;
        pauseBtn.textContent = '15s used';
        if (resp?.granted) {
            // The content script owns our iframe's visibility — ask it to hide
            // us until the deadline (survives its own re-render paths).
            window.parent.postMessage({ __ankiOverlayCtl: true, action: 'pause', until: resp.until }, '*');
        }
    });

    // ---- Shared key router ----
    // Fed from three places: this document's keydown (overlay focused), the
    // sandbox's relay (card focused), and content-script pokes (page focused,
    // passive mode). Whichever context has focus, the shortcuts behave the
    // same — and one-by-one keys route DOWN into the sandbox.
    function handleKey(k) {
        const key = k.key || '';
        const lower = key.toLowerCase();
        if ((k.ctrlKey || k.metaKey)) {
            if (lower === 'z' && !k.shiftKey && !k.altKey) {
                bg({ type: 'UNDO_ANSWER' });
            }
            return;
        }
        if (!currentCard || fieldEditorOpen()) return;
        // "More" menu keys first (@ ! * I R 5 6 7) — they never collide with
        // the review keys below (1-4 = ease, Space/Enter, N, ,).
        const menuAction = CM.actionForKey(k);
        if (menuAction) { runCardAction(menuAction); return; }
        if (key === ' ' || key === 'Enter') {
            if (side === 'question') showAnswer();
            else answer(3);
        } else if (['1', '2', '3', '4'].includes(key) && side === 'answer') {
            answer(parseInt(key, 10));
        } else if (lower === 'e') {
            openFieldEditor();
        } else if (lower === 'n' || key === ',') {
            // One-by-one reveal keys live in the sandbox document.
            if (sandboxFrame?.contentWindow) {
                sandboxFrame.contentWindow.postMessage(
                    { __ankiOverlay: true, nonce: sandboxNonce, t: 'key', key, shiftKey: !!k.shiftKey },
                    '*',
                );
            }
        }
    }

    document.addEventListener('keydown', (e) => {
        if (e.target && /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
        const lower = (e.key || '').toLowerCase();
        const handled =
            ((e.ctrlKey || e.metaKey) && lower === 'z') ||
            (!e.ctrlKey && !e.metaKey &&
                (e.key === ' ' || e.key === 'Enter' || ['1', '2', '3', '4'].includes(e.key) ||
                 ['r', 'e', 'n', 'i'].includes(lower) || e.key === ',' ||
                 !!CM.actionForKey(e)));
        if (!handled) return;
        e.preventDefault();
        handleKey({ key: e.key, ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey, altKey: e.altKey });
    });

    // ---- In-session field editor (ported from legacy content.js) ----
    // Lives in THIS frame (extension origin): raw field textareas over the
    // card area; Save writes through UPDATE_NOTE_FIELDS and the background's
    // re-fetch replaces the card, closing the editor via renderSide.
    function fieldEditorOpen() {
        return !!document.getElementById('anki-field-editor');
    }
    function closeFieldEditor() {
        document.getElementById('anki-field-editor')?.remove();
    }
    function openFieldEditor() {
        if (!currentCard?.noteId || fieldEditorOpen()) return;
        const names = Object.keys(currentCard.fields || {}).sort(
            (a, b) => (currentCard.fields[a]?.order || 0) - (currentCard.fields[b]?.order || 0));
        if (!names.length) return;

        const panel = document.createElement('div');
        panel.id = 'anki-field-editor';
        const esc = s => s.replace(/[&<>"']/g, c => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
        }[c]));
        panel.innerHTML = `
            <div class="afe-inner">
                <div class="afe-title">Edit note fields
                    <span class="afe-hint">(raw field content, saved straight into Anki)</span>
                </div>
                ${names.map(n => `
                    <label class="afe-label">${esc(n)}</label>
                    <textarea class="afe-field" data-field="${esc(n)}" rows="3"></textarea>
                `).join('')}
                <div class="afe-actions">
                    <button id="afe-cancel">Cancel</button>
                    <button id="afe-save">Save to Anki</button>
                </div>
                <div id="afe-status"></div>
            </div>`;
        cardArea.appendChild(panel);

        // Fill via .value so field HTML can't escape the textarea.
        const areas = panel.querySelectorAll('.afe-field');
        areas.forEach(a => { a.value = currentCard.fields[a.dataset.field]?.value ?? ''; });

        panel.querySelector('#afe-cancel').addEventListener('click', () => panel.remove());
        panel.querySelector('#afe-save').addEventListener('click', () => {
            const fields = {};
            areas.forEach(a => { fields[a.dataset.field] = a.value; });
            const status = panel.querySelector('#afe-status');
            status.textContent = 'Saving…';
            bg(
                { type: 'UPDATE_NOTE_FIELDS', noteId: currentCard.noteId, fields },
                (resp) => {
                    if (chrome.runtime.lastError || !resp?.ok) {
                        status.textContent = 'Save failed, is Anki open?';
                        return;
                    }
                    status.textContent = 'Saved';
                    // Background re-fetched the note; pull the updated card.
                    currentCard = null;
                    refresh();
                },
            );
        });

        const first = panel.querySelector('.afe-field');
        if (first) setTimeout(() => { try { first.focus(); } catch (_) {} }, 50);
    }

    // Keep pulling truth when the tab becomes visible again (poke may have
    // landed while we were throttled).
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') refresh();
    });

    buildMoreMenu();
    window.focus();
    // connectShellPort() + the first refresh() run from tryInit().
})();
