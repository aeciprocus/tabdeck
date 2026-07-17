// background/io-menu.js — Image Occlusion editor entry points.
// Right-click an image (or the page) → open the IO editor tab with the image
// stashed in storage. The editor page (io-editor.js) talks to AnkiConnect
// directly to store media + create the notes, mirroring how popup.js works.

const IO_MENU_IMAGE = 'anki-io-from-image';
const IO_MENU_PAGE = 'anki-io-from-page';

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
    });
}

async function openIoEditor(payload) {
    await chrome.storage.local.set({ ioEditorPayload: payload });
    await chrome.tabs.create({ url: chrome.runtime.getURL('io-editor.html') });
}

// Fetch an image URL in the worker (host_permissions cover it) and return a
// data: URL — the editor canvas needs same-origin-safe pixels.
async function fetchImageAsDataUrl(url) {
    if (url.startsWith('data:')) return url;
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`HTTP ${resp.status} fetching image`);
    const blob = await resp.blob();
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return `data:${blob.type || 'image/png'};base64,${btoa(binary)}`;
}

export async function handleIoMenuClick(info, tab) {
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
