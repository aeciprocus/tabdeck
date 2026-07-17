// tests/chrome-stub.mjs — minimal chrome.* stub so background modules can be
// imported (and their top-level listener registrations exercised) under Node.
// Import this BEFORE importing any background module.

function fakeEvent() {
    const listeners = [];
    return {
        addListener: (fn) => listeners.push(fn),
        removeListener: (fn) => {
            const i = listeners.indexOf(fn);
            if (i >= 0) listeners.splice(i, 1);
        },
        _listeners: listeners,
    };
}

export function installChromeStub() {
    const store = {};
    // Instrumentation counters the tests assert on.
    const calls = { storageSet: 0, alarmsCreated: [] };
    const chrome = {
        runtime: {
            onStartup: fakeEvent(),
            onInstalled: fakeEvent(),
            onMessage: fakeEvent(),
            getContexts: async () => [],
            sendMessage: () => {},
            getURL: (p) => `chrome-extension://test/${p}`,
        },
        storage: {
            local: {
                get: async (keys) => {
                    if (typeof keys === 'string') keys = [keys];
                    if (Array.isArray(keys)) {
                        return Object.fromEntries(keys.filter(k => k in store).map(k => [k, store[k]]));
                    }
                    return { ...store };
                },
                set: async (obj) => {
                    calls.storageSet++;
                    Object.assign(store, obj);
                },
            },
        },
        alarms: {
            onAlarm: fakeEvent(),
            create: (name, info) => { calls.alarmsCreated.push({ name, info }); },
            clear: async () => true,
            get: async () => undefined,
        },
        tabs: {
            onUpdated: fakeEvent(),
            onActivated: fakeEvent(),
            query: async () => [],
            get: async () => { throw new Error('no such tab'); },
            sendMessage: async () => {},
            create: async () => ({}),
            update: async () => ({}),
            captureVisibleTab: async () => 'data:image/png;base64,',
        },
        contextMenus: {
            create: () => {},
            removeAll: (cb) => cb && cb(),
            onClicked: fakeEvent(),
        },
        offscreen: {
            createDocument: async () => {},
        },
    };
    globalThis.chrome = chrome;
    return { chrome, store, calls };
}
