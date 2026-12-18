// setup.js — first-run wizard + connection doctor for setup.html.
// State machine and copy per ONBOARDING_IMPLEMENTATION_GUIDE.md §2/§3.
(() => {
    const $ = (sel) => document.querySelector(sel);

    // Opened outside the extension (e.g. file:// preview): no chrome.* APIs.
    // Render the static welcome screen and do nothing else.
    if (typeof chrome === 'undefined' || !chrome.storage) {
        $('[data-screen="welcome"]').hidden = false;
        return;
    }

    const SCREEN_FOR_STATE = {
        UNREACHABLE: 'unreachable',
        TIMEOUT: 'timeout',
        ORIGIN_BLOCKED: 'origin-blocked',
        APIKEY_REQUIRED: 'apikey',
        PERMISSION_DENIED: 'permission-denied',
        FOREIGN_SERVICE: 'foreign',
        OLD_ANKICONNECT: 'old-version',
        PROFILE_NOT_OPEN: 'profile',
        CONNECTED: 'done',
    };
    // macOS-only troubleshooting line on the "isn't answering" screen.
    if (/Mac/i.test(navigator.platform || navigator.userAgent || '')) {
        const nap = document.getElementById('mac-app-nap');
        if (nap) nap.hidden = false;
    }

    // Screens that keep the 2 s auto-advance loop running. The click-driven
    // screens (origin-blocked / apikey / permission-denied) do NOT poll: a
    // probe storm behind Anki's modal permission dialog would queue up on the
    // single-threaded server, and those screens wait on the user anyway.
    const POLLING_SCREENS = new Set(['checking', 'unreachable', 'timeout', 'profile', 'foreign', 'old-version']);
    const ADVANCED_SCREENS = new Set(['unreachable', 'timeout', 'apikey', 'foreign']);

    let pollTimer = null;
    let requesting = false;   // a requestPermission fetch is in flight
    let reqGen = 0;           // bumping this orphans a pending requestPermission
    let currentScreen = null;

    async function fillBindings() {
        const { port } = await AnkiClient.getConfig();
        document.querySelectorAll('[data-bind="port"]').forEach(el => { el.textContent = port; });
        document.querySelectorAll('[data-bind="origin"]').forEach(el => {
            el.textContent = 'chrome-extension://' + chrome.runtime.id;
        });
        const pre = $('#manual-json');
        if (pre) {
            pre.textContent =
`"webCorsOriginList": [
    "http://localhost",
    "chrome-extension://${chrome.runtime.id}"
]`;
        }
        const portInput = $('#advanced-port');
        if (portInput && document.activeElement !== portInput) {
            const { ankiConnectPort } = await chrome.storage.local.get('ankiConnectPort');
            portInput.value = Number.isInteger(ankiConnectPort) ? ankiConnectPort : '';
        }
    }

    function startPolling() {
        if (!pollTimer) pollTimer = setInterval(tick, 2000);
    }
    function stopPolling() {
        clearInterval(pollTimer);
        pollTimer = null;
    }

    function show(screen, detail = {}) {
        currentScreen = screen;
        document.querySelectorAll('main > section').forEach(sec => {
            sec.hidden = sec.dataset.screen !== screen;
        });
        if (screen === 'origin-blocked') {
            $('#ob-intro').hidden = !!detail.waiting;
            $('#waiting-dialog').hidden = !detail.waiting;
        }
        if (screen === 'permission-denied') {
            $('#denied-instant').hidden = !detail.instant;
            $('#denied-slow').hidden = !!detail.instant;
        }
        const adv = $('#advanced');
        adv.hidden = !ADVANCED_SCREENS.has(screen);
        if (screen === 'foreign') { adv.hidden = false; adv.open = true; }
        fillBindings();
        if (POLLING_SCREENS.has(screen) && !document.hidden) startPolling();
        else stopPolling();
    }

    async function renderDone(state) {
        stopPolling();
        const { port } = await AnkiClient.getConfig();
        show('done');
        $('#done-version').textContent =
            `AnkiConnect v${state.ankiConnectVersion ?? 6} is responding on port ${port}.`;
        try {
            const decks = await AnkiClient.invoke('deckNames');
            const sel = $('#deck-picker');
            sel.innerHTML = '';
            decks.forEach(name => {
                const o = document.createElement('option');
                o.value = o.textContent = name;
                sel.appendChild(o);
            });
            const { selectedDeck } = await chrome.storage.local.get('selectedDeck');
            if (selectedDeck && decks.includes(selectedDeck)) sel.value = selectedDeck;
            else if (decks.length) await chrome.storage.local.set({ selectedDeck: sel.value });
            sel.onchange = () => chrome.storage.local.set({ selectedDeck: sel.value });
        } catch (e) {
            // Connection regressed between probes; the next user action re-diagnoses.
        }
    }

    function route(state) {
        const screen = SCREEN_FOR_STATE[state.state] || 'unreachable';
        if (screen === 'done') {
            if (currentScreen !== 'done') renderDone(state);
            return;
        }
        if (screen === currentScreen) return;   // no re-render churn on waiting screens
        show(screen, state);
    }

    async function tick() {
        if (requesting) return;                  // never probe behind Anki's open dialog
        const state = await AnkiClient.diagnose();
        if (requesting) return;
        route(state);
    }

    // --- Request access (the ONLY requestPermission trigger; user gesture) ---
    async function doRequestAccess() {
        const gen = ++reqGen;
        requesting = true;
        stopPolling();
        show('origin-blocked', { waiting: true });
        let result = null;
        let err = null;
        try {
            result = await AnkiClient.requestPermission();
        } catch (e) {
            err = e;
        }
        if (gen !== reqGen) return;              // cancelled; a newer flow owns the UI
        requesting = false;
        if (err) {
            if (err.kind === 'api-error' && err.apiError === 'unsupported action') show('old-version');
            else if (err.kind === 'timeout') show('timeout');
            else tick();
            return;
        }
        if (result.permission === 'granted' && result.requireApiKey) {
            show('apikey');
        } else if (result.permission === 'granted') {
            show('checking');
            tick();
        } else {
            // Instant denial = ignoreOriginList (no human could answer that fast);
            // a slow one means somebody clicked No, which is retryable.
            show('permission-denied', { instant: result.elapsedMs < 1000 });
        }
    }
    $('#request-access').addEventListener('click', doRequestAccess);
    $('#denied-retry-instant').addEventListener('click', doRequestAccess);
    $('#denied-retry-slow').addEventListener('click', doRequestAccess);

    $('#cancel-request').addEventListener('click', (e) => {
        e.preventDefault();
        reqGen++;                                // orphan the pending fetch
        requesting = false;
        // Anki's dialog stays open until answered over there; we just stop waiting.
        show('origin-blocked', {});
    });

    // --- API key ---
    $('#apikey-save').addEventListener('click', async () => {
        const v = $('#apikey-input').value.trim();
        if (v) await chrome.storage.local.set({ ankiApiKey: v });
        else await chrome.storage.local.remove('ankiApiKey');
        $('#apikey-error').hidden = true;
        const state = await AnkiClient.diagnose();
        if (state.state === 'APIKEY_REQUIRED') {
            show('apikey');
            $('#apikey-error').hidden = false;
        } else {
            route(state);
        }
    });

    // --- Advanced: custom port (extension side applies instantly) ---
    $('#advanced-port').addEventListener('change', async () => {
        const v = parseInt($('#advanced-port').value, 10);
        if (Number.isInteger(v) && v > 0 && v <= 65535) {
            await chrome.storage.local.set({ ankiConnectPort: v });
        } else {
            $('#advanced-port').value = '';
            $('#advanced-port').placeholder = 'Enter 1–65535 (default 8765)';
            await chrome.storage.local.remove('ankiConnectPort');
        }
        show('checking');
        tick();
    });

    // --- Copy the add-on code ---
    $('#copy-code-btn').addEventListener('click', async () => {
        try {
            await navigator.clipboard.writeText('2055492159');
            $('#copy-code-btn').textContent = 'Copied';
            setTimeout(() => { $('#copy-code-btn').textContent = 'Copy'; }, 1500);
        } catch (e) { /* clipboard unavailable; the code is visible to type */ }
    });

    // --- Finish ---
    $('#finish').addEventListener('click', async () => {
        await chrome.storage.local.set({ setupCompletedAt: Date.now() });
        chrome.tabs.getCurrent(t => {
            if (t) chrome.tabs.remove(t.id);
            else window.close();
        });
    });

    // Don't burn probes while the tab is hidden.
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) stopPolling();
        else if (POLLING_SCREENS.has(currentScreen)) { startPolling(); tick(); }
    });

    // --- Theme: follow the popup's darkMode setting, else the OS ---
    chrome.storage.local.get('darkMode', ({ darkMode }) => {
        const dark = darkMode !== undefined
            ? !!darkMode
            : window.matchMedia('(prefers-color-scheme: dark)').matches;
        document.body.classList.toggle('dark-mode', dark);
    });

    // --- Entry: #diagnose (from popup/Help) skips the welcome screen ---
    $('#get-started').addEventListener('click', () => { show('checking'); tick(); });
    if (location.hash === '#diagnose') {
        show('checking');
        tick();
    } else {
        show('welcome');
    }
})();
