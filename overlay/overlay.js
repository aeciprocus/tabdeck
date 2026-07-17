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
    document.body.classList.add(mode);
    const dark = window.matchMedia?.('(prefers-color-scheme: dark)')?.matches === true;
    if (dark) document.body.classList.add('dark');

    const $ = id => document.getElementById(id);
    const cardArea = $('card-area'), statusEl = $('status');
    const controls = $('controls'), showAnswerBtn = $('btn-show-answer'), easeRow = $('ease-row');
    const progressEl = $('progress'), progressText = $('progress-text');
    const pauseBtn = $('btn-pause'), unlockBtn = $('btn-unlock');
    const undoBtn = $('btn-undo'), audioBtn = $('btn-audio');

    let currentCard = null;
    let side = 'question';
    let sandboxFrame = null;
    let sandboxNonce = null;
    let autoplayFiles = [];
    let replayFiles = [];
    let typedAnswer = '';          // {{type:...}} input, carried question → answer
    let oneByOneCloze = false;     // AnKing one-by-one setting, re-read per card
    // Per-review-session template storage (cleared with this frame's lifetime).
    let storageSnapshot = { local: {}, session: {} };
    let refreshSeq = 0;

    function setStatus(text) {
        statusEl.textContent = text;
        statusEl.style.display = text ? 'flex' : 'none';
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
        frame.src = `../renderer/card.html#${sandboxNonce}`;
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
                audioBtn.hidden = replayFiles.length === 0;
                if (autoplayFiles.length && currentCard) {
                    chrome.runtime.sendMessage({
                        type: 'AUTOPLAY_CARD_AUDIO',
                        cardId: currentCard.cardId,
                        side,
                        filenames: autoplayFiles,
                    });
                }
            } else if (msg.t === 'audio') {
                chrome.runtime.sendMessage({ type: 'PLAY_AUDIO_IN_BACKGROUND', filename: msg.filename });
            } else if (msg.t === 'storage-sync') {
                storageSnapshot = msg.data || storageSnapshot;
            } else if (msg.t === 'type-input') {
                typedAnswer = String(msg.value ?? '');
            } else if (msg.t === 'type-enter') {
                showAnswer();
            } else if (msg.t === 'key') {
                handleKey(msg);
            }
            return;
        }

        // Content script → shell pokes (page context — hints only, no data;
        // key pokes carry only the key identity, and handleKey re-validates
        // everything against pulled state before acting).
        const poke = event.data;
        if (!poke || poke.__ankiV2 !== true) return;
        if (poke.event === 'refresh') refresh();
        else if (poke.event === 'no-cards') showDone(poke.deck);
        else if (poke.event === 'key') handleKey(poke);
    });

    function renderSide(newSide) {
        side = newSide;
        setStatus('');
        closeFieldEditor();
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
            storage: storageSnapshot,
            theme: { dark },
            mode,
            oneByOne: oneByOneCloze,
        });
        controls.hidden = false;
        showAnswerBtn.hidden = side !== 'question';
        easeRow.hidden = side !== 'answer';
        if (side === 'answer') fillIntervals();
    }

    function fillIntervals() {
        const ivls = currentCard.nextReviews || [];
        for (let i = 1; i <= 4; i++) $(`ivl-${i}`).textContent = ivls[i - 1] || '';
    }

    function showAnswer() {
        if (!currentCard || side !== 'question') return;
        renderSide('answer');
    }

    function answer(ease) {
        if (!currentCard || side !== 'answer') return;
        const answered = currentCard.cardId;
        currentCard = null;
        typedAnswer = '';
        closeFieldEditor();
        destroySandbox();
        controls.hidden = true;
        setStatus('…');
        chrome.runtime.sendMessage({ type: 'ANSWER_CARD', ease, cardId: answered });
        // Lockdown: background pushes the next card (SHOW_CARD → poke).
        // Passive: background hides us. Either way a refresh poke or unmount
        // arrives; the fallback pull below covers a lost poke.
        setTimeout(refresh, 2500);
    }

    function showDone(deck) {
        currentCard = null;
        destroySandbox();
        controls.hidden = true;
        setStatus(deck ? `“${deck}” is finished for now 🎉` : 'Finished for now 🎉');
    }

    // ---- Authoritative pull ----
    async function refresh() {
        const seq = ++refreshSeq;
        let resp = null;
        try {
            resp = await chrome.runtime.sendMessage({ type: 'GET_CURRENT_CARD' });
        } catch (_) {}
        if (seq !== refreshSeq) return;               // superseded
        if (!resp) { setStatus('Reconnecting…'); return; }

        const { card, lockdown } = resp;
        if (lockdown?.active) {
            progressEl.hidden = false;
            progressText.textContent = `${lockdown.completed} / ${lockdown.total}`;
            pauseBtn.hidden = false;
            pauseBtn.disabled = !!lockdown.pauseUsed;
            if (lockdown.pauseUsed) pauseBtn.textContent = '15s used';
            unlockBtn.hidden = !!lockdown.debt;
        } else {
            progressEl.hidden = true;
            pauseBtn.hidden = true;
            unlockBtn.hidden = true;
        }

        if (!card) {
            if (!currentCard) setStatus(mode === 'lockdown' ? 'Fetching card…' : 'Waiting…');
            return;
        }
        if (currentCard && card.cardId === currentCard.cardId) {
            currentCard = card;                        // refreshed data, keep side
            return;
        }
        currentCard = card;
        typedAnswer = '';
        try {
            ({ oneByOneCloze = false } =
                await chrome.storage.local.get('oneByOneCloze'));
        } catch (_) { oneByOneCloze = false; }
        $('deck-name').textContent = card.deckName || '';
        renderSide('question');
    }

    // ---- Controls ----
    showAnswerBtn.addEventListener('click', showAnswer);
    easeRow.addEventListener('click', (e) => {
        const btn = e.target.closest('.ease');
        if (btn) answer(parseInt(btn.dataset.ease, 10));
    });
    undoBtn.addEventListener('click', () => chrome.runtime.sendMessage({ type: 'UNDO_ANSWER' }));
    audioBtn.addEventListener('click', () => {
        if (replayFiles.length) {
            chrome.runtime.sendMessage({ type: 'PLAY_AUDIO_LIST', filenames: replayFiles });
        }
    });
    unlockBtn.addEventListener('click', () => {
        if (confirm('Skip this Focus session?\n\nThe next session will be 2× the cards, and skipping is disabled until you complete it.')) {
            chrome.runtime.sendMessage({ type: 'EMERGENCY_UNLOCK' });
        }
    });
    pauseBtn.addEventListener('click', async () => {
        if (pauseBtn.disabled) return;
        let resp = null;
        try { resp = await chrome.runtime.sendMessage({ type: 'REQUEST_LOCKDOWN_PAUSE' }); } catch (_) {}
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
                chrome.runtime.sendMessage({ type: 'UNDO_ANSWER' });
            }
            return;
        }
        if (!currentCard || fieldEditorOpen()) return;
        if (key === ' ' || key === 'Enter') {
            if (side === 'question') showAnswer();
            else answer(3);
        } else if (['1', '2', '3', '4'].includes(key) && side === 'answer') {
            answer(parseInt(key, 10));
        } else if (lower === 'r') {
            if (replayFiles.length) {
                chrome.runtime.sendMessage({ type: 'PLAY_AUDIO_LIST', filenames: replayFiles });
            }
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
                 ['r', 'e', 'n'].includes(lower) || e.key === ','));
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
                    <span class="afe-hint">(raw field content — saved straight into Anki)</span>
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
            chrome.runtime.sendMessage(
                { type: 'UPDATE_NOTE_FIELDS', noteId: currentCard.noteId, fields },
                (resp) => {
                    if (chrome.runtime.lastError || !resp?.ok) {
                        status.textContent = 'Save failed — is Anki open?';
                        return;
                    }
                    status.textContent = 'Saved ✓';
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

    window.focus();
    refresh();
})();
