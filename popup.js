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
    const oneByOneCheckbox = document.getElementById('one-by-one-checkbox');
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
    });

    // Refresh the "N due" caption under the deck selector for the given deck.
    async function refreshDueCount(deckName) {
        if (!deckDueCount) return;
        if (!deckName) { deckDueCount.textContent = ''; return; }
        deckDueCount.textContent = '…';
        // Escape any double-quotes in the deck name for the AnkiConnect query.
        const safe = deckName.replace(/"/g, '\\"');
        const cards = await invokeAnkiConnect('findCards', { query: `deck:"${safe}" is:due` });
        if (cards == null) { deckDueCount.textContent = ''; return; }
        deckDueCount.textContent = cards.length === 1 ? '1 card due' : `${cards.length} cards due`;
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
        FOREIGN_SERVICE:   "Something else is using AnkiConnect's port",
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
                ? `Connected — AnkiConnect v${st.ankiConnectVersion ?? 6}`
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

        const stats = await invokeAnkiConnect('getDeckStats', { decks: deckNames });
        applyDeckStats(stats, deckNames);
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
            'oneByOneCloze',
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
            dailyStatsEl.textContent = `📊 ${count}`;
        } else {
            dailyStatsEl.textContent = `📊 0`;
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
        if (data.oneByOneCloze !== undefined) oneByOneCheckbox.checked = data.oneByOneCloze;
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
                alert("Lockdown timer must be at least 60 seconds.");
                return;
            }
        }

        // 1. Force cleanup of any visual overlays (in case we are switching FROM Focus mode)
        const tabs = await chrome.tabs.query({});
        tabs.forEach(t => chrome.tabs.sendMessage(t.id, { type: 'DISABLE_LOCKDOWN' }).catch(()=>{}));

        // 2. Save settings (Force reset lockdownActive to false so BG knows we are starting fresh)
        await chrome.storage.local.set({
            selectedDeck: selectedDeck,
            timerMinutes: timerMinutes.value,
            timerSeconds: timerSeconds.value,
            lockdownEnabled: isLockdown,
            lockdownTimerMinutes: lockdownMinutes.value,
            lockdownTimerSeconds: lockdownSeconds.value,
            cardsPerLockdown: cardsPerLockdown.value,
            autoResumeLockdown: autoResumeCheckbox.checked,
            autoResumeDelay: autoResumeDelay.value,
            
            // CRITICAL: Reset these logic flags so the new session starts clean
            lockdownActive: false,
            lockdownCardsCompleted: 0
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
                ? "Locked — finish your 2× penalty session to earn back the skip"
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
            btn.title = stopBlocked ? 'Schedule block active — use Emergency Unlock to bail' : '';
        });

        // Check active mode first
        if (isTimerRunning) {
            if (lockdownActive) {
                scheduleNudged = false;
                statusText.textContent = "⚠️ Card on screen";
                statusText.title = "A session is active — finish the cards on screen.";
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
                        ? `🔒 Next Focus ${clock}${lockdownDebt ? ' · 2×' : ''}`
                        : '🔒 Focus resuming…';
                    statusText.title = lockdownDebt
                        ? 'Focus is on break. Time until the next card session, which runs at 2× cards (Emergency Unlock debt).'
                        : 'Focus is on break — time until the next card session starts.';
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
    alwaysOnCheckbox.addEventListener('change', () => {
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
    oneByOneCheckbox.addEventListener('change', () => {
        chrome.storage.local.set({ oneByOneCloze: oneByOneCheckbox.checked });
    });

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

    // Note-type card styling + tag strip (both default OFF).
    const noteCssCheckbox = document.getElementById('note-css-checkbox');
    if (noteCssCheckbox) {
        chrome.storage.local.get('noteTypeCardCss', (d) => {
            noteCssCheckbox.checked = d.noteTypeCardCss === true;
        });
        noteCssCheckbox.addEventListener('change', () => {
            chrome.storage.local.set({ noteTypeCardCss: noteCssCheckbox.checked });
        });
    }
    const showTagsCheckbox = document.getElementById('show-tags-checkbox');
    if (showTagsCheckbox) {
        chrome.storage.local.get('showCardTags', (d) => {
            showTagsCheckbox.checked = d.showCardTags === true;
        });
        showTagsCheckbox.addEventListener('change', () => {
            chrome.storage.local.set({ showCardTags: showTagsCheckbox.checked });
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

    // --- Image Occlusion editor entry points ---
    async function openIoEditorFromPopup(payload) {
        await chrome.storage.local.set({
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
                chrome.storage.local.set({ blacklistEntries: parseBlacklist(blacklistInput.value) });
            }, 400);
        });
    }
    autoResumeDelay.addEventListener('change', () => {
        chrome.storage.local.set({ autoResumeDelay: autoResumeDelay.value });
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
            statusText.textContent = "No skip available — finish your penalty session first.";
            return;
        }
        if (confirm("Emergency Unlock? You get one cycle off — Focus drops now and comes back after one break. Your schedule still controls when Focus is on, and your next session has 2× the cards (no skipping again until you finish it).")) {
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

    addBtn.addEventListener('click', async () => {
        const deck = deckSelector.value;
        const model = modelSelector.value;
        if(!deck || !model) return alert("Select deck and model");

        const fields = {};
        document.querySelectorAll('.editable-field').forEach(el => {
            fields[el.dataset.field] = el.innerHTML;
        });

        const res = await invokeAnkiConnect('addNote', {
            note: { deckName: deck, modelName: model, fields: fields, tags: tagsInput.value.split(/\s+/).filter(Boolean) }
        });
        
        if(res) {
            alert("Added!");
            document.querySelectorAll('.editable-field').forEach(el => el.innerHTML = '');
        }
    });

    ['bold', 'italic', 'underline', 'insertUnorderedList'].forEach(cmd => {
        const btn = document.getElementById(cmd + '-btn');
        if(btn) btn.addEventListener('click', (e) => {
            e.preventDefault();
            if(activeEditor) { activeEditor.focus(); document.execCommand(cmd, false, null); }
        });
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
            if (dailyStatsEl && newData) dailyStatsEl.textContent = `📊 ${newData.count}`;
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

        const LOCK_DAYS = 3;
        const blank = () => Array.from({ length: 7 }, () => new Array(SLOTS).fill(false));
        let draft = blank();
        let painting = false;
        let paintTo = true; // value applied during the current drag
        let editable = true;  // false while the 3-day lock is in force
        let lockedUntil = 0;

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
            }, 150);
        }

        function setCell(day, slot, on) {
            if (!editable) return;
            draft[day][slot] = on;
            const el = cellOf(day, slot);
            if (el) el.classList.toggle('on', on);
            markDirty();
        }
        function toggleDay(day) {
            if (!editable) return;
            const allOn = draft[day].every(Boolean);
            for (let s = 0; s < SLOTS; s++) setCell(day, s, !allOn);
            persist();
        }
        function toggleRow(slot) {
            if (!editable) return;
            const allOn = draft.every(d => d[slot]);
            for (let day = 0; day < 7; day++) setCell(day, slot, !allOn);
            persist();
        }

        function render() {
            gridEl.innerHTML = '';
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
                    if (draft[day][slot]) cell.classList.add('on');
                    cell.addEventListener('mousedown', (e) => {
                        if (!editable) return;
                        e.preventDefault();
                        painting = true;
                        paintTo = !draft[day][slot];
                        setCell(day, slot, paintTo);
                    });
                    cell.addEventListener('mouseenter', () => { if (painting) setCell(day, slot, paintTo); });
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
            gridEl.style.opacity = editable ? '' : '0.6';
            if (lockStatusEl) {
                if (frozen) {
                    lockStatusEl.textContent = `Locked until ${new Date(lockedUntil).toLocaleString()} — grid is frozen; you can't edit blocks away or un-lock early.`;
                } else if (locked) {
                    lockStatusEl.textContent = 'Active — grid is committed. Untick to deactivate, or edit and Save to re-lock 3 days.';
                } else {
                    lockStatusEl.textContent = 'Off — filled blocks still hold Focus (Emergency Unlock to bail). Lock to also freeze the grid for 3 days.';
                }
            }
        }

        document.addEventListener('mouseup', () => { if (painting) { painting = false; persist(); } });
        if (clearBtn) clearBtn.addEventListener('click', () => { if (!editable) return; draft = blank(); render(); persist(); });
        if (workdaysBtn) workdaysBtn.addEventListener('click', () => {
            if (!editable) return;
            for (let day = 1; day <= 5; day++)
                for (let s = 18; s < 34; s++) draft[day][s] = true; // Mon–Fri 09:00–17:00
            render(); persist();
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
        if (lockCheckbox) lockCheckbox.addEventListener('change', () => {
            if (lockCheckbox.checked) {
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

        chrome.storage.local.get(['focusSchedule', 'scheduleLocked', 'scheduleLockedUntil'], (d) => {
            if (Array.isArray(d.focusSchedule) && d.focusSchedule.length === 7) {
                draft = d.focusSchedule.map(row => {
                    const arr = new Array(SLOTS).fill(false);
                    for (let i = 0; i < SLOTS; i++) arr[i] = !!(row && row[i]);
                    return arr;
                });
            }
            lockedUntil = d.scheduleLockedUntil || 0;
            if (lockCheckbox) lockCheckbox.checked = !!d.scheduleLocked;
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