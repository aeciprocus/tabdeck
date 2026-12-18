// io-editor.js — draw occlusion masks over an image and create Image
// Occlusion Enhanced notes via AnkiConnect (one note per mask, exactly the
// structure IOE itself writes: <uuid>-<mode>-<n> IDs and -Q/-A/-O.svg masks).
document.addEventListener('DOMContentLoaded', () => {
    const canvas = document.getElementById('canvas');
    const ctx = canvas.getContext('2d');
    const stage = document.getElementById('stage');
    const emptyState = document.getElementById('empty-state');
    const loadError = document.getElementById('load-error');
    const cropBar = document.getElementById('crop-bar');
    const deckSelect = document.getElementById('deck-select');
    const modelSelect = document.getElementById('model-select');
    const headerInput = document.getElementById('header-input');
    const remarksInput = document.getElementById('remarks-input');
    const tagsInput = document.getElementById('tags-input');
    const shapeCount = document.getElementById('shape-count');
    const statusEl = document.getElementById('status');
    const createBtn = document.getElementById('create-btn');

    // --- state ---
    let img = null;            // HTMLImageElement (loaded)
    let imgDataUrl = null;     // data: URL of the current image
    let natW = 0, natH = 0;    // natural pixel size
    let scale = 1;             // display scale
    let rects = [];            // masks in NATURAL px: {x, y, w, h}
    let selected = -1;
    let cropMode = false;
    let cropRect = null;       // in natural px while crop mode is on
    let drag = null;           // {kind:'draw'|'move'|'crop', ...}
    let meta = { pageUrl: '', sourceUrl: '' };

    // --- AnkiConnect (shared transport in anki-client.js; throws on failure) ---
    async function invoke(action, params = {}) {
        return AnkiClient.invoke(action, params);
    }

    function setStatus(text, cls = '') {
        statusEl.textContent = text;
        statusEl.className = cls;
    }

    // --- image loading ---
    function loadImage(dataUrl) {
        return new Promise((resolve, reject) => {
            const i = new Image();
            i.onload = () => {
                img = i;
                imgDataUrl = dataUrl;
                natW = i.naturalWidth;
                natH = i.naturalHeight;
                rects = [];
                selected = -1;
                emptyState.style.display = 'none';
                canvas.style.display = 'block';
                layoutAndDraw();
                resolve();
            };
            i.onerror = () => reject(new Error('Could not decode image'));
            i.src = dataUrl;
        });
    }

    function layoutAndDraw() {
        if (!img) return;
        const maxW = Math.max(200, stage.clientWidth - 40);
        const maxH = Math.max(200, stage.clientHeight - 40);
        scale = Math.min(maxW / natW, maxH / natH, 1);
        canvas.width = Math.round(natW * scale);
        canvas.height = Math.round(natH * scale);
        draw();
    }

    function draw() {
        if (!img) return;
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

        if (cropMode) {
            // Dim everything, then re-draw the kept region at full brightness.
            ctx.fillStyle = 'rgba(0,0,0,0.55)';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            if (cropRect) {
                const d = toDisplay(cropRect);
                ctx.drawImage(img,
                    cropRect.x, cropRect.y, cropRect.w, cropRect.h,
                    d.x, d.y, d.w, d.h);
                ctx.strokeStyle = '#ffcf40';
                ctx.lineWidth = 2;
                ctx.setLineDash([6, 4]);
                ctx.strokeRect(d.x, d.y, d.w, d.h);
                ctx.setLineDash([]);
            }
            return;
        }

        rects.forEach((r, idx) => {
            const d = toDisplay(r);
            ctx.fillStyle = 'rgba(255, 235, 162, 0.8)';
            ctx.fillRect(d.x, d.y, d.w, d.h);
            ctx.lineWidth = idx === selected ? 2.5 : 1.5;
            ctx.strokeStyle = idx === selected ? '#2196F3' : '#2D2D2D';
            if (idx === selected) ctx.setLineDash([5, 3]);
            ctx.strokeRect(d.x, d.y, d.w, d.h);
            ctx.setLineDash([]);
            // Number badge so the mask ↔ card mapping is visible.
            ctx.fillStyle = '#2D2D2D';
            ctx.font = `600 ${Math.max(11, 13 * Math.min(scale + 0.4, 1))}px -apple-system, sans-serif`;
            ctx.fillText(String(idx + 1), d.x + 5, d.y + 15);
        });
    }

    function toDisplay(r) {
        return { x: r.x * scale, y: r.y * scale, w: r.w * scale, h: r.h * scale };
    }

    function mousePosNatural(e) {
        const bounds = canvas.getBoundingClientRect();
        return {
            x: Math.min(Math.max((e.clientX - bounds.left) / scale, 0), natW),
            y: Math.min(Math.max((e.clientY - bounds.top) / scale, 0), natH),
        };
    }

    function hitTest(p) {
        for (let i = rects.length - 1; i >= 0; i--) {
            const r = rects[i];
            if (p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h) return i;
        }
        return -1;
    }

    function normRect(a, b) {
        return {
            x: Math.min(a.x, b.x),
            y: Math.min(a.y, b.y),
            w: Math.abs(a.x - b.x),
            h: Math.abs(a.y - b.y),
        };
    }

    function updateShapeCount() {
        shapeCount.textContent = rects.length === 1 ? '1 mask drawn' : `${rects.length} masks drawn`;
    }

    // --- mouse interactions ---
    canvas.addEventListener('mousedown', (e) => {
        if (!img) return;
        e.preventDefault();
        const p = mousePosNatural(e);
        if (cropMode) {
            drag = { kind: 'crop', start: p };
            cropRect = null;
        } else {
            const hit = hitTest(p);
            if (hit >= 0) {
                selected = hit;
                drag = { kind: 'move', start: p, orig: { ...rects[hit] } };
            } else {
                selected = -1;
                drag = { kind: 'draw', start: p };
            }
        }
        draw();
    });

    window.addEventListener('mousemove', (e) => {
        if (!drag || !img) return;
        const p = mousePosNatural(e);
        if (drag.kind === 'crop') {
            cropRect = normRect(drag.start, p);
        } else if (drag.kind === 'draw') {
            drag.preview = normRect(drag.start, p);
            draw();
            const d = toDisplay(drag.preview);
            ctx.fillStyle = 'rgba(255, 126, 126, 0.5)';
            ctx.fillRect(d.x, d.y, d.w, d.h);
            ctx.strokeStyle = '#2D2D2D';
            ctx.strokeRect(d.x, d.y, d.w, d.h);
            return;
        } else if (drag.kind === 'move') {
            const r = rects[selected];
            if (r) {
                r.x = Math.min(Math.max(drag.orig.x + (p.x - drag.start.x), 0), natW - r.w);
                r.y = Math.min(Math.max(drag.orig.y + (p.y - drag.start.y), 0), natH - r.h);
            }
        }
        draw();
    });

    window.addEventListener('mouseup', () => {
        if (!drag) return;
        if (drag.kind === 'draw' && drag.preview) {
            const r = drag.preview;
            if (r.w >= 6 && r.h >= 6) {
                rects.push(r);
                selected = rects.length - 1;
                updateShapeCount();
            }
        }
        drag = null;
        draw();
    });

    document.addEventListener('keydown', (e) => {
        const t = e.target;
        if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) return;
        if ((e.key === 'Delete' || e.key === 'Backspace') && selected >= 0) {
            e.preventDefault();
            rects.splice(selected, 1);
            selected = -1;
            updateShapeCount();
            draw();
        } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
            e.preventDefault();
            rects.pop();
            selected = -1;
            updateShapeCount();
            draw();
        } else if (e.key === 'Escape') {
            selected = -1;
            draw();
        }
    });

    window.addEventListener('resize', layoutAndDraw);

    // --- crop flow (page screenshots) ---
    function enterCropMode() {
        cropMode = true;
        cropRect = null;
        cropBar.style.display = 'flex';
        draw();
    }
    function exitCropMode() {
        cropMode = false;
        cropRect = null;
        cropBar.style.display = 'none';
        draw();
    }
    document.getElementById('crop-apply').addEventListener('click', async () => {
        if (!cropRect || cropRect.w < 10 || cropRect.h < 10) {
            setStatus('Drag over the screenshot to pick a crop region first.', 'err');
            return;
        }
        const c = document.createElement('canvas');
        c.width = Math.round(cropRect.w);
        c.height = Math.round(cropRect.h);
        c.getContext('2d').drawImage(img,
            cropRect.x, cropRect.y, cropRect.w, cropRect.h,
            0, 0, c.width, c.height);
        exitCropMode();
        await loadImage(c.toDataURL('image/png'));
        setStatus('');
    });
    document.getElementById('crop-skip').addEventListener('click', exitCropMode);

    // --- image sources: paste + file picker ---
    document.addEventListener('paste', (e) => {
        const items = e.clipboardData?.items || [];
        for (const item of items) {
            if (item.type && item.type.startsWith('image/')) {
                const file = item.getAsFile();
                if (!file) continue;
                const reader = new FileReader();
                reader.onload = () => {
                    exitCropMode();
                    loadImage(reader.result).catch(err => setStatus(String(err.message || err), 'err'));
                };
                reader.readAsDataURL(file);
                e.preventDefault();
                return;
            }
        }
    });
    const fileInput = document.getElementById('file-input');
    document.getElementById('file-btn').addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
        const file = fileInput.files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => {
            exitCropMode();
            loadImage(reader.result).catch(err => setStatus(String(err.message || err), 'err'));
        };
        reader.readAsDataURL(file);
        fileInput.value = '';
    });

    document.getElementById('undo-shape-btn').addEventListener('click', () => {
        rects.pop();
        selected = -1;
        updateShapeCount();
        draw();
    });
    document.getElementById('clear-shapes-btn').addEventListener('click', () => {
        rects = [];
        selected = -1;
        updateShapeCount();
        draw();
    });

    // --- SVG mask generation (matches Image Occlusion Enhanced output) ---
    const fmt = (n) => Math.round(n * 100) / 100;

    function svgRect(id, r, active) {
        const cls = active ? ' class="qshape"' : '';
        const fill = active ? '#FF7E7E' : '#FFEBA2';
        return `  <rect id="${id}"${cls} x="${fmt(r.x)}" y="${fmt(r.y)}" ` +
               `width="${fmt(r.w)}" height="${fmt(r.h)}" fill="${fill}" stroke="#2D2D2D"/>`;
    }

    function buildSvg(rectLines) {
        return `<svg xmlns="http://www.w3.org/2000/svg" width="${natW}" height="${natH}">\n` +
            ' <!-- Created with TabDeck -->\n' +
            ' <g>\n  <title>Labels</title>\n </g>\n' +
            ' <g>\n  <title>Masks</title>\n' +
            rectLines.join('\n') + (rectLines.length ? '\n' : '') +
            ' </g>\n</svg>';
    }

    // Q/A masks per note i (1-based), in the two IOE modes:
    //  ao (Hide All, Guess One): Q = all masks, tested one highlighted;
    //                            A = all masks except the tested one.
    //  oa (Hide One, Guess One): Q = only the tested mask; A = nothing.
    function masksForNote(uuid, mode, i) {
        const idOf = (n) => `${uuid}-${mode}-${n}`;
        const all = rects.map((r, idx) => ({ id: idOf(idx + 1), r, n: idx + 1 }));
        let qLines, aLines;
        if (mode === 'ao') {
            qLines = all.map(s => svgRect(s.id, s.r, s.n === i));
            aLines = all.filter(s => s.n !== i).map(s => svgRect(s.id, s.r, false));
        } else {
            qLines = all.filter(s => s.n === i).map(s => svgRect(s.id, s.r, true));
            aLines = [];
        }
        return { q: buildSvg(qLines), a: buildSvg(aLines) };
    }

    function originalMask(uuid, mode) {
        const lines = rects.map((r, idx) => svgRect(`${uuid}-${mode}-${idx + 1}`, r, false));
        return buildSvg(lines);
    }

    // Said as soon as the page knows, not after the masks are drawn.
    const NEEDS_IOE = "This editor makes cards for the Image Occlusion Enhanced note type, which your Anki doesn't have yet. In Anki: Tools → Add-ons → Get Add-ons, code 1374772155, then restart Anki and reload this page.";

    // --- create the notes ---
    async function createNotes() {
        if (!img) return setStatus('Load an image first (paste or choose a file).', 'err');
        if (rects.length === 0) return setStatus('Draw at least one mask on the image.', 'err');
        const deck = deckSelect.value;
        const model = modelSelect.value;
        if (!deck) return setStatus('Pick a deck.', 'err');
        if (!model) return setStatus(NEEDS_IOE, 'err');
        const mode = document.querySelector('input[name="io-mode"]:checked')?.value || 'ao';

        createBtn.disabled = true;
        setStatus('Creating…');
        try {
            const fieldNames = await invoke('modelFieldNames', { modelName: model });
            const core = ['ID (hidden)', 'Image', 'Question Mask', 'Answer Mask'];
            const missing = core.filter(f => !fieldNames.includes(f));
            if (missing.length) {
                throw new Error(`Note type "${model}" is missing field(s): ${missing.join(', ')}. ` +
                    'Pick the standard Image Occlusion Enhanced note type.');
            }

            const uuid = crypto.randomUUID().replace(/-/g, '');

            // 1. Store the base image.
            const mime = (imgDataUrl.match(/^data:([^;]+);/) || [])[1] || 'image/png';
            const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }[mime] || 'png';
            let imageFile = `anki-io-${uuid.slice(0, 12)}.${ext}`;
            const stored = await invoke('storeMediaFile', {
                filename: imageFile,
                data: imgDataUrl.split(',')[1],
            });
            if (typeof stored === 'string' && stored) imageFile = stored;

            // 2. Store the shared Original mask + per-note Q/A masks.
            const oFile = `${uuid}-${mode}-O.svg`;
            await invoke('storeMediaFile', { filename: oFile, data: btoa(originalMask(uuid, mode)) });

            const notes = [];
            for (let i = 1; i <= rects.length; i++) {
                const { q, a } = masksForNote(uuid, mode, i);
                const qFile = `${uuid}-${mode}-${i}-Q.svg`;
                const aFile = `${uuid}-${mode}-${i}-A.svg`;
                await invoke('storeMediaFile', { filename: qFile, data: btoa(q) });
                await invoke('storeMediaFile', { filename: aFile, data: btoa(a) });

                const fields = {
                    'ID (hidden)': `${uuid}-${mode}-${i}`,
                    'Image': `<img src="${imageFile}" />`,
                    'Question Mask': `<img src="${qFile}">`,
                    'Answer Mask': `<img src="${aFile}">`,
                };
                if (fieldNames.includes('Original Mask')) fields['Original Mask'] = `<img src="${oFile}">`;
                if (fieldNames.includes('Header')) fields['Header'] = headerInput.value.trim();
                if (fieldNames.includes('Remarks')) fields['Remarks'] = remarksInput.value.trim();
                if (fieldNames.includes('Sources') && (meta.pageUrl || meta.sourceUrl)) {
                    fields['Sources'] = meta.pageUrl || meta.sourceUrl;
                }
                if (fieldNames.includes('Footer')) fields['Footer'] = '';

                notes.push({
                    deckName: deck,
                    modelName: model,
                    fields,
                    tags: tagsInput.value.split(/\s+/).filter(Boolean),
                });
            }

            // 3. Add all notes.
            const ids = await invoke('addNotes', { notes });
            const okCount = (ids || []).filter(Boolean).length;
            if (okCount === 0) throw new Error('Anki rejected the notes (addNotes returned no ids).');

            setStatus(`Created ${okCount} card${okCount === 1 ? '' : 's'} in "${deck}".` +
                (okCount < notes.length ? `\n${notes.length - okCount} failed, check Anki.` : '') +
                '\nDraw new masks to make more, or close this tab.', 'ok');
            // The masks are spent: left in place, a second click on Create
            // would add the same cards again.
            rects = [];
            selected = -1;
            updateShapeCount();
            draw();
        } catch (e) {
            setStatus('Failed: ' + (e.message || e), 'err');
        } finally {
            createBtn.disabled = !modelSelect.value;
        }
    }
    createBtn.addEventListener('click', createNotes);

    // --- init ---
    async function init() {
        // Theme follows the popup's dark-mode setting.
        try {
            const { darkMode } = await chrome.storage.local.get('darkMode');
            const dark = darkMode !== undefined
                ? !!darkMode
                : window.matchMedia('(prefers-color-scheme: dark)').matches;
            if (dark) document.body.classList.add('dark');
        } catch (_) {}

        // Decks + IOE note types.
        try {
            const [decks, models, { selectedDeck }] = await Promise.all([
                invoke('deckNames'),
                invoke('modelNames'),
                chrome.storage.local.get('selectedDeck'),
            ]);
            deckSelect.innerHTML = '';
            decks.forEach(d => {
                const o = document.createElement('option');
                o.value = o.textContent = d;
                deckSelect.appendChild(o);
            });
            if (selectedDeck && decks.includes(selectedDeck)) deckSelect.value = selectedDeck;

            const ioeModels = models.filter(m => /image occlusion enhanced/i.test(m));
            modelSelect.innerHTML = '';
            if (ioeModels.length === 0) {
                const o = document.createElement('option');
                o.value = '';
                o.textContent = 'Image Occlusion Enhanced not installed';
                modelSelect.appendChild(o);
                createBtn.disabled = true;
                setStatus(NEEDS_IOE, 'err');
            } else {
                ioeModels.forEach(m => {
                    const o = document.createElement('option');
                    o.value = o.textContent = m;
                    modelSelect.appendChild(o);
                });
                if (ioeModels.includes('Image Occlusion Enhanced')) {
                    modelSelect.value = 'Image Occlusion Enhanced';
                }
            }
        } catch (e) {
            setStatus('Is Anki open? ' + (e.message || e), 'err');
        }

        // Image handed over by the background/popup (context menu, screenshot).
        // Lives in storage.session (transient); the storage.local read is a
        // one-release migration fallback for a payload stranded by the update.
        try {
            let { ioEditorPayload } = await chrome.storage.session.get('ioEditorPayload');
            if (!ioEditorPayload) {
                ({ ioEditorPayload } = await chrome.storage.local.get('ioEditorPayload'));
                if (ioEditorPayload) chrome.storage.local.remove('ioEditorPayload');
            } else {
                chrome.storage.session.remove('ioEditorPayload');
            }
            if (ioEditorPayload) {
                meta.pageUrl = ioEditorPayload.pageUrl || '';
                meta.sourceUrl = ioEditorPayload.sourceUrl || '';
                if (ioEditorPayload.error) {
                    loadError.textContent = 'Couldn\'t load the page image (' +
                        ioEditorPayload.error + '). Paste or choose a file instead.';
                }
                if (ioEditorPayload.dataUrl) {
                    await loadImage(ioEditorPayload.dataUrl);
                    if (ioEditorPayload.needsCrop) enterCropMode();
                }
            }
        } catch (e) {
            loadError.textContent = String(e.message || e);
        }
    }

    init();
});
