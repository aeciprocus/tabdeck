document.addEventListener('DOMContentLoaded', () => {
    // --- DOM Elements ---
    const tabs = {
        passive: document.getElementById('nav-passive'),
        lockdown: document.getElementById('nav-lockdown'),
        calendar: document.getElementById('nav-calendar'),
        add: document.getElementById('nav-add'),
        settings: document.getElementById('nav-settings'),
        help: document.getElementById('nav-help')
    };
    const panels = {
        passive: document.getElementById('tab-passive'),
        lockdown: document.getElementById('tab-lockdown'),
        calendar: document.getElementById('tab-calendar'),
        add: document.getElementById('tab-add'),
        settings: document.getElementById('tab-settings'),
        help: document.getElementById('tab-help')
    };

    const deckSelector = document.getElementById('deck-selector');
    const deckDueCount = document.getElementById('deck-due-count');
    const timerMinutes = document.getElementById('timer-minutes');
    const timerSeconds = document.getElementById('timer-seconds');
    const startPassiveBtn = document.getElementById('start-passive-btn');
    const stopTimerBtn = document.getElementById('stop-timer-btn');
    const showCardNowBtn = document.getElementById('show-card-now-btn');

    const lockdownMinutes = document.getElementById('lockdown-minutes');
    const lockdownSeconds = document.getElementById('lockdown-seconds');
    const cardsPerLockdown = document.getElementById('cards-per-lockdown');
    const startLockdownBtn = document.getElementById('start-lockdown-btn');
    const stopLockdownBtn = document.getElementById('stop-lockdown-btn');
    const emergencyUnlockBtn = document.getElementById('emergency-unlock-btn');
    const lockdownStatusPanel = document.getElementById('lockdown-status-panel');
    const lockdownProgressText = document.getElementById('lockdown-progress-text');
    const lockdownProgressBar = document.getElementById('lockdown-progress-bar');
    
    // Checkboxes
    const alwaysOnCheckbox = document.getElementById('always-on-checkbox');
    const autoResumeCheckbox = document.getElementById('auto-resume-checkbox'); // NEW
    const autoResumeDelay = document.getElementById('auto-resume-delay');       // NEW
    const whitelistInput = document.getElementById('whitelist-input');
    const blacklistInput = document.getElementById('blacklist-input');
    const modelSelector = document.getElementById('model-selector');
    const fieldsContainer = document.getElementById('fields-container');
    const addBtn = document.getElementById('add-btn');
    const tagsInput = document.getElementById('tags-input');

    const statusDot = document.getElementById('status-dot');
    const statusText = document.getElementById('status-text');
    const dailyStatsEl = document.getElementById('daily-stats');
    const syncBtn = document.getElementById('sync-btn');
    const themeToggle = document.getElementById('theme-toggle');

    let activeEditor = null;
    let statusInterval = null;
    let isSessionActive = false;
    // Set while we've asked the background to reconcile a stranded Focus state
    // (timer "running" but no session and no pending alarm), so we nudge once per
    // gap instead of every tick. Cleared as soon as a real alarm/session appears.
    let scheduleNudged = false;

    // Is the current 30-min slot a "blocking" cell in the saved focus schedule?
    function isBlackNow(schedule) {
        if (!Array.isArray(schedule) || schedule.length !== 7) return false;
        const now = new Date();
        const slot = now.getHours() * 2 + (now.getMinutes() >= 30 ? 1 : 0);
        const day = schedule[now.getDay()];
        return !!(day && day[slot]);
    }

    // --- Theme Logic ---
    function applyTheme(isDark) {
        if (isDark) {
            document.body.classList.add('dark-mode');
            themeToggle.textContent = '☀'; // Switch icon to Sun
        } else {
            document.body.classList.remove('dark-mode');
            themeToggle.textContent = '☾'; // Switch icon to Moon
        }
    }

    // Toggle Listener
    themeToggle.addEventListener('click', () => {
        const isDark = !document.body.classList.contains('dark-mode');
        applyTheme(isDark);
        chrome.storage.local.set({ darkMode: isDark });
    });

    // --- Navigation Logic ---
    function switchTab(tabName) {
        Object.values(tabs).forEach(t => t.classList.remove('active'));
        tabs[tabName].classList.add('active');
        Object.values(panels).forEach(p => p.classList.remove('active'));
        panels[tabName].classList.add('active');
    }

    Object.keys(tabs).forEach(key => {
        tabs[key].addEventListener('click', () => switchTab(key));
        tabs[key].addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); switchTab(key); }
        });
    });

    // Refresh the "N due" caption under the deck selector for the given deck.
    // Caption under the deck selector. Uses the same queue counts as the
    // footer (new + learning + review, daily limits applied) — an "is:due"
    // search would leave new cards out and say "0 due" for a fresh deck.
    async function refreshDueCount(deckName) {
        if (!deckDueCount) return;
        const stats = deckName ? deckStatsByName[deckName] : null;
        if (!stats) { deckDueCount.textContent = ''; return; }
        const total = (stats.new_count || 0) + (stats.learn_count || 0) + (stats.review_count || 0);
        deckDueCount.textContent = total === 0 ? 'Nothing to study right now'
            : total === 1 ? '1 card to study' : `${total} cards to study`;
    }

    // --- AnkiConnect Helper (thin wrapper over the shared AnkiClient) ---
    async function invokeAnkiConnect(action, params = {}) {
        try {
            const result = await AnkiClient.invoke(action, params);
            AnkiClient.noteResult(true);
            if (connectionIssue) setConnectionIssue({ state: 'CONNECTED', checkedAt: Date.now() });
            return result;
        } catch (error) {
            console.error('AnkiConnect Error:', error);
            const state = AnkiClient.classifyError(error);
            if (state) {
                // Connection-class failure (transport / origin / API key): own the
                // footer. Action-level errors (state === null, e.g. a duplicate
                // note) are the caller's business and must NOT claim Anki is closed.
                AnkiClient.noteResult(false, error);
                setConnectionIssue({ state, checkedAt: Date.now() });
            }
            return null;
        }
    }

    // --- Connection state (footer + Help tab) ---
    const CONNECTION_LABELS = {
        UNREACHABLE:       "Anki isn't running · Fix ›",
        TIMEOUT:           "Anki is busy · Help ›",
        ORIGIN_BLOCKED:    "Connect to Anki ›",
        PERMISSION_DENIED: "Access declined · Fix ›",
        APIKEY_REQUIRED:   "API key needed ›",
        PROFILE_NOT_OPEN:  "Open a profile in Anki",
        FOREIGN_SERVICE:   "Port conflict · Fix ›",
        OLD_ANKICONNECT:   "Update AnkiConnect ›",
    };
    const HELP_CONN_TEXT = {
        UNREACHABLE:       "Anki isn't running (or AnkiConnect isn't installed)",
        TIMEOUT:           "Anki is busy or showing a dialog",
        ORIGIN_BLOCKED:    "AnkiConnect hasn't allowed this extension yet",
        PERMISSION_DENIED: "Access was declined in Anki",
        APIKEY_REQUIRED:   "AnkiConnect requires an API key (see Settings)",
        PROFILE_NOT_OPEN:  "Anki is open, but no profile is loaded",
        FOREIGN_SERVICE:   "Something else is using AnkiConnect's port (check AnkiConnect's Configuration)",
        OLD_ANKICONNECT:   "The AnkiConnect add-on needs an update",
    };
    let connectionIssue = null; // diagnosed state object while a connection problem exists

    function openSetupPage() {
        chrome.tabs.create({ url: chrome.runtime.getURL('setup.html#diagnose') });
    }

    function setConnectionIssue(stateObj) {
        connectionIssue = (stateObj && stateObj.state && stateObj.state !== 'CONNECTED') ? stateObj : null;
        const clickable = !!connectionIssue;
        [statusDot, statusText].forEach(el => {
            el.style.cursor = clickable ? 'pointer' : '';
        });
        renderHelpConnRow(stateObj);
        updateStatusTick(); // repaint the footer now instead of waiting for the next tick
    }

    [statusDot, statusText].forEach(el => el.addEventListener('click', () => {
        if (connectionIssue) openSetupPage();
    }));

    function renderHelpConnRow(freshState) {
        const dot = document.getElementById('help-conn-dot');
        const text = document.getElementById('help-conn-text');
        const age = document.getElementById('help-conn-age');
        if (!dot || !text) return;
        const paint = (st) => {
            if (!st || !st.state) {
                dot.style.background = '#ccc';
                text.textContent = 'Not checked yet';
                age.textContent = '';
                return;
            }
            const ok = st.state === 'CONNECTED';
            dot.style.background = ok ? '#22c55e' : (st.state === 'PROFILE_NOT_OPEN' ? '#e0ac00' : '#ef4444');
            text.textContent = ok
                ? `Connected: AnkiConnect v${st.ankiConnectVersion ?? 6}`
                : (HELP_CONN_TEXT[st.state] || st.state);
            age.textContent = st.checkedAt
                ? `· checked ${Math.max(0, Math.round((Date.now() - st.checkedAt) / 1000))}s ago` : '';
        };
        if (freshState && freshState.state) paint(freshState);
        else chrome.storage.local.get('ankiState').then(({ ankiState }) => paint(ankiState));
    }

    // Cache of getDeckStats result keyed by deck name, used to repaint the
    // footer count pills when the user switches decks without re-querying
    // AnkiConnect every time.
    let deckStatsByName = {};

    function setFooterCounts(stats) {
        const fNew = document.getElementById('footer-new');
        const fLearn = document.getElementById('footer-learn');
        const fReview = document.getElementById('footer-review');
        if (!fNew || !fLearn || !fReview) return;
        if (!stats) {
            fNew.textContent = '·';
            fLearn.textContent = '·';
            fReview.textContent = '·';
            return;
        }
        fNew.textContent = stats.new_count ?? 0;
        fLearn.textContent = stats.learn_count ?? 0;
        fReview.textContent = stats.review_count ?? 0;
    }

    function refreshFooterCountsForSelectedDeck() {
        const name = deckSelector.value;
        setFooterCounts(deckStatsByName[name]);
    }

    // Takes the raw getDeckStats response and the list of deck names, rolls
    // sub-deck counts up into parents (Anki's getDeckStats returns *direct*
    // counts, so a parent like "Studies" whose cards live under
    // "Studies::Physics" would otherwise show 0/0/0), caches the result,
    // updates the dropdown text, and repaints the footer.
    function applyDeckStats(rawStats, deckNames) {
        const directByName = {};
        if (rawStats) {
            Object.values(rawStats).forEach(s => {
                if (s?.name) directByName[s.name] = s;
            });
        }

        deckStatsByName = {};
        for (const name of deckNames) {
            let n = 0, l = 0, r = 0;
            const direct = directByName[name];
            if (direct) {
                n += direct.new_count ?? 0;
                l += direct.learn_count ?? 0;
                r += direct.review_count ?? 0;
            }
            const prefix = name + '::';
            for (const other of deckNames) {
                if (other === name) continue;
                if (!other.startsWith(prefix)) continue;
                const sub = directByName[other];
                if (!sub) continue;
                n += sub.new_count ?? 0;
                l += sub.learn_count ?? 0;
                r += sub.review_count ?? 0;
            }
            deckStatsByName[name] = { name, new_count: n, learn_count: l, review_count: r };
        }

        Array.from(deckSelector.options).forEach(opt => {
            const s = deckStatsByName[opt.dataset.deckName];
            if (!s) return;
            opt.textContent = `${s.name}  ·  ${s.new_count}·${s.learn_count}·${s.review_count}`;
            opt.title = `${s.new_count} new · ${s.learn_count} learning · ${s.review_count} review`;
        });

        refreshFooterCountsForSelectedDeck();
        refreshDueCount(deckSelector.value);
    }

    // getDeckStats for every deck in one call. Anki hides an empty "Default"
    // deck, and some AnkiConnect builds then fail the whole batch for it — so
    // on an API-level error, ask once more without it.
    async function fetchDeckStats(names) {
        try {
            return await AnkiClient.invoke('getDeckStats', { decks: names });
        } catch (error) {
            if (AnkiClient.classifyError(error) || !names.includes('Default')) return {};
            try {
                return await AnkiClient.invoke('getDeckStats',
                    { decks: names.filter(n => n !== 'Default') });
            } catch (_) { return {}; }
        }
    }

    // Build the deck dropdown with per-deck queue counts pulled from
    // AnkiConnect's getDeckStats, with sub-deck counts rolled into parents.
    async function populateDeckPicker() {
        const deckNames = await invokeAnkiConnect('deckNames');
        if (!deckNames) return;
        deckSelector.innerHTML = '';
        deckNames.forEach(name => {
            const opt = document.createElement('option');
            opt.value = name;
            opt.textContent = name;
            opt.dataset.deckName = name;
            deckSelector.appendChild(opt);
        });

        // Restore the saved deck before anything slow: until this runs the
        // selector sits on its first option, and Start would save that.
        const saved = await chrome.storage.local.get('selectedDeck');
        if (saved.selectedDeck && deckNames.includes(saved.selectedDeck)) {
            deckSelector.value = saved.selectedDeck;
        }

        // Create tab has its own deck target (defaults to the review deck).
        const createDeckSelector = document.getElementById('create-deck-selector');
        if (createDeckSelector) {
            createDeckSelector.innerHTML = '';
            deckNames.forEach(name => {
                const opt = document.createElement('option');
                opt.value = opt.textContent = name;
                createDeckSelector.appendChild(opt);
            });
            const { createDeck, selectedDeck } = await chrome.storage.local.get(['createDeck', 'selectedDeck']);
            if (createDeck && deckNames.includes(createDeck)) createDeckSelector.value = createDeck;
            else if (selectedDeck && deckNames.includes(selectedDeck)) createDeckSelector.value = selectedDeck;
            createDeckSelector.onchange = () =>
                chrome.storage.local.set({ createDeck: createDeckSelector.value });
        }

        // Counts are decoration — don't hold the rest of the popup up for them.
        fetchDeckStats(deckNames).then(stats => applyDeckStats(stats, deckNames));
    }

    // --- Initialization ---
    async function initialize() {
        await populateDeckPicker();

        const modelNames = await invokeAnkiConnect('modelNames');
        if (modelNames) {
            modelSelector.innerHTML = '<option value="">Select Note Type</option>';
            modelNames.forEach(name => {
                const opt = document.createElement('option');
                opt.value = name;
                opt.textContent = name;
                modelSelector.appendChild(opt);
            });
        }

        const data = await chrome.storage.local.get([
            'selectedDeck', 'timerMinutes', 'timerSeconds', 'isTimerRunning',
            'lockdownEnabled', 'lockdownTimerMinutes', 'lockdownTimerSeconds',
            'cardsPerLockdown', 'lockdownActive', 'lockdownCardsCompleted',
            'lockdownTotalCards', 'alwaysOnLockdown',
            'autoResumeLockdown', 'autoResumeDelay', // NEW
            'dailyStats',
            'lockdownWhitelist', 'blacklistEntries'
        ]);

        // Initialize Theme
        chrome.storage.local.get(['darkMode'], (data) => {
            applyTheme(data.darkMode);
        });

        // Paint today's finished-card count into the footer badge. Recompute
        // the logical day here so a stale stored date shows 0 rather than
        // yesterday's total before the first review of the new day.
        if (data.dailyStats) {
            // Check if we need to visually reset for the user immediately
            // (in case they opened popup at 4:01 AM but haven't reviewed yet)
            const now = new Date();
            const logicalDate = new Date(now.getTime() - 4 * 60 * 60 * 1000).toDateString();
            const count = (data.dailyStats.date === logicalDate) ? data.dailyStats.count : 0;
            dailyStatsEl.textContent = `${count} today`;
        } else {
            dailyStatsEl.textContent = '0 today';
        }

        if (data.selectedDeck) deckSelector.value = data.selectedDeck;
        refreshDueCount(deckSelector.value);
        // Setting deckSelector.value doesn't fire a change event, so we have
        // to repaint the footer counts manually for the restored deck.
        refreshFooterCountsForSelectedDeck();
        if (data.timerMinutes !== undefined) timerMinutes.value = data.timerMinutes;
        if (data.timerSeconds !== undefined) timerSeconds.value = data.timerSeconds;
        if (data.lockdownTimerMinutes !== undefined) lockdownMinutes.value = data.lockdownTimerMinutes;
        if (data.lockdownTimerSeconds !== undefined) lockdownSeconds.value = data.lockdownTimerSeconds;
        if (data.cardsPerLockdown !== undefined) cardsPerLockdown.value = data.cardsPerLockdown;
        
        // Load checkbox states
        if (data.alwaysOnLockdown !== undefined) alwaysOnCheckbox.checked = data.alwaysOnLockdown;
        if (data.autoResumeLockdown !== undefined) autoResumeCheckbox.checked = data.autoResumeLockdown; // NEW
        if (data.autoResumeDelay !== undefined) autoResumeDelay.value = data.autoResumeDelay; // NEW
        if (whitelistInput && Array.isArray(data.lockdownWhitelist)) {
            whitelistInput.value = data.lockdownWhitelist.join('\n');
        }
        if (blacklistInput && Array.isArray(data.blacklistEntries)) {
            blacklistInput.value = blacklistToText(data.blacklistEntries);
        }
        updateUIState(data.isTimerRunning, data.lockdownEnabled);
        
        if (data.lockdownActive) {
            updateLockdownProgress(data.lockdownCardsCompleted || 0, data.lockdownTotalCards || 10);
        }

        // Start the live timer immediately
        startLiveStatusUpdates();
    }

    // --- Core Functions ---

    function updateUIState(isRunning, isLockdownMode) {
        isSessionActive = isRunning;
        statusDot.className = isRunning ? 'status-dot running' : 'status-dot';

        if (isRunning) {
            statusText.textContent = isLockdownMode ? "Focus Mode" : "Passive Mode";
            timerMinutes.disabled = true;
            timerSeconds.disabled = true;

            if (isLockdownMode) {
                // LOCKDOWN IS RUNNING
                startLockdownBtn.style.display = 'none';
                stopLockdownBtn.style.display = 'block';
                lockdownStatusPanel.style.display = 'block';

                // Allow switching TO Passive
                startPassiveBtn.style.display = 'block'; 
                startPassiveBtn.disabled = false;       
                stopTimerBtn.style.display = 'none';     
            } else {
                // PASSIVE IS RUNNING
                startPassiveBtn.style.display = 'none';
                stopTimerBtn.style.display = 'block';
                lockdownStatusPanel.style.display = 'none';

                // Allow switching TO Lockdown
                startLockdownBtn.style.display = 'block'; 
                startLockdownBtn.disabled = false;        
                stopLockdownBtn.style.display = 'none';   
            }
        } else {
            // IDLE STATE (Keep existing logic)
            statusText.textContent = "Idle";
            deckSelector.disabled = false;
            timerMinutes.disabled = false;
            timerSeconds.disabled = false;

            startPassiveBtn.style.display = 'block';
            stopTimerBtn.style.display = 'none';
            startPassiveBtn.disabled = false;

            startLockdownBtn.style.display = 'block';
            stopLockdownBtn.style.display = 'none';
            startLockdownBtn.disabled = false;
            lockdownStatusPanel.style.display = 'none';
        }
    }

    function updateLockdownProgress(completed, total) {
        lockdownProgressText.textContent = `${completed}/${total}`;
        const pct = total > 0 ? (completed / total) * 100 : 0;
        lockdownProgressBar.style.width = `${pct}%`;
    }

    async function startTimer(mode) {
        const isLockdown = mode === 'lockdown';
        const selectedDeck = deckSelector.value;

        // Focus needs the one-time disclosure first (opens disclosure.html and
        // bails until it's been accepted). Passive mode is never gated.
        if (isLockdown && !(await ensureFocusDisclosure())) return;

        // Validate the lockdown length BEFORE any side effects. Doing it later
        // (the old order) meant a too-short timer had already saved settings and
        // broadcast DISABLE_LOCKDOWN to every tab before bailing, leaving storage
        // and the popup UI out of sync with what was actually running. Parse
        // NaN-safe too: parseInt('') is NaN and `NaN < 60` is false, so an empty
        // field used to slip through this guard entirely.
        if (isLockdown) {
            const totalSec = (parseInt(lockdownMinutes.value, 10) || 0) * 60
                           + (parseInt(lockdownSeconds.value, 10) || 0);
            if (totalSec < 60) {
                lockdownMinutes.setCustomValidity('The interval must be at least 1 minute.');
                lockdownMinutes.reportValidity();
                lockdownMinutes.addEventListener('input',
                    () => lockdownMinutes.setCustomValidity(''), { once: true });
                return;
            }
        }

        // 1. Force cleanup of any visual overlays (in case we are switching FROM Focus mode)
        const tabs = await chrome.tabs.query({});
        tabs.forEach(t => chrome.tabs.sendMessage(t.id, { type: 'DISABLE_LOCKDOWN' }).catch(()=>{}));

        // 2. Save settings. (Session flags like lockdownActive are background-
        // owned now — the START_TIMER handler resets them before starting.)
        await chrome.storage.local.set({
            selectedDeck: selectedDeck,
            timerMinutes: timerMinutes.value,
            timerSeconds: timerSeconds.value,
            lockdownEnabled: isLockdown,
            lockdownTimerMinutes: lockdownMinutes.value,
            lockdownTimerSeconds: lockdownSeconds.value,
            cardsPerLockdown: cardsPerLockdown.value,
            autoResumeLockdown: autoResumeCheckbox.checked,
            autoResumeDelay: autoResumeDelay.value
        });

        // 3. Send Start Command (This effectively restarts the timer with new settings)
        chrome.runtime.sendMessage({ type: 'START_TIMER' });
        
        // 4. Update UI immediately to prevent flickering
        updateUIState(true, isLockdown);
        startLiveStatusUpdates(); 
    }

    function stopTimer() {
        chrome.runtime.sendMessage({ type: 'STOP_TIMER' });
        updateUIState(false, false);
        // Important: Re-trigger status update so the "Resuming..." text appears instantly if applicable
        setTimeout(startLiveStatusUpdates, 200);
    }

    // --- LIVE COUNTDOWN LOGIC ---
    function startLiveStatusUpdates() {
        if (statusInterval) clearInterval(statusInterval);
        updateStatusTick(); // Run once immediately
        statusInterval = setInterval(updateStatusTick, 1000);
    }

    async function updateStatusTick() {
        const { isTimerRunning, lockdownActive, lockdownDebt, focusSchedule, scheduleEmergencyUntil } =
            await chrome.storage.local.get(['isTimerRunning', 'lockdownActive', 'lockdownDebt', 'focusSchedule', 'scheduleEmergencyUntil']);

        // Reflect outstanding skip-debt on the Emergency Unlock button: it's
        // disabled until the penalty session is completed.
        if (emergencyUnlockBtn) {
            emergencyUnlockBtn.disabled = !!lockdownDebt;
            emergencyUnlockBtn.style.opacity = lockdownDebt ? '0.5' : '';
            emergencyUnlockBtn.style.cursor = lockdownDebt ? 'not-allowed' : '';
            emergencyUnlockBtn.title = lockdownDebt
                ? "Locked: finish your 2× penalty session to earn back the skip"
                : "";
        }

        // While a locked schedule is forcing a block, Stop Focus / Switch-to-
        // Passive are disabled — Emergency Unlock is the only way out.
        const schedReprieved = scheduleEmergencyUntil && Date.now() < scheduleEmergencyUntil;
        const stopBlocked = !schedReprieved && isBlackNow(focusSchedule);
        [stopLockdownBtn, startPassiveBtn].forEach(btn => {
            if (!btn) return;
            btn.disabled = stopBlocked;
            btn.style.opacity = stopBlocked ? '0.5' : '';
            btn.style.cursor = stopBlocked ? 'not-allowed' : '';
            btn.title = stopBlocked ? 'Schedule block active. Use Emergency Unlock to bail' : '';
        });

        // Check active mode first
        if (isTimerRunning) {
            if (lockdownActive) {
                scheduleNudged = false;
                statusText.textContent = "Card on screen";
                statusText.title = "A session is active. Finish the cards on screen.";
                statusDot.className = 'status-dot';
                statusDot.style.backgroundColor = "#FF9800"; // Orange
                return;
            }

            const reviewAlarm = await chrome.alarms.get('ankiReviewAlarm');
            const lockdownAlarm = await chrome.alarms.get('ankiLockdownAlarm');
            const alarm = reviewAlarm || lockdownAlarm;

            if (alarm) {
                scheduleNudged = false;
                const timeLeft = alarm.scheduledTime - Date.now();
                const minutes = Math.floor(Math.max(timeLeft, 0) / 60000);
                const seconds = Math.floor((Math.max(timeLeft, 0) % 60000) / 1000);
                const clock = `${minutes}:${seconds.toString().padStart(2, '0')}`;

                statusDot.className = 'status-dot running';
                statusDot.style.backgroundColor = "#4CAF50"; // Green

                if (reviewAlarm) {
                    // Passive mode: a card is queued, not a Focus session.
                    statusText.textContent = timeLeft > 0 ? `Next card ${clock}` : 'Next card…';
                    statusText.title = 'Time until the next passive card appears.';
                } else {
                    // Lockdown break. The countdown IS the message — the old
                    // prose ("Focus Mode on · reprieve — resumes in …") buried
                    // the clock; detail lives in the tooltip now.
                    statusText.textContent = timeLeft > 0
                        ? `Next Focus ${clock}${lockdownDebt ? ' · 2×' : ''}`
                        : 'Focus resuming…';
                    statusText.title = lockdownDebt
                        ? 'Focus is on break. Time until the next card session, which runs at 2× cards (Emergency Unlock debt).'
                        : 'Focus is on break. Time until the next card session starts.';
                }
            } else {
                // Running, but no session and no pending alarm — a stranded gap
                // (e.g. the service worker died after a session before the next
                // alarm was armed). Don't leave stale "Focus Mode" on screen; show
                // that we're re-arming and nudge the background to reconcile now
                // rather than waiting up to a minute for its heartbeat.
                statusText.textContent = "Focus Mode: starting…";
                statusDot.className = 'status-dot running';
                statusDot.style.backgroundColor = "#4CAF50";
                if (!scheduleNudged) {
                    scheduleNudged = true;
                    chrome.runtime.sendMessage({ type: 'SCHEDULE_UPDATED' });
                }
            }
            return;
        }

        // If not running, check for AUTO-RESUME pending
        const resumeAlarm = await chrome.alarms.get('ankiAutoResumeAlarm');
        if (resumeAlarm) {
            const timeLeft = resumeAlarm.scheduledTime - Date.now();
            if (timeLeft > 0) {
                const minutes = Math.floor(timeLeft / 60000);
                const seconds = Math.floor((timeLeft % 60000) / 1000);
                statusText.textContent = `Resumes in ${minutes}:${seconds.toString().padStart(2, '0')}`;
                statusText.title = 'Sessions are paused; auto-resume will restart Focus.';
                statusDot.className = 'status-dot pending';
            } else {
                statusText.textContent = "Resuming now…";
            }
        } else if (connectionIssue) {
            // Idle + a diagnosed connection problem: the footer becomes the
            // entry point to the connection doctor (click → setup page).
            statusText.textContent = CONNECTION_LABELS[connectionIssue.state] || 'Connection problem ›';
            statusText.title = 'Click to open the connection setup.';
            statusDot.className = 'status-dot';
            statusDot.style.backgroundColor = 'red';
        } else {
            statusText.textContent = "Idle";
            statusText.title = '';
            statusDot.className = 'status-dot';
            statusDot.style.backgroundColor = "#ccc";
        }
    }

    // --- Event Listeners ---

    // Save checkbox states instantly
    alwaysOnCheckbox.addEventListener('change', async () => {
        if (alwaysOnCheckbox.checked && !(await ensureFocusDisclosure())) {
            alwaysOnCheckbox.checked = false;
            return;
        }
        chrome.storage.local.set({ alwaysOnLockdown: alwaysOnCheckbox.checked });
    });
    
    // Save auto-resume settings
    autoResumeCheckbox.addEventListener('change', () => {
        chrome.storage.local.set({ autoResumeLockdown: autoResumeCheckbox.checked });
        // If unchecking while a resume is pending, we should probably tell bg to cancel it
        if (!autoResumeCheckbox.checked) {
            chrome.runtime.sendMessage({ type: 'CANCEL_AUTO_RESUME' });
        }
    });
    // (One-by-one cloze is no longer a setting — it follows the note's own
    // #one-by-one marker, like Anki does.)

    // Auto-play card audio (default ON, like Anki).
    const autoPlayAudioCheckbox = document.getElementById('autoplay-audio-checkbox');
    if (autoPlayAudioCheckbox) {
        chrome.storage.local.get('autoPlayAudio', (d) => {
            autoPlayAudioCheckbox.checked = d.autoPlayAudio !== false;
        });
        autoPlayAudioCheckbox.addEventListener('change', () => {
            chrome.storage.local.set({ autoPlayAudio: autoPlayAudioCheckbox.checked });
        });
    }

    // Tag strip (defaults OFF). The old "use note type's card styling"
    // checkbox is gone — that choice is now the Card display toggle above:
    // classic keeps the extension's look, full deck support uses the deck's.
    const showTagsCheckbox = document.getElementById('show-tags-checkbox');
    if (showTagsCheckbox) {
        chrome.storage.local.get('showCardTags', (d) => {
            showTagsCheckbox.checked = d.showCardTags === true;
        });
        showTagsCheckbox.addEventListener('change', () => {
            chrome.storage.local.set({ showCardTags: showTagsCheckbox.checked });
        });
    }

    // Card display renderer (Settings → Card display). Classic is the default;
    // the flag is read by content.js, which swaps renderer live on change — no
    // page reload needed. See the RENDERER V2 block in content.js for the
    // tradeoff this setting exposes.
    const rendererToggle = document.getElementById('renderer-toggle');
    const rendererHelp = document.getElementById('renderer-help');
    if (rendererToggle) {
        const HELP = {
            off: 'Classic display. Deck templates that rely on '
               + 'JavaScript (AnKing one-by-one, Persistence, pixorize buttons) may not run (correctly).',
            on: 'Cards render in an isolated sandbox, so deck JavaScript should work. '
              + 'Switch back and report any time if a card looks wrong.',
        };
        const paint = (on) => { if (rendererHelp) rendererHelp.textContent = on ? HELP.on : HELP.off; };
        chrome.storage.local.get('rendererV2', (d) => {
            rendererToggle.checked = d.rendererV2 === true;
            paint(rendererToggle.checked);
        });
        rendererToggle.addEventListener('change', () => {
            paint(rendererToggle.checked);
            chrome.storage.local.set({ rendererV2: rendererToggle.checked });
        });
    }

    // Completion chime (default ON; playChime in the background honors it).
    const chimeCheckbox = document.getElementById('chime-checkbox');
    if (chimeCheckbox) {
        chrome.storage.local.get('completionChime', (d) => {
            chimeCheckbox.checked = d.completionChime !== false;
        });
        chimeCheckbox.addEventListener('change', () => {
            chrome.storage.local.set({ completionChime: chimeCheckbox.checked });
        });
    }

    // --- Connection settings (Settings tab) + Help tab live status ---
    const ankiPortInput = document.getElementById('anki-port-input');
    if (ankiPortInput) {
        chrome.storage.local.get('ankiConnectPort', (d) => {
            if (Number.isInteger(d.ankiConnectPort)) ankiPortInput.value = d.ankiConnectPort;
        });
        ankiPortInput.addEventListener('change', async () => {
            const v = parseInt(ankiPortInput.value, 10);
            if (Number.isInteger(v) && v > 0 && v <= 65535) {
                await chrome.storage.local.set({ ankiConnectPort: v });
            } else {
                ankiPortInput.value = '';
                await chrome.storage.local.remove('ankiConnectPort');
            }
            AnkiClient.diagnose().then(setConnectionIssue);
        });
    }
    const ankiKeyInput = document.getElementById('anki-key-input');
    if (ankiKeyInput) {
        chrome.storage.local.get('ankiApiKey', (d) => {
            if (typeof d.ankiApiKey === 'string') ankiKeyInput.value = d.ankiApiKey;
        });
        ankiKeyInput.addEventListener('change', async () => {
            const v = ankiKeyInput.value.trim();
            if (v) await chrome.storage.local.set({ ankiApiKey: v });
            else await chrome.storage.local.remove('ankiApiKey');
            AnkiClient.diagnose().then(setConnectionIssue);
        });
    }
    const openSetupBtn = document.getElementById('open-setup-btn');
    if (openSetupBtn) openSetupBtn.addEventListener('click', openSetupPage);
    const helpRecheckBtn = document.getElementById('help-recheck-btn');
    if (helpRecheckBtn) {
        helpRecheckBtn.addEventListener('click', () => {
            const t = document.getElementById('help-conn-text');
            if (t) t.textContent = 'Checking…';
            AnkiClient.diagnose().then(setConnectionIssue);
        });
    }
    const helpOpenSetupBtn = document.getElementById('help-open-setup-btn');
    if (helpOpenSetupBtn) helpOpenSetupBtn.addEventListener('click', openSetupPage);

    // --- Focus disclosure gate (Phase 3) ---
    // Focus / schedule / blacklist can't engage until disclosure.html was
    // accepted once (the background enforces the same flag; this is the UX
    // half). Opens the page at most once per popup so parallel saves don't
    // spawn tab spam.
    let disclosureTabOpened = false;
    async function ensureFocusDisclosure() {
        const { lockdownDisclosureAcceptedAt } =
            await chrome.storage.local.get('lockdownDisclosureAcceptedAt');
        if (lockdownDisclosureAcceptedAt) return true;
        if (!disclosureTabOpened) {
            disclosureTabOpened = true;
            chrome.tabs.create({ url: chrome.runtime.getURL('disclosure.html') });
        }
        return false;
    }

    // --- Maintenance: reset extension state (recovery tool) ---
    const resetStateBtn = document.getElementById('reset-state-btn');
    if (resetStateBtn) {
        resetStateBtn.addEventListener('click', () => {
            if (!confirm("Reset extension state?\n\nClears any stuck session and removes the card overlay everywhere. Settings, decks, schedule, and any 2× skip debt are kept.")) return;
            chrome.runtime.sendMessage({ type: 'RESET_SESSION_STATE' }, () => {
                updateUIState(false, false);
                setTimeout(startLiveStatusUpdates, 200);
            });
        });
    }

    // --- About / bug reports ---
    // The report is assembled here rather than requested from the worker on
    // purpose: a wedged or dead worker is exactly when a tester needs to file
    // one (shared/diagnostics.js explains the full rationale + privacy contract).
    (function setupAboutSection() {
        const version = chrome.runtime.getManifest().version;
        const footerVersion = document.getElementById('footer-version');
        if (footerVersion) {
            footerVersion.textContent = `v${version}`;
            footerVersion.addEventListener('click', () => switchTab('help'));
        }

        const aboutVersion = document.getElementById('about-version');
        if (aboutVersion) aboutVersion.textContent = version;
        const aboutRenderer = document.getElementById('about-renderer');
        if (aboutRenderer) {
            chrome.storage.local.get('rendererV2', ({ rendererV2 }) => {
                // Absent means classic (see content.js).
                aboutRenderer.textContent = rendererV2 === true
                    ? 'full deck support' : 'classic display';
            });
        }

        // Contact points are ☐ until shared/support.js is filled in; render the
        // links only when they exist so a dead link never ships.
        const links = document.getElementById('about-links');
        if (links && Support.PRIVACY_URL) {
            const a = document.createElement('a');
            a.href = Support.PRIVACY_URL;
            a.target = '_blank';
            a.rel = 'noreferrer';
            a.textContent = 'Privacy policy ›';
            links.appendChild(a);
        }

        // navigator.clipboard can reject in a popup that lost focus mid-collect;
        // the execCommand path still works there. A copy button that silently
        // fails is worse than no button, so both are tried before giving up.
        async function copyText(text) {
            try {
                await navigator.clipboard.writeText(text);
                return true;
            } catch (_) { /* fall through */ }
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.cssText = 'position:fixed; top:-1000px; opacity:0;';
            document.body.appendChild(ta);
            ta.select();
            let ok = false;
            try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
            ta.remove();
            return ok;
        }

        // One-click report: clipboard + destination in a single gesture. The
        // report is far too long for a mailto body (URL length limits), and a
        // tester who has to find the copy button, then find the form, then
        // remember to paste, mostly just writes "it broke" instead.
        const reportBtn = document.getElementById('report-bug-btn');
        if (reportBtn) {
            const href = Support.bugReportHref(`Bug report (v${version})`);
            if (href) {
                reportBtn.style.display = '';
                reportBtn.addEventListener('click', async () => {
                    reportBtn.disabled = true;
                    reportBtn.textContent = 'Collecting…';
                    let copied = false;
                    try {
                        const report = await Diagnostics.collect();
                        const text = JSON.stringify(report, null, 2);
                        copied = await copyText(text);
                        console.log('Diagnostics report:\n' + text);
                    } catch (e) {
                        console.error('Diagnostics failed:', e);
                    }
                    // Open the destination regardless: a report without the blob
                    // still beats no report at all.
                    chrome.tabs.create({ url: href });
                    reportBtn.textContent = copied
                        ? '✓ Copied, paste it in' : 'Opened, see console for details';
                    setTimeout(() => {
                        reportBtn.textContent = 'Report a bug';
                        reportBtn.disabled = false;
                    }, 3000);
                });
            }
        }

        document.querySelectorAll('[data-copy-diagnostics]').forEach((btn) => {
            btn.addEventListener('click', async () => {
                const original = btn.textContent;
                btn.disabled = true;
                btn.textContent = 'Collecting…';
                let report = null;
                try {
                    report = await Diagnostics.collect();
                    btn.textContent = (await copyText(JSON.stringify(report, null, 2)))
                        ? '✓ Copied to clipboard'
                        : 'Copy blocked, logged to console';
                } catch (e) {
                    btn.textContent = 'Could not collect, see console';
                    console.error('Diagnostics failed:', e);
                }
                // Always log it too: if the clipboard is unavailable the tester
                // can still right-click → copy out of the console.
                if (report) console.log('Diagnostics report:\n' + JSON.stringify(report, null, 2));
                setTimeout(() => { btn.textContent = original; btn.disabled = false; }, 2500);
            });
        });
    })();

    // --- Image Occlusion editor entry points ---
    // Handoff rides in storage.session (transient; see background/io-menu.js).
    // Oversized screenshots (5K displays) are re-encoded to fit the quota.
    const IO_PAYLOAD_BYTE_LIMIT = 8 * 1024 * 1024;

    function shrinkDataUrlInPopup(dataUrl) {
        return new Promise((resolve, reject) => {
            const img = new Image();
            img.onload = () => {
                const scale = Math.min(1, 4096 / Math.max(img.width, img.height));
                const canvas = document.createElement('canvas');
                canvas.width = Math.max(1, Math.round(img.width * scale));
                canvas.height = Math.max(1, Math.round(img.height * scale));
                canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
                resolve(canvas.toDataURL('image/jpeg', 0.85));
            };
            img.onerror = () => reject(new Error('could not decode screenshot'));
            img.src = dataUrl;
        });
    }

    async function openIoEditorFromPopup(payload) {
        if (payload.dataUrl && payload.dataUrl.length > IO_PAYLOAD_BYTE_LIMIT) {
            try {
                payload = { ...payload, dataUrl: await shrinkDataUrlInPopup(payload.dataUrl) };
            } catch (e) {
                payload = { ...payload, dataUrl: null, error: String(e.message || e) };
            }
        }
        await chrome.storage.session.set({
            ioEditorPayload: { ...payload, createdAt: Date.now() }
        });
        await chrome.tabs.create({ url: chrome.runtime.getURL('io-editor.html') });
        window.close();
    }
    const ioEditorBtn = document.getElementById('io-editor-btn');
    const ioScreenshotBtn = document.getElementById('io-screenshot-btn');
    if (ioEditorBtn) {
        ioEditorBtn.addEventListener('click', () => {
            openIoEditorFromPopup({ dataUrl: null, blank: true });
        });
    }
    if (ioScreenshotBtn) {
        ioScreenshotBtn.addEventListener('click', async () => {
            try {
                const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
                const dataUrl = await chrome.tabs.captureVisibleTab(tab?.windowId, { format: 'png' });
                await openIoEditorFromPopup({ dataUrl, needsCrop: true, pageUrl: tab?.url || '' });
            } catch (e) {
                alert('Could not capture this page: ' + (e?.message || e));
            }
        });
    }

    // --- Whitelist / Blacklist storage ---
    // Whitelist: array of normalized hostname substrings.
    // Blacklist: array of { pattern, quota, durationMinutes }.
    function normalizeHost(s) {
        return String(s || '')
            .trim()
            .replace(/^https?:\/\//i, '')
            .replace(/\/.*$/, '')
            .toLowerCase();
    }
    function parseWhitelist(text) {
        return String(text || '')
            .split('\n')
            .map(normalizeHost)
            .filter(Boolean);
    }
    // Each blacklist line: "hostname quota minutes". Whitespace-separated.
    // quota and minutes default to 5 / 30 if missing or unparseable, so a bare
    // hostname still works.
    function parseBlacklist(text) {
        const out = [];
        for (const raw of String(text || '').split('\n')) {
            const parts = raw.trim().split(/\s+/).filter(Boolean);
            if (parts.length === 0) continue;
            const pattern = normalizeHost(parts[0]);
            if (!pattern) continue;
            const quota = Math.max(1, parseInt(parts[1], 10) || 5);
            const durationMinutes = Math.max(1, parseInt(parts[2], 10) || 30);
            out.push({ pattern, quota, durationMinutes });
        }
        return out;
    }
    function blacklistToText(entries) {
        return (entries || [])
            .map(e => `${e.pattern} ${e.quota} ${e.durationMinutes}`)
            .join('\n');
    }

    // Debounced save so we don't hammer storage on every keystroke.
    let _wlSaveTimer = null;
    let _blSaveTimer = null;
    if (whitelistInput) {
        whitelistInput.addEventListener('input', () => {
            clearTimeout(_wlSaveTimer);
            _wlSaveTimer = setTimeout(() => {
                chrome.storage.local.set({ lockdownWhitelist: parseWhitelist(whitelistInput.value) });
            }, 400);
        });
    }
    if (blacklistInput) {
        blacklistInput.addEventListener('input', () => {
            clearTimeout(_blSaveTimer);
            _blSaveTimer = setTimeout(() => {
                const entries = parseBlacklist(blacklistInput.value);
                chrome.storage.local.set({ blacklistEntries: entries });
                // Entries save fine pre-consent but stay inert (background
                // gate); surface the disclosure so the user knows why.
                if (entries.length) ensureFocusDisclosure();
            }, 400);
        });
    }
    autoResumeDelay.addEventListener('change', () => {
        chrome.storage.local.set({ autoResumeDelay: autoResumeDelay.value });
    });

    // "+ current site" quick-adds (Settings): grab the active tab's host and
    // append it to the respective list, reusing the normal save paths.
    async function activeTabHost() {
        try {
            const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
            const url = new URL(tab?.url || '');
            if (!/^https?:$/.test(url.protocol)) return null;
            return normalizeHost(url.hostname);
        } catch (_) { return null; }
    }
    const wlAddBtn = document.getElementById('wl-add-current');
    if (wlAddBtn) wlAddBtn.addEventListener('click', async () => {
        const host = await activeTabHost();
        if (!host || !whitelistInput) return;
        if (!parseWhitelist(whitelistInput.value).includes(host)) {
            whitelistInput.value = (whitelistInput.value.trim() ? whitelistInput.value.trim() + '\n' : '') + host;
            chrome.storage.local.set({ lockdownWhitelist: parseWhitelist(whitelistInput.value) });
        }
    });
    const blAddBtn = document.getElementById('bl-add-current');
    if (blAddBtn) blAddBtn.addEventListener('click', async () => {
        const host = await activeTabHost();
        if (!host || !blacklistInput) return;
        if (!parseBlacklist(blacklistInput.value).some(e => e.pattern === host)) {
            blacklistInput.value = (blacklistInput.value.trim() ? blacklistInput.value.trim() + '\n' : '') + `${host} 5 30`;
            chrome.storage.local.set({ blacklistEntries: parseBlacklist(blacklistInput.value) });
            ensureFocusDisclosure();
        }
    });

    startPassiveBtn.addEventListener('click', () => startTimer('passive'));
    startLockdownBtn.addEventListener('click', () => startTimer('lockdown'));
    stopTimerBtn.addEventListener('click', stopTimer);
    stopLockdownBtn.addEventListener('click', stopTimer);
    
    showCardNowBtn.addEventListener('click', () => {
        chrome.runtime.sendMessage({ type: 'SHOW_CARD_NOW' });
    });

    emergencyUnlockBtn.addEventListener('click', async () => {
        // Block the skip entirely while a skip-debt is still outstanding: the
        // user must complete the (bigger) penalty session before they can bail
        // again. This is what stops chained skips.
        const { lockdownDebt } = await chrome.storage.local.get('lockdownDebt');
        if (lockdownDebt) {
            statusText.textContent = "No skip available. Finish your penalty session first.";
            return;
        }
        if (confirm("Skip this Focus session?\n\nThe next session will be 2× the cards, and skipping is disabled until you complete it.")) {
            // Hand off to the background: it sets the debt, removes the overlay,
            // and (under a locked schedule) grants a reprieve until the current
            // block ends so the schedule doesn't instantly re-lock.
            chrome.runtime.sendMessage({ type: 'EMERGENCY_UNLOCK' });
            updateUIState(false, false);
            setTimeout(startLiveStatusUpdates, 200);
        }
    });

    deckSelector.addEventListener('change', async () => {
        // 1. Commit the new deck choice immediately
        await chrome.storage.local.set({ selectedDeck: deckSelector.value });
        refreshDueCount(deckSelector.value);
        refreshFooterCountsForSelectedDeck();

        // 2. If a session is active, RESTART it with the new deck
        if (isSessionActive) {
            // Determine which mode we are in by checking if the Lockdown Panel is visible
            const isLockdown = lockdownStatusPanel.style.display !== 'none';
            const mode = isLockdown ? 'lockdown' : 'passive';
            
            // Visual feedback
            statusText.textContent = `Switching to ${deckSelector.value}...`;

            // Restart the timer (This resets the clock for the new deck)
            startTimer(mode);
        }
    });

    // ... (Model/Add Card Logic remains the same) ...
    modelSelector.addEventListener('change', async () => {
        fieldsContainer.innerHTML = '';
        const modelName = modelSelector.value;
        if(!modelName) return;
        
        const fields = await invokeAnkiConnect('modelFieldNames', { modelName });
        if (!fields) return;
        fields.forEach(f => {
            const div = document.createElement('div');
            div.innerHTML = `<label>${f}</label><div class="editable-field" contenteditable="true" data-field="${f}"></div>`;
            div.querySelector('.editable-field').addEventListener('focus', e => activeEditor = e.target);
            fieldsContainer.appendChild(div);
        });
    });

    // Inline result line under the Add button — errors used to vanish into
    // the console (a duplicate note looked like "nothing happened").
    const addStatus = document.getElementById('add-status');
    function setAddStatus(text, ok) {
        if (!addStatus) return;
        addStatus.textContent = text;
        addStatus.style.color = ok ? '#2e7d32' : 'var(--danger)';
    }

    addBtn.addEventListener('click', async () => {
        const createDeckSel = document.getElementById('create-deck-selector');
        const deck = createDeckSel?.value || deckSelector.value;
        const model = modelSelector.value;
        if (!deck || !model) return setAddStatus('Pick a note type and a deck first.', false);

        const fields = {};
        document.querySelectorAll('.editable-field').forEach(el => {
            fields[el.dataset.field] = el.innerHTML;
        });

        setAddStatus('Adding…', true);
        try {
            await AnkiClient.invoke('addNote', {
                note: { deckName: deck, modelName: model, fields: fields, tags: tagsInput.value.split(/\s+/).filter(Boolean) }
            });
            AnkiClient.noteResult(true);
            setAddStatus(`Added to "${deck}" ✓`, true);
            document.querySelectorAll('.editable-field').forEach(el => el.innerHTML = '');
        } catch (error) {
            if (error.kind === 'api-error') {
                let msg = `Anki refused the note: ${error.apiError}`;
                if (/duplicate/i.test(error.apiError)) {
                    msg = 'Duplicate: an identical note already exists.';
                } else if (/cloze/i.test(error.apiError)) {
                    msg = 'This note type is cloze-based, so the first field needs a {{c1::…}} deletion.';
                } else if (/empty/i.test(error.apiError)) {
                    msg = "The first field can't be empty.";
                }
                setAddStatus(msg, false);
            } else {
                setAddStatus('Connection problem, see the status bar below.', false);
                const state = AnkiClient.classifyError(error);
                if (state) {
                    AnkiClient.noteResult(false, error);
                    setConnectionIssue({ state, checkedAt: Date.now() });
                }
            }
        }
    });

    // Formatting toolbar. The bullet button had a dead id mapping and ∫x / ✕
    // were never wired at all — map commands to their real ids.
    [['bold', 'bold-btn'], ['italic', 'italic-btn'], ['underline', 'underline-btn'],
     ['insertUnorderedList', 'list-ul-btn'], ['superscript', 'sup-btn'],
     ['subscript', 'sub-btn'], ['removeFormat', 'remove-format-btn']]
        .forEach(([cmd, id]) => {
            const btn = document.getElementById(id);
            if (btn) btn.addEventListener('click', (e) => {
                e.preventDefault();
                if (activeEditor) { activeEditor.focus(); document.execCommand(cmd, false, null); }
            });
        });

    // ∫x — wrap the selection in inline-math delimiters (rendered by KaTeX).
    const latexBtn = document.getElementById('latex-inline-btn');
    if (latexBtn) latexBtn.addEventListener('click', (e) => {
        e.preventDefault();
        if (!activeEditor) return;
        activeEditor.focus();
        const sel = window.getSelection();
        const text = sel ? sel.toString() : '';
        document.execCommand('insertText', false, `\\(${text || 'x'}\\)`);
    });

    chrome.storage.onChanged.addListener((changes) => {
        if (changes.lockdownCardsCompleted || changes.lockdownTotalCards) {
            chrome.storage.local.get(['lockdownCardsCompleted', 'lockdownTotalCards'], d => {
                updateLockdownProgress(d.lockdownCardsCompleted||0, d.lockdownTotalCards||10);
            });
        }
        if (changes.isTimerRunning) {
            chrome.storage.local.get(['isTimerRunning', 'lockdownEnabled'], d => {
                updateUIState(d.isTimerRunning, d.lockdownEnabled);
            });
        }

        if (changes.dailyStats) {
            const newData = changes.dailyStats.newValue;
            if (dailyStatsEl && newData) dailyStatsEl.textContent = `${newData.count} today`;
        }
    });

    // Manual Sync Button
    syncBtn.addEventListener('click', async () => {
        if (syncBtn.classList.contains('spinning')) return; // Prevent double click
        
        syncBtn.classList.add('spinning');
        statusText.textContent = "Syncing...";
        
        await invokeAnkiConnect('sync');

        // Refresh deck queue counts post-sync (collection may have changed).
        const decks = Array.from(deckSelector.options).map(o => o.dataset.deckName).filter(Boolean);
        if (decks.length) {
            const stats = await invokeAnkiConnect('getDeckStats', { decks });
            applyDeckStats(stats, decks);
        }

        // Wait a moment for visual feedback
        setTimeout(() => {
            syncBtn.classList.remove('spinning');
            startLiveStatusUpdates(); // Reset status text
        }, 1000);
    });
    // ---- Focus Schedule: When2Meet-style 7×48 grid + lock ----
    // Filled cell = Focus blocking, empty = free. Ticking "Lock schedule"
    // commits it for 3 days; background.js (evaluateSchedule) enforces it.
    function setupScheduleGrid() {
        const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']; // index = JS getDay()
        const SLOTS = 48; // 30-minute cells per day
        const gridEl = document.getElementById('schedule-grid');
        const saveBtn = document.getElementById('save-schedule-btn');
        const clearBtn = document.getElementById('clear-schedule-btn');
        const workdaysBtn = document.getElementById('workdays-schedule-btn');
        const statusEl = document.getElementById('schedule-status');
        const lockCheckbox = document.getElementById('lock-schedule-checkbox');
        const lockStatusEl = document.getElementById('schedule-lock-status');
        if (!gridEl) return;

        const FP = globalThis.FocusProfiles;
        const barEl = document.getElementById('profile-bar');
        const legendEl = document.getElementById('sched-legend');
        const editorEl = document.getElementById('profile-editor');
        const addBtn = document.getElementById('profile-add-btn');
        const editSelBtn = document.getElementById('profile-edit-btn');

        const LOCK_DAYS = 3;
        const blank = () => Array.from({ length: 7 }, () => new Array(SLOTS).fill(false));
        let draft = blank();
        let painting = false;
        let paintValue = false; // profile id (or false to erase) for this drag
        // Rectangle drag-select: mousedown drops the anchor corner, mouseenter
        // over another cell tracks the opposite corner, and only mouseup commits
        // the whole rectangle to `draft`. cellEls mirrors the grid for O(1)
        // lookup instead of re-querying the DOM on every cell the drag crosses.
        let anchorDay = null, anchorSlot = null, curDay = null, curSlot = null;
        let cellEls = [];
        let editable = true;  // false while the 3-day lock is in force
        let lockedUntil = 0;
        // Cells hold a profile id; profiles carry the quota + break length.
        let profiles = FP.normalizeProfiles(null);
        let selectedId = profiles[0].id;
        let editingId = null;   // profile open in the editor (null = new)
        let editorColor = FP.PALETTE[0];

        // While the editor is open, the mode being edited reports the colour
        // currently picked in the palette instead of its saved one. That single
        // indirection is what makes the whole grid a live preview: you can flip
        // between two candidates and watch your real painted blocks change
        // before committing to either.
        const colorOf = (id) => {
            if (editingId && id === editingId && editorEl && !editorEl.hidden) return editorColor;
            return (profiles.find(p => p.id === id) || {}).color || 'var(--black)';
        };

        // Colours another mode already owns (the one being edited keeps its
        // own). Two modes sharing a colour would be indistinguishable once
        // painted, so the palette refuses the collision.
        const takenColors = () => new Set(
            profiles.filter(p => p.id !== editingId).map(p => p.color));

        // Default colour for a NEW mode: the first nobody is using, so you
        // never have to hunt for a free one. Falls back to the old cycling
        // behaviour once the palette is exhausted.
        function firstFreeColor() {
            const taken = takenColors();
            return FP.PALETTE.find(c => !taken.has(c))
                || FP.PALETTE[profiles.length % FP.PALETTE.length];
        }

        // Repaint every surface that carries a mode colour, WITHOUT rebuilding
        // the grid: render() clears innerHTML, which would throw away the
        // user's scroll position in a 48-row grid on every palette click.
        function repaintColors() {
            if (gridEl) gridEl.querySelectorAll('.sched-cell').forEach(el => {
                paintCell(el, draft[+el.dataset.day][+el.dataset.slot]);
            });
            renderProfileBar();
        }

        const slotLabel = (s) => `${String(Math.floor(s / 2)).padStart(2, '0')}:${s % 2 ? '30' : '00'}`;
        const cellOf = (day, slot) => gridEl.querySelector(`.sched-cell[data-day="${day}"][data-slot="${slot}"]`);
        const markDirty = () => { if (statusEl && editable) statusEl.textContent = '…'; };
        // The schedule takes effect as soon as it's painted — no Save needed.
        // Debounced so a drag writes once, then nudge the background to re-evaluate.
        let persistTimer = null;
        function persist() {
            clearTimeout(persistTimer);
            persistTimer = setTimeout(() => {
                chrome.storage.local.set({ focusSchedule: draft }, () => {
                    chrome.runtime.sendMessage({ type: 'SCHEDULE_UPDATED' });
                    if (statusEl) statusEl.textContent = 'Saved ✓';
                });
                // A painted grid saves fine pre-consent but won't engage
                // (background gate); surface the disclosure once.
                if (draft.some(d => d.some(Boolean))) ensureFocusDisclosure();
            }, 150);
        }

        function paintCell(el, value) {
            el.classList.toggle('on', !!value);
            el.style.background = value ? colorOf(value) : '';
            el.title = value ? (profiles.find(p => p.id === value) || {}).name || '' : '';
        }
        function setCell(day, slot, value) {
            if (!editable) return;
            draft[day][slot] = value;
            const el = cellOf(day, slot);
            if (el) paintCell(el, value);
            markDirty();
        }
        // Is (day, slot) inside the rectangle currently spanned by the drag?
        function inDragRect(day, slot) {
            if (anchorDay === null) return false;
            const d0 = Math.min(anchorDay, curDay), d1 = Math.max(anchorDay, curDay);
            const s0 = Math.min(anchorSlot, curSlot), s1 = Math.max(anchorSlot, curSlot);
            return day >= d0 && day <= d1 && slot >= s0 && slot <= s1;
        }
        // Repaint every cell to reflect the live drag rectangle without
        // touching `draft` — cells outside the rectangle fall back to their
        // last committed value, so shrinking the drag un-previews them.
        function updateDragPreview() {
            for (let day = 0; day < 7; day++) {
                for (let slot = 0; slot < SLOTS; slot++) {
                    const el = cellEls[day]?.[slot];
                    if (!el) continue;
                    paintCell(el, inDragRect(day, slot) ? paintValue : draft[day][slot]);
                }
            }
        }
        // Write the drag rectangle into `draft` on release.
        function commitDragRect() {
            const d0 = Math.min(anchorDay, curDay), d1 = Math.max(anchorDay, curDay);
            const s0 = Math.min(anchorSlot, curSlot), s1 = Math.max(anchorSlot, curSlot);
            for (let day = d0; day <= d1; day++) {
                for (let slot = s0; slot <= s1; slot++) draft[day][slot] = paintValue;
            }
            markDirty();
        }
        // Day/time labels fill with the selected profile, or clear when the
        // whole row/column already belongs to it.
        function toggleDay(day) {
            if (!editable) return;
            const allMine = draft[day].every(v => v === selectedId);
            for (let s = 0; s < SLOTS; s++) setCell(day, s, allMine ? false : selectedId);
            persist();
        }
        function toggleRow(slot) {
            if (!editable) return;
            const allMine = draft.every(d => d[slot] === selectedId);
            for (let day = 0; day < 7; day++) setCell(day, slot, allMine ? false : selectedId);
            persist();
        }

        function render() {
            gridEl.innerHTML = '';
            cellEls = Array.from({ length: 7 }, () => new Array(SLOTS).fill(null));
            const header = document.createElement('div');
            header.className = 'sched-row sched-header';
            const corner = document.createElement('div');
            corner.className = 'sched-timelabel';
            header.appendChild(corner);
            DAYS.forEach((name, day) => {
                const h = document.createElement('div');
                h.className = 'sched-dayhead';
                h.textContent = name;
                h.title = `Toggle all of ${name}`;
                h.addEventListener('click', () => toggleDay(day));
                header.appendChild(h);
            });
            gridEl.appendChild(header);

            for (let slot = 0; slot < SLOTS; slot++) {
                const row = document.createElement('div');
                row.className = 'sched-row';
                const label = document.createElement('div');
                label.className = 'sched-timelabel';
                label.textContent = slot % 2 === 0 ? slotLabel(slot) : '';
                label.title = `Toggle ${slotLabel(slot)} across all days`;
                label.addEventListener('click', () => toggleRow(slot));
                row.appendChild(label);
                for (let day = 0; day < 7; day++) {
                    const cell = document.createElement('div');
                    cell.className = 'sched-cell' + (slot % 2 === 0 ? ' on-hour' : '');
                    cell.dataset.day = day;
                    cell.dataset.slot = slot;
                    paintCell(cell, draft[day][slot]);
                    cellEls[day][slot] = cell;
                    cell.addEventListener('mousedown', (e) => {
                        if (!editable) return;
                        e.preventDefault();
                        painting = true;
                        anchorDay = curDay = day;
                        anchorSlot = curSlot = slot;
                        // Same profile again = erase; anything else = fill.
                        paintValue = (draft[day][slot] === selectedId) ? false : selectedId;
                        updateDragPreview();
                    });
                    cell.addEventListener('mouseenter', () => {
                        if (!painting) return;
                        curDay = day;
                        curSlot = slot;
                        updateDragPreview();
                    });
                    row.appendChild(cell);
                }
                gridEl.appendChild(row);
            }
        }

        function refreshLockUI() {
            const locked = lockCheckbox && lockCheckbox.checked;
            const frozen = locked && Date.now() < lockedUntil;
            editable = !frozen;
            if (saveBtn) saveBtn.disabled = frozen;
            if (clearBtn) clearBtn.disabled = !editable;
            if (workdaysBtn) workdaysBtn.disabled = !editable;
            if (lockCheckbox) lockCheckbox.disabled = frozen; // can't un-lock while frozen
            // The lock also freezes the profiles themselves — editing "20 cards"
            // down to "1 card" mid-commitment would be a trivial way out.
            if (addBtn) addBtn.disabled = !editable;
            if (editSelBtn) editSelBtn.disabled = !editable;
            if (!editable) closeEditor();
            gridEl.style.opacity = editable ? '' : '0.6';
            if (lockStatusEl) {
                if (frozen) {
                    lockStatusEl.textContent = `Locked until ${new Date(lockedUntil).toLocaleString()}: grid and modes are frozen; you can't edit blocks away, change a mode's quota, or unlock early.`;
                } else if (locked) {
                    lockStatusEl.textContent = 'Active. Untick to deactivate or you can edit and save to re-lock for 3 days.';
                } else {
                    lockStatusEl.textContent = 'Off: filled blocks still hold Focus (Emergency Unlock to bail). Lock to also freeze the grid for 3 days.';
                }
            }
        }

        document.addEventListener('mouseup', () => {
            if (!painting) return;
            painting = false;
            commitDragRect();
            anchorDay = anchorSlot = curDay = curSlot = null;
            persist();
        });
        if (clearBtn) clearBtn.addEventListener('click', () => { if (!editable) return; draft = blank(); render(); persist(); });
        if (workdaysBtn) workdaysBtn.addEventListener('click', () => {
            if (!editable) return;
            for (let day = 1; day <= 5; day++)
                for (let s = 18; s < 34; s++) draft[day][s] = selectedId; // Mon–Fri 09:00–17:00
            render(); persist();
        });

        // ---- Profiles: chips, selection, inline editor ----
        function persistProfiles(after) {
            chrome.storage.local.set({ focusProfiles: profiles }, () => {
                chrome.runtime.sendMessage({ type: 'SCHEDULE_UPDATED' });
                if (after) after();
            });
        }

        function renderProfileBar() {
            if (!barEl) return;
            barEl.innerHTML = '';
            profiles.forEach(p => {
                const chip = document.createElement('button');
                chip.type = 'button';
                chip.className = 'profile-chip' + (p.id === selectedId ? ' selected' : '');
                const dot = document.createElement('span');
                dot.className = 'dot';
                dot.style.background = colorOf(p.id);   // honours the live preview
                const name = document.createElement('span');
                name.textContent = p.name;
                const meta = document.createElement('span');
                meta.className = 'meta';
                const mm = p.minutes, ss = String(p.seconds).padStart(2, '0');
                meta.textContent = `${p.cards}c · ${mm}:${ss}`;
                chip.append(dot, name, meta);
                chip.title = `${p.name}: ${p.cards} cards per session, ${mm}:${ss} break`;
                chip.addEventListener('click', () => {
                    selectedId = p.id;
                    renderProfileBar();
                    if (!editorEl.hidden) openEditor(p.id);
                });
                barEl.appendChild(chip);
            });
            if (legendEl) {
                const sel = profiles.find(p => p.id === selectedId) || profiles[0];
                legendEl.innerHTML = '';
                const sw = document.createElement('span');
                sw.className = 'sw';
                sw.style.background = sel ? colorOf(sel.id) : '';
                sw.style.borderColor = sel ? colorOf(sel.id) : '';
                legendEl.append(sw, document.createTextNode(` painting: ${sel ? sel.name : '-'}`));
            }
        }

        function renderEditorColors() {
            const wrap = document.getElementById('pe-colors');
            if (!wrap) return;
            const taken = takenColors();
            // Once every palette colour is spoken for (8+ modes) the no-duplicates
            // rule would leave nothing selectable, so it lifts rather than
            // trapping you in an editor you can't finish.
            const allTaken = FP.PALETTE.every(c => taken.has(c));
            wrap.innerHTML = '';
            FP.PALETTE.forEach(c => {
                const owner = allTaken
                    ? null
                    : profiles.find(p => p.id !== editingId && p.color === c);
                const b = document.createElement('button');
                b.type = 'button';
                b.className = 'pe-color'
                    + (c === editorColor ? ' selected' : '')
                    + (owner ? ' taken' : '');
                b.style.background = c;
                b.disabled = !!owner;
                b.title = owner ? `Already used by "${owner.name}"` : c;
                if (!owner) b.addEventListener('click', () => {
                    editorColor = c;
                    renderEditorColors();
                    repaintColors();   // live preview against the real grid
                });
                wrap.appendChild(b);
            });
        }

        function openEditor(id) {
            if (!editorEl) return;
            editingId = id;
            const p = id ? profiles.find(x => x.id === id) : null;
            document.getElementById('pe-name').value = p ? p.name : '';
            document.getElementById('pe-cards').value = p ? p.cards : 10;
            document.getElementById('pe-min').value = p ? p.minutes : 5;
            document.getElementById('pe-sec').value = p ? p.seconds : 0;
            editorColor = p ? p.color : firstFreeColor();
            renderEditorColors();
            // The last profile must stay: schedule cells reference one.
            document.getElementById('pe-delete').style.display =
                (p && profiles.length > 1) ? '' : 'none';
            editorEl.hidden = false;
            // AFTER un-hiding: colorOf() only previews while the editor is
            // open. Switching straight from one mode's editor to another's
            // relies on this to drop the first one's unsaved preview.
            repaintColors();
        }
        function closeEditor() {
            if (editorEl) editorEl.hidden = true;
            editingId = null;
            repaintColors();   // discard any unsaved colour preview
        }

        if (addBtn) addBtn.addEventListener('click', () => { if (editable) openEditor(null); });
        if (editSelBtn) editSelBtn.addEventListener('click', () => { if (editable) openEditor(selectedId); });
        document.getElementById('pe-cancel')?.addEventListener('click', closeEditor);
        document.getElementById('pe-save')?.addEventListener('click', () => {
            if (!editable) return;
            const draftProfile = FP.sanitize({
                id: editingId || FP.makeId(),
                name: document.getElementById('pe-name').value,
                cards: document.getElementById('pe-cards').value,
                minutes: document.getElementById('pe-min').value,
                seconds: document.getElementById('pe-sec').value,
                color: editorColor,
            }, profiles.length);
            const i = profiles.findIndex(p => p.id === draftProfile.id);
            if (i >= 0) profiles[i] = draftProfile;
            else profiles.push(draftProfile);
            selectedId = draftProfile.id;
            persistProfiles(() => {
                renderProfileBar();
                render();       // chips + any cells using this profile's color
                closeEditor();
                if (statusEl) statusEl.textContent = 'Saved ✓';
            });
        });
        document.getElementById('pe-delete')?.addEventListener('click', () => {
            if (!editable || !editingId || profiles.length < 2) return;
            const p = profiles.find(x => x.id === editingId);
            const used = draft.some(d => d.some(v => v === editingId));
            if (!confirm(`Delete the "${p ? p.name : ''}" mode?` +
                (used ? '\n\nThe blocks using it will be cleared from the schedule.' : ''))) return;
            profiles = profiles.filter(x => x.id !== editingId);
            draft = draft.map(d => d.map(v => (v === editingId ? false : v)));
            selectedId = profiles[0].id;
            persistProfiles(() => {
                chrome.storage.local.set({ focusSchedule: draft }, () => {
                    chrome.runtime.sendMessage({ type: 'SCHEDULE_UPDATED' });
                    renderProfileBar();
                    render();
                    closeEditor();
                });
            });
        });
        if (saveBtn) saveBtn.addEventListener('click', () => {
            if (!editable) return;
            const updates = { focusSchedule: draft };
            // Saving while the lock is ticked re-arms the 3-day freeze.
            if (lockCheckbox && lockCheckbox.checked) {
                lockedUntil = Date.now() + LOCK_DAYS * 24 * 60 * 60 * 1000;
                updates.scheduleLocked = true;
                updates.scheduleLockedUntil = lockedUntil;
            }
            chrome.storage.local.set(updates, () => {
                chrome.runtime.sendMessage({ type: 'SCHEDULE_UPDATED' });
                if (statusEl) statusEl.textContent = 'Saved ✓';
                refreshLockUI();
            });
        });
        if (lockCheckbox) lockCheckbox.addEventListener('change', async () => {
            if (lockCheckbox.checked) {
                if (!(await ensureFocusDisclosure())) { lockCheckbox.checked = false; return; }
                const ok = confirm(
                    `Lock this schedule for ${LOCK_DAYS} days?\n\n` +
                    `Filled blocks already hold Focus (Emergency Unlock is the only bail). ` +
                    `Locking additionally freezes the grid: you can't edit blocks away or un-lock for ${LOCK_DAYS} days.`
                );
                if (!ok) { lockCheckbox.checked = false; return; }
                lockedUntil = Date.now() + LOCK_DAYS * 24 * 60 * 60 * 1000;
                chrome.storage.local.set(
                    { focusSchedule: draft, scheduleLocked: true, scheduleLockedUntil: lockedUntil },
                    () => { chrome.runtime.sendMessage({ type: 'SCHEDULE_UPDATED' }); refreshLockUI(); }
                );
            } else {
                chrome.storage.local.set({ scheduleLocked: false }, () => {
                    chrome.runtime.sendMessage({ type: 'SCHEDULE_UPDATED' });
                    refreshLockUI();
                });
            }
        });

        chrome.storage.local.get([
            'focusSchedule', 'scheduleLocked', 'scheduleLockedUntil', 'focusProfiles',
            'cardsPerLockdown', 'lockdownTimerMinutes', 'lockdownTimerSeconds',
        ], (d) => {
            // First run seeds one profile from the manual Focus settings, so an
            // existing schedule keeps its current quota and break length.
            profiles = FP.normalizeProfiles(d.focusProfiles, d);
            selectedId = profiles[0].id;
            const hadProfiles = Array.isArray(d.focusProfiles) && d.focusProfiles.length > 0;

            if (Array.isArray(d.focusSchedule) && d.focusSchedule.length === 7) {
                // Pre-profiles grids stored booleans; `true` becomes the first
                // profile. Persisted below so the migration happens once.
                draft = FP.migrateSchedule(d.focusSchedule, profiles[0].id);
            }
            const needsWrite = !hadProfiles ||
                JSON.stringify(draft) !== JSON.stringify(d.focusSchedule || draft);
            if (needsWrite) {
                chrome.storage.local.set({ focusProfiles: profiles, focusSchedule: draft });
            }

            lockedUntil = d.scheduleLockedUntil || 0;
            if (lockCheckbox) lockCheckbox.checked = !!d.scheduleLocked;
            renderProfileBar();
            render();
            refreshLockUI();
            if (statusEl) statusEl.textContent = '';
        });
    }
    setupScheduleGrid();

    initialize();

    // Connection: paint from the cached state instantly, then verify once per
    // popup open. Success clears a stale red footer; failure makes it clickable.
    chrome.storage.local.get('ankiState').then(({ ankiState }) => {
        if (ankiState && !connectionIssue) setConnectionIssue(ankiState);
    });
    AnkiClient.diagnose().then(setConnectionIssue);
});