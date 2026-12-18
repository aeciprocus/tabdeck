// create.js — the popup's Create tab, modelled on Anki's Add window:
// remembered note type and deck, a draft that survives the popup closing,
// Anki's shortcuts (Ctrl/Cmd+Enter to add, Ctrl/Cmd+Shift+C to cloze),
// pasted images, tag suggestions, a duplicate warning, and undo.
(() => {
    'use strict';

    const $ = (id) => document.getElementById(id);
    const modelSel = $('model-selector');
    const deckSel = $('create-deck-selector');
    const fieldsEl = $('fields-container');
    const tagsInput = $('tags-input');
    const tagSuggest = $('tag-suggest');
    const addBtn = $('add-btn');
    const statusEl = $('add-status');
    const clozeBtn = $('cloze-btn');
    if (!modelSel || !fieldsEl || !addBtn) return;

    const DRAFT_KEY = 'createDraft';
    const MODEL_KEY = 'createModel';
    const HANDOFF_KEY = 'createHandoff';
    const SHAPE_KEY = 'createModelShapes'; // { [model]: { names, isCloze } }
    const DRAFT_MAX_BYTES = 4 * 1024 * 1024;
    const MAC = /Mac/i.test(navigator.platform);
    const MOD = MAC ? '⌘' : 'Ctrl+';

    let activeEditor = null;
    let isCloze = false;
    let isDuplicate = false;
    let allTags = null;
    let draftTimer = null;
    let dupTimer = null;
    let buildToken = 0;
    let builtModel = null;

    const anki = (action, params) => AnkiClient.invoke(action, params);
    const editors = () => [...fieldsEl.querySelectorAll('.editable-field')];

    // ---- status line -------------------------------------------------
    function setStatus(text, kind = 'info', action = null) {
        statusEl.textContent = text;
        statusEl.className = `add-status ${kind}`;
        if (action) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'link-btn';
            btn.textContent = action.label;
            btn.addEventListener('click', action.run);
            statusEl.append(' ', btn);
        }
    }

    // Brief scale pulse on the control that just succeeded.
    function pulse(el) {
        el.classList.remove('is-confirmed');
        void el.offsetWidth; // restart the animation
        el.classList.add('is-confirmed');
    }

    // ---- draft -------------------------------------------------------
    function saveDraftSoon() {
        clearTimeout(draftTimer);
        draftTimer = setTimeout(saveDraft, 250);
    }

    function saveDraft() {
        const fields = {};
        for (const el of editors()) fields[el.dataset.field] = el.innerHTML;
        const draft = { model: modelSel.value, fields, tags: tagsInput.value };
        // Pasted images sit in the draft as data URLs; skip a draft too big to store.
        if (JSON.stringify(draft).length > DRAFT_MAX_BYTES) return;
        chrome.storage.local.set({ [DRAFT_KEY]: draft });
    }

    // ---- fields ------------------------------------------------------
    function isBlank(el) {
        return !el.textContent.trim() && !el.querySelector('img');
    }

    // A note type's field names and whether it is a cloze type. Cached, because
    // the popup's opening requests can keep Anki busy for several seconds and
    // the editor should not wait behind them.
    async function fetchShape(model) {
        const [names, templates] = await Promise.all([
            anki('modelFieldNames', { modelName: model }),
            anki('modelTemplates', { modelName: model }).catch(() => null),
        ]);
        const shape = {
            names,
            isCloze: /cloze/i.test(model)
                || Object.values(templates || {}).some(t => /\{\{cloze:/.test(t.Front || '')),
        };
        const stored = await chrome.storage.local.get(SHAPE_KEY);
        chrome.storage.local.set({ [SHAPE_KEY]: { ...stored[SHAPE_KEY], [model]: shape } });
        return shape;
    }

    async function buildFields() {
        const token = ++buildToken;
        const model = modelSel.value;
        if (!model) return;
        setStatus('');
        chrome.storage.local.set({ [MODEL_KEY]: model });

        const stored = await chrome.storage.local.get([SHAPE_KEY, DRAFT_KEY]);
        if (token !== buildToken) return;
        const cached = (stored[SHAPE_KEY] || {})[model];
        if (cached) await renderFields(model, cached, stored[DRAFT_KEY]);
        else { fieldsEl.textContent = ''; builtModel = null; }

        let fresh;
        try {
            fresh = await fetchShape(model);
        } catch (e) {
            if (token === buildToken && !cached) setStatus("Can't reach Anki.", 'error');
            return;
        }
        if (token !== buildToken) return;
        if (!cached || cached.names.join('\n') !== fresh.names.join('\n') || cached.isCloze !== fresh.isCloze) {
            saveDraft();
            const again = await chrome.storage.local.get(DRAFT_KEY);
            if (token === buildToken) await renderFields(model, fresh, again[DRAFT_KEY]);
        }
    }

    async function renderFields(model, shape, draft) {
        fieldsEl.textContent = '';
        activeEditor = null;
        builtModel = model;
        isCloze = shape.isCloze;
        if (clozeBtn) clozeBtn.hidden = !isCloze;
        setDuplicate(false);
        const draftFields = draft && draft.model === model ? draft.fields || {} : {};
        if (draft && typeof draft.tags === 'string' && !tagsInput.value) tagsInput.value = draft.tags;

        shape.names.forEach((name, i) => {
            const label = document.createElement('label');
            label.textContent = name;
            const el = document.createElement('div');
            el.className = 'editable-field';
            el.contentEditable = 'true';
            el.dataset.field = name;
            el.setAttribute('role', 'textbox');
            el.setAttribute('aria-label', name);
            if (draftFields[name]) el.innerHTML = draftFields[name];
            el.addEventListener('focus', () => { activeEditor = el; });
            el.addEventListener('input', () => {
                saveDraftSoon();
                if (i === 0) checkDuplicateSoon();
            });
            el.addEventListener('paste', onPaste);
            fieldsEl.append(label, el);
        });

        await takeHandoff();
        if ($('tab-add').classList.contains('active')) editors()[0]?.focus();
        checkDuplicateSoon();
    }

    // Text sent from the page's right-click menu lands in the first empty field.
    async function takeHandoff() {
        const stored = await chrome.storage.session.get(HANDOFF_KEY);
        const handoff = stored[HANDOFF_KEY];
        if (!handoff || !handoff.text) return;
        await chrome.storage.session.remove(HANDOFF_KEY);
        const target = editors().find(isBlank) || editors()[0];
        if (!target) return;
        if (!isBlank(target)) target.append(document.createElement('br'));
        target.append(document.createTextNode(handoff.text));
        saveDraft();
    }

    // ---- paste: plain text, or an image stored in Anki on add --------
    function onPaste(e) {
        const data = e.clipboardData;
        if (!data) return;
        const file = [...data.files].find(f => f.type.startsWith('image/'));
        e.preventDefault();
        if (file) {
            const reader = new FileReader();
            reader.onload = () => {
                const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg').replace(/[^a-z0-9]/g, '');
                const name = `paste-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}.${ext}`;
                const img = document.createElement('img');
                img.src = reader.result;
                img.dataset.ankiFile = name;
                insertNode(img);
                saveDraftSoon();
            };
            reader.readAsDataURL(file);
            return;
        }
        const text = data.getData('text/plain');
        if (text) document.execCommand('insertText', false, text);
    }

    function insertNode(node) {
        const sel = window.getSelection();
        if (!activeEditor) return;
        if (!sel.rangeCount || !activeEditor.contains(sel.anchorNode)) {
            activeEditor.append(node);
            return;
        }
        const range = sel.getRangeAt(0);
        range.deleteContents();
        range.insertNode(node);
        range.setStartAfter(node);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
    }

    // Field HTML as Anki should store it: pasted images uploaded and
    // referenced by file name, and an editor holding only a stray <br> empty.
    async function fieldHtml(el) {
        if (isBlank(el)) return '';
        const clone = el.cloneNode(true);
        for (const img of clone.querySelectorAll('img[data-anki-file]')) {
            const src = img.getAttribute('src') || '';
            if (src.startsWith('data:')) {
                const stored = await anki('storeMediaFile', {
                    filename: img.dataset.ankiFile,
                    data: src.slice(src.indexOf(',') + 1),
                });
                img.setAttribute('src', stored || img.dataset.ankiFile);
            }
            img.removeAttribute('data-anki-file');
        }
        return clone.innerHTML;
    }

    // ---- cloze -------------------------------------------------------
    function highestCloze() {
        let max = 0;
        for (const el of editors()) {
            for (const m of el.textContent.matchAll(/\{\{c(\d+)::/g)) max = Math.max(max, +m[1]);
        }
        return max;
    }

    // sameNumber reuses the last cloze number (Anki's Ctrl+Shift+Alt+C).
    function insertCloze(sameNumber) {
        if (!activeEditor) activeEditor = editors()[0];
        if (!activeEditor) return;
        activeEditor.focus();
        const max = highestCloze();
        const n = sameNumber ? Math.max(max, 1) : max + 1;
        const sel = window.getSelection();
        const text = sel ? sel.toString() : '';
        document.execCommand('insertText', false, `{{c${n}::${text}}}`);
        if (!text && sel) {
            sel.modify('move', 'backward', 'character');
            sel.modify('move', 'backward', 'character');
        }
        saveDraftSoon();
    }

    // ---- duplicate warning -------------------------------------------
    function setDuplicate(dup) {
        isDuplicate = dup;
        editors()[0]?.classList.toggle('is-duplicate', dup);
        addBtn.textContent = dup ? 'Add anyway' : 'Add';
        if (dup) setStatus('A note with this first field already exists.', 'warn');
        else if (statusEl.classList.contains('warn')) setStatus('');
    }

    function checkDuplicateSoon() {
        clearTimeout(dupTimer);
        dupTimer = setTimeout(checkDuplicate, 500);
    }

    async function checkDuplicate() {
        const first = editors()[0];
        const model = modelSel.value;
        if (!first || !model || isBlank(first)) return setDuplicate(false);
        const fields = {};
        for (const el of editors()) fields[el.dataset.field] = el.innerHTML;
        const note = { deckName: deckSel.value, modelName: model, fields };
        const before = first.innerHTML;
        try {
            const res = await anki('canAddNotesWithErrorDetail', { notes: [note] });
            if (first.innerHTML !== before) return; // typed since; a newer check is queued
            setDuplicate(!!res && !!res[0] && /duplicate/i.test(res[0].error || ''));
        } catch (e) {
            // Older AnkiConnect has no such action; addNote still reports duplicates.
        }
    }

    // ---- add ---------------------------------------------------------
    let adding = false;
    async function addNote() {
        if (adding) return;
        const deck = deckSel.value;
        const model = modelSel.value;
        const list = editors();
        if (!deck || !model || !list.length) return setStatus('Choose a note type and a deck.', 'error');
        if (isBlank(list[0])) {
            list[0].focus();
            return setStatus(`${list[0].dataset.field} is empty.`, 'error');
        }
        if (isCloze && !/\{\{c\d+::/.test(list.map(el => el.textContent).join(' '))) {
            return setStatus(`No cloze yet. Select text and press ${MOD}${MAC ? '⇧' : 'Shift+'}C.`, 'error');
        }

        adding = true;
        addBtn.disabled = true;
        setStatus('Adding…');
        try {
            const fields = {};
            for (const el of list) fields[el.dataset.field] = await fieldHtml(el);
            const noteId = await anki('addNote', {
                note: {
                    deckName: deck,
                    modelName: model,
                    fields,
                    tags: tagsInput.value.split(/\s+/).filter(Boolean),
                    options: { allowDuplicate: isDuplicate },
                },
            });
            AnkiClient.noteResult(true);
            for (const el of list) el.textContent = '';
            setDuplicate(false);
            saveDraft();
            list[0].focus();
            pulse(addBtn);
            setStatus(`Added to ${deck}.`, 'ok', noteId ? { label: 'Undo', run: () => undoAdd(noteId, fields) } : null);
        } catch (error) {
            if (error.kind === 'api-error') {
                const raw = String(error.apiError || '');
                if (/duplicate/i.test(raw)) setDuplicate(true);
                else if (/empty/i.test(raw)) setStatus(`${list[0].dataset.field} is empty.`, 'error');
                else setStatus(`Anki refused the note: ${raw}`, 'error');
            } else {
                setStatus("Can't reach Anki. Your draft is saved.", 'error');
                AnkiClient.noteResult(false, error);
            }
        } finally {
            adding = false;
            addBtn.disabled = false;
        }
    }

    // Undo deletes the note and puts its text back so it can be fixed and re-added.
    async function undoAdd(noteId, fields) {
        try {
            await anki('deleteNotes', { notes: [noteId] });
            for (const el of editors()) {
                if (isBlank(el) && fields[el.dataset.field]) el.innerHTML = fields[el.dataset.field];
            }
            saveDraft();
            setStatus('Note removed.');
            editors()[0]?.focus();
        } catch (e) {
            setStatus("Couldn't undo. Delete the note in Anki.", 'error');
        }
    }

    // ---- tags --------------------------------------------------------
    async function loadTags() {
        if (allTags) return allTags;
        try { allTags = (await anki('getTags')) || []; } catch (e) { allTags = []; }
        return allTags;
    }

    function lastToken() {
        const m = tagsInput.value.match(/(\S*)$/);
        return m ? m[1] : '';
    }

    function applyTag(tag) {
        tagsInput.value = tagsInput.value.replace(/\S*$/, '') + tag + ' ';
        tagSuggest.textContent = '';
        tagsInput.focus();
        saveDraftSoon();
    }

    async function suggestTags() {
        const token = lastToken().toLowerCase();
        tagSuggest.textContent = '';
        if (token.length < 2) return;
        const tags = await loadTags();
        if (lastToken().toLowerCase() !== token) return;
        const used = new Set(tagsInput.value.split(/\s+/));
        const starts = [], contains = [];
        for (const t of tags) {
            if (used.has(t)) continue;
            const i = t.toLowerCase().indexOf(token);
            if (i === 0) starts.push(t); else if (i > 0) contains.push(t);
            if (starts.length >= 6) break;
        }
        for (const tag of [...starts, ...contains].slice(0, 6)) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'tag-option';
            btn.textContent = tag;
            btn.title = tag;
            btn.addEventListener('click', () => applyTag(tag));
            tagSuggest.append(btn);
        }
    }

    tagsInput.addEventListener('input', () => { saveDraftSoon(); suggestTags(); });
    tagsInput.addEventListener('keydown', (e) => {
        const first = tagSuggest.firstElementChild;
        if (e.key === 'Tab' && !e.shiftKey && first && lastToken()) {
            e.preventDefault();
            applyTag(first.textContent);
        } else if (e.key === 'Escape' && first) {
            e.preventDefault();
            tagSuggest.textContent = '';
        }
    });

    // ---- toolbar and shortcuts ---------------------------------------
    const COMMANDS = {
        'bold-btn': 'bold', 'italic-btn': 'italic', 'underline-btn': 'underline',
        'sup-btn': 'superscript', 'sub-btn': 'subscript',
        'list-ul-btn': 'insertUnorderedList', 'remove-format-btn': 'removeFormat',
    };
    for (const [id, cmd] of Object.entries(COMMANDS)) {
        const btn = $(id);
        if (!btn) continue;
        btn.addEventListener('mousedown', e => e.preventDefault()); // keep the selection
        btn.addEventListener('click', () => {
            if (!activeEditor) return;
            activeEditor.focus();
            document.execCommand(cmd, false, null);
            saveDraftSoon();
        });
    }

    const mathBtn = $('latex-inline-btn');
    if (mathBtn) {
        mathBtn.addEventListener('mousedown', e => e.preventDefault());
        mathBtn.addEventListener('click', () => {
            if (!activeEditor) return;
            activeEditor.focus();
            const sel = window.getSelection();
            const text = sel ? sel.toString() : '';
            document.execCommand('insertText', false, `\\(${text}\\)`);
            if (!text && sel) {
                sel.modify('move', 'backward', 'character');
                sel.modify('move', 'backward', 'character');
            }
            saveDraftSoon();
        });
    }

    if (clozeBtn) {
        clozeBtn.title = `Cloze deletion (${MOD}${MAC ? '⇧' : 'Shift+'}C)`;
        clozeBtn.addEventListener('mousedown', e => e.preventDefault());
        clozeBtn.addEventListener('click', (e) => insertCloze(e.altKey));
    }
    addBtn.title = `${MOD}Enter`;

    $('tab-add').addEventListener('keydown', (e) => {
        const mod = e.metaKey || e.ctrlKey;
        if (mod && e.key === 'Enter') {
            e.preventDefault();
            addNote();
        } else if (mod && e.shiftKey && e.code === 'KeyC' && isCloze) {
            e.preventDefault();
            insertCloze(e.altKey);
        }
    });

    addBtn.addEventListener('click', addNote);
    modelSel.addEventListener('change', buildFields);
    deckSel.addEventListener('change', checkDuplicateSoon);
    $('nav-add').addEventListener('click', () => setTimeout(() => editors()[0]?.focus(), 0));

    // ---- start-up ----------------------------------------------------
    // popup.js fills the note-type list once Anki answers. Until then show the
    // remembered type from the cache; afterwards keep that selection.
    async function restoreModel() {
        const stored = await chrome.storage.local.get([MODEL_KEY, DRAFT_KEY]);
        const want = builtModel || (stored[DRAFT_KEY] && stored[DRAFT_KEY].model) || stored[MODEL_KEY];
        const options = [...modelSel.options].map(o => o.value).filter(Boolean);
        if (!options.length) {
            if (!want) return;
            modelSel.textContent = '';
            modelSel.append(new Option(want, want));
        }
        const pick = !options.length || options.includes(want) ? want
            : options.includes('Basic') ? 'Basic' : options[0];
        modelSel.value = pick;
        if (pick !== builtModel) buildFields();
    }
    new MutationObserver(restoreModel).observe(modelSel, { childList: true });
    restoreModel();

    chrome.storage.session.get(HANDOFF_KEY).then((stored) => {
        if (stored[HANDOFF_KEY]) $('nav-add').click();
    });
    if (location.hash === '#create') $('nav-add').click();
})();
