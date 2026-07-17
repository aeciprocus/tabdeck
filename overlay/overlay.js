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
    let lastAudioFiles = [];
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
                lastAudioFiles = msg.audioFiles || [];
                audioBtn.hidden = lastAudioFiles.length === 0;
                if (lastAudioFiles.length && currentCard) {
                    chrome.runtime.sendMessage({
                        type: 'AUTOPLAY_CARD_AUDIO',
                        cardId: currentCard.cardId,
                        side,
                        filenames: lastAudioFiles,
                    });
                }
            } else if (msg.t === 'audio') {
                chrome.runtime.sendMessage({ type: 'PLAY_AUDIO_IN_BACKGROUND', filename: msg.filename });
            } else if (msg.t === 'storage-sync') {
                storageSnapshot = msg.data || storageSnapshot;
            }
            return;
        }

        // Content script → shell pokes (page context — hints only, no data).
        const poke = event.data;
        if (!poke || poke.__ankiV2 !== true) return;
        if (poke.event === 'refresh') refresh();
        else if (poke.event === 'no-cards') showDone(poke.deck);
    });

    function renderSide(newSide) {
        side = newSide;
        setStatus('');
        mountSandbox({
            side,
            html: side === 'question' ? currentCard.question : currentCard.answer,
            css: currentCard.css || '',
            ord: currentCard.ord,
            imageDataUrls: currentCard.imageDataUrls || {},
            audio: currentCard.audio || [],
            storage: storageSnapshot,
            theme: { dark },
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
        if (lastAudioFiles.length) {
            chrome.runtime.sendMessage({ type: 'PLAY_AUDIO_LIST', filenames: lastAudioFiles });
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

    document.addEventListener('keydown', (e) => {
        if (e.ctrlKey || e.metaKey) {
            if ((e.key === 'z' || e.key === 'Z') && !e.shiftKey && !e.altKey) {
                e.preventDefault();
                chrome.runtime.sendMessage({ type: 'UNDO_ANSWER' });
            }
            return;
        }
        if (e.target && /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
        const k = e.key;
        if (k === ' ' || k === 'Enter') {
            e.preventDefault();
            if (side === 'question') showAnswer();
            else answer(3);
        } else if (['1', '2', '3', '4'].includes(k) && side === 'answer') {
            e.preventDefault();
            answer(parseInt(k, 10));
        } else if (k.toLowerCase() === 'r' && lastAudioFiles.length) {
            e.preventDefault();
            chrome.runtime.sendMessage({ type: 'PLAY_AUDIO_LIST', filenames: lastAudioFiles });
        }
    });

    // Keep pulling truth when the tab becomes visible again (poke may have
    // landed while we were throttled).
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') refresh();
    });

    window.focus();
    refresh();
})();
