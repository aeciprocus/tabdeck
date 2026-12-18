// background/io-menu.js — Image Occlusion editor entry points.
// Right-click an image (or the page) → open the IO editor tab with the image
// stashed in storage. The editor page (io-editor.js) talks to AnkiConnect
// directly to store media + create the notes, mirroring how popup.js works.

const IO_MENU_IMAGE = 'anki-io-from-image';
const IO_MENU_PAGE = 'anki-io-from-page';
const ADD_MENU_SELECTION = 'anki-add-from-selection';

export function setupContextMenus() {
    if (!chrome.contextMenus) return;
    chrome.contextMenus.removeAll(() => {
        chrome.contextMenus.create({
            id: IO_MENU_IMAGE,
            title: 'Anki: Image Occlusion from this image',
            contexts: ['image'],
        });
        chrome.contextMenus.create({
            id: IO_MENU_PAGE,
            title: 'Anki: Image Occlusion from a screenshot of this page',
            contexts: ['page'],
        });
        chrome.contextMenus.create({
            id: ADD_MENU_SELECTION,
            title: 'Anki: Add note from selection',
            contexts: ['selection'],
        });
    });
}

// The handoff is transient, so it lives in chrome.storage.session (memory-only,
// 10 MB quota on Chrome ≥112) rather than storage.local — this was the sole
// reason the unlimitedStorage permission existed (ARCHITECTURE §8; the
// permission itself is dropped once the legacy card path goes away).
// Capped with headroom: an arbitrary right-clicked image can be huge, and an
// over-quota set() would otherwise throw and eat the handoff.
const PAYLOAD_BYTE_LIMIT = 8 * 1024 * 1024;

async function openIoEditor(payload) {
    if (payload.dataUrl && payload.dataUrl.length > PAYLOAD_BYTE_LIMIT) {
        try {
            payload = { ...payload, dataUrl: await shrinkDataUrl(payload.dataUrl) };
        } catch (e) {
            payload = {
                ...payload,
                dataUrl: null,
                error: 'image too large to hand over — paste or choose a file instead',
            };
        }
    }
    await chrome.storage.session.set({ ioEditorPayload: payload });
    await chrome.tabs.create({ url: chrome.runtime.getURL('io-editor.html') });
}

function blobToDataUrl(blob) {
    return new Promise(async (resolve, reject) => {
        try {
            const bytes = new Uint8Array(await blob.arrayBuffer());
            let binary = '';
            const chunk = 0x8000;
            for (let i = 0; i < bytes.length; i += chunk) {
                binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
            }
            resolve(`data:${blob.type || 'image/png'};base64,${btoa(binary)}`);
        } catch (e) { reject(e); }
    });
}

// Re-encode an oversized image as JPEG (long edge capped at 4096 px) with
// OffscreenCanvas — service workers have no DOM canvas. Throws if the result
// is still over the limit; the caller falls back to the paste/upload path.
async function shrinkDataUrl(dataUrl) {
    const blob = await (await fetch(dataUrl)).blob();
    const bmp = await createImageBitmap(blob);
    const scale = Math.min(1, 4096 / Math.max(bmp.width, bmp.height));
    const canvas = new OffscreenCanvas(
        Math.max(1, Math.round(bmp.width * scale)),
        Math.max(1, Math.round(bmp.height * scale)),
    );
    canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const out = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
    const shrunk = await blobToDataUrl(out);
    if (shrunk.length > PAYLOAD_BYTE_LIMIT) throw new Error('image still too large after re-encode');
    return shrunk;
}

// Fetch an image URL in the worker (host_permissions cover it) and return a
// data: URL — the editor canvas needs same-origin-safe pixels.
async function fetchImageAsDataUrl(url) {
    if (url.startsWith('data:')) return url;
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`HTTP ${resp.status} fetching image`);
    return blobToDataUrl(await resp.blob());
}

// Hand the selected text to the Create tab, then open the popup on it. Older
// Chrome can't open the action popup from here, so fall back to a window.
async function openCreateWithSelection(text) {
    await chrome.storage.session.set({ createHandoff: { text, createdAt: Date.now() } });
    try {
        await chrome.action.openPopup();
    } catch (e) {
        await chrome.windows.create({
            url: chrome.runtime.getURL('popup.html#create'),
            type: 'popup', width: 440, height: 640,
        });
    }
}

export async function handleIoMenuClick(info, tab) {
    if (info.menuItemId === ADD_MENU_SELECTION) {
        const text = (info.selectionText || '').trim();
        if (text) await openCreateWithSelection(text).catch(e => console.error('ADD-MENU:', e));
        return;
    }
    try {
        if (info.menuItemId === IO_MENU_IMAGE && info.srcUrl) {
            const dataUrl = await fetchImageAsDataUrl(info.srcUrl);
            await openIoEditor({
                dataUrl,
                sourceUrl: info.srcUrl,
                pageUrl: tab?.url || '',
                needsCrop: false,
                createdAt: Date.now(),
            });
        } else if (info.menuItemId === IO_MENU_PAGE && tab) {
            const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
            await openIoEditor({
                dataUrl,
                sourceUrl: '',
                pageUrl: tab?.url || '',
                needsCrop: true,
                createdAt: Date.now(),
            });
        }
    } catch (e) {
        console.error('IO-MENU: editor open failed:', e);
        // Open the editor anyway with an error note — it offers paste/upload
        // as a fallback, which beats silently doing nothing.
        await openIoEditor({
            dataUrl: null,
            error: String(e?.message || e),
            pageUrl: tab?.url || '',
            createdAt: Date.now(),
        });
    }
}
