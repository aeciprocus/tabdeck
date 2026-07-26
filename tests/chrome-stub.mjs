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
    const sessionStore = {};
    // Instrumentation counters the tests assert on.
    const calls = { storageSet: 0, alarmsCreated: [], alarmsCleared: [], badge: [] };
    const chrome = {
        runtime: {
            onStartup: fakeEvent(),
            onInstalled: fakeEvent(),
            onMessage: fakeEvent(),
            onConnect: fakeEvent(),
            getContexts: async () => [],
            sendMessage: () => {},
            getURL: (p) => `chrome-extension://test/${p}`,
            getManifest: () => ({ version: '2.5' }),
        },
        commands: {
            onCommand: fakeEvent(),
        },
        storage: {
            onChanged: fakeEvent(),
            session: {
                get: async (keys) => {
                    if (typeof keys === 'string') keys = [keys];
                    return Object.fromEntries(keys.filter(k => k in sessionStore).map(k => [k, sessionStore[k]]));
                },
                set: async (obj) => { Object.assign(sessionStore, obj); },
                remove: async (key) => {
                    for (const k of (Array.isArray(key) ? key : [key])) delete sessionStore[k];
                },
            },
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
                remove: async (key) => {
                    for (const k of (Array.isArray(key) ? key : [key])) delete store[k];
                },
            },
        },
        alarms: {
            onAlarm: fakeEvent(),
            create: (name, info) => { calls.alarmsCreated.push({ name, info }); },
            clear: async (name) => { calls.alarmsCleared.push(name); return true; },
            get: async () => undefined,
            getAll: async () => calls.alarmsCreated.map(a => ({ name: a.name })),
        },
        action: {
            setBadgeText: async (v) => { calls.badge.push(['text', v.text]); },
            setBadgeBackgroundColor: async (v) => { calls.badge.push(['color', v.color]); },
            setTitle: async (v) => { calls.badge.push(['title', v.title]); },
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
    return { chrome, store, sessionStore, calls };
}
