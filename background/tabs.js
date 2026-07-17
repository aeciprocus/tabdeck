// background/tabs.js — tab messaging + readiness utilities.

export async function sendMessage(tabId, message) {
    try { await chrome.tabs.sendMessage(tabId, message); } catch (e) {}
}

export async function broadcastMessageToAllTabs(message) {
    const tabs = await chrome.tabs.query({ url: ["http://*/*", "https://*/*"] });
    for (const tab of tabs) sendMessage(tab.id, message);
}

// Resolve when a tab reaches status:'complete' (or immediately if it already
// is). Bounded to `timeoutMs` so a tab that never finishes loading doesn't
// strand the blacklist session.
export function waitForTabComplete(tabId, timeoutMs = 15000) {
    return new Promise(async (resolve) => {
        try {
            const t = await chrome.tabs.get(tabId);
            if (t.status === 'complete') return resolve(true);
        } catch (_) { return resolve(false); }

        let timer;
        const onUpdate = (id, info) => {
            if (id !== tabId) return;
            if (info.status === 'complete') {
                chrome.tabs.onUpdated.removeListener(onUpdate);
                if (timer) clearTimeout(timer);
                resolve(true);
            }
        };
        chrome.tabs.onUpdated.addListener(onUpdate);
        timer = setTimeout(() => {
            chrome.tabs.onUpdated.removeListener(onUpdate);
            resolve(false);
        }, timeoutMs);
    });
}
