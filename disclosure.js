// disclosure.js — one-time Focus-features consent page (see ARCHITECTURE §6
// Phase 3). Sets lockdownDisclosureAcceptedAt; the background refuses to
// engage any lockdown/schedule/blacklist session until it exists.
(() => {
    const KEY = 'lockdownDisclosureAcceptedAt';
    const $ = (sel) => document.querySelector(sel);

    // file:// preview (no chrome.*): render the static pending copy only.
    if (typeof chrome === 'undefined' || !chrome.storage) {
        $('#pending').hidden = false;
        return;
    }

    function closeTab() {
        chrome.tabs.getCurrent((t) => {
            if (t) chrome.tabs.remove(t.id);
            else window.close();
        });
    }

    chrome.storage.local.get([KEY, 'darkMode'], (d) => {
        const dark = d.darkMode !== undefined
            ? !!d.darkMode
            : window.matchMedia('(prefers-color-scheme: dark)').matches;
        document.body.classList.toggle('dark-mode', dark);
        $(d[KEY] ? '#accepted' : '#pending').hidden = false;
    });

    $('#accept').addEventListener('click', async () => {
        await chrome.storage.local.set({ [KEY]: Date.now() });
        $('#pending').hidden = true;
        $('#accepted').hidden = false;
    });
    $('#not-now').addEventListener('click', closeTab);
    $('#close').addEventListener('click', closeTab);
})();
