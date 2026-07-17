// Shared AnkiConnect transport (fetch + timeouts + connection diagnostics).
importScripts('anki-client.js');

// --- CONFIGURATION VARIABLES (Must be at top) ---
const reviewAlarmName = 'ankiReviewAlarm';
const lockdownAlarmName = 'ankiLockdownAlarm';
const autoResumeAlarmName = 'ankiAutoResumeAlarm'; // NEW
const scheduleAlarmName = 'ankiScheduleAlarm';

// When the user bails on a session with Emergency Unlock, the NEXT lockdown
// session's card quota is multiplied by this factor. Cleared only once that
// penalty session is completed.
const LOCKDOWN_DEBT_MULTIPLIER = 2;

// *** Global Fetch Lock Variable ***
let isFetching = false;

// In-memory cache for media files retrieved via AnkiConnect.
// Map<filename, dataUrl>. Bounded to MEDIA_CACHE_MAX entries with FIFO eviction
// (Map iteration order is insertion order, so the first key is the oldest).
const mediaCache = new Map();
const MEDIA_CACHE_MAX = 100;

// --- Reusable AnkiConnect Invoker ---
// Thin wrapper over AnkiClient preserving the result-or-null contract every
// caller relies on. Real traffic also keeps the 'ankiState' cache honest.
async function invokeAnkiConnect(action, params = {}) {
    try {
        const result = await AnkiClient.invoke(action, params);
        AnkiClient.noteResult(true);
        return result;
    } catch (error) {
        AnkiClient.noteResult(false, error);
        // Don't clutter the console for the routine profile-not-open case
        // (server string is lowercase "collection is not available").
        if (!(error.kind === 'api-error' && /collection is not available/i.test(error.apiError))) {
            console.warn(`AnkiConnect '${action}' failed:`, error.message);
        }
        return null;
    }
}

// Variant for AnkiConnect actions whose success result is null (void actions
// like updateNoteFields): success can't be read off `result`, only off the
// absence of `error`. Returns true/false.
async function invokeAnkiConnectOk(action, params = {}) {
    try {
        await AnkiClient.invoke(action, params);
        AnkiClient.noteResult(true);
        return true;
    } catch (error) {
        AnkiClient.noteResult(false, error);
        console.warn(`AnkiConnect '${action}' failed:`, error.message);
        return false;
    }
}

// --- Queue Management (Simplified for Mirror Mode) ---
async function saveQueue(queue) {
    await chrome.storage.local.set({ cardQueue: queue });
}

// Quiet due-check: does `deckName` (or any of its subdecks) have anything the
// scheduler is willing to serve right now? Uses getDeckStats — the same
// daily-limit-capped counts the deck list shows — so it NEVER touches the Anki
// GUI. This is what lets us poll "is the user finished for the day?" without
// yanking the Anki window into review mode every minute.
// Returns: true / false, or null when Anki is unreachable (unknown).
async function deckHasAnythingDue(deckName) {
    if (!deckName) return null;
    const allNames = await invokeAnkiConnect('deckNames');
    if (!allNames) return null;
    // getDeckStats returns *direct* counts, so roll subdecks up into the parent.
    const family = allNames.filter(n => n === deckName || n.startsWith(deckName + '::'));
    if (family.length === 0) return null;
    const stats = await invokeAnkiConnect('getDeckStats', { decks: family });
    if (!stats) return null;
    let total = 0;
    for (const s of Object.values(stats)) {
        total += (s.new_count || 0) + (s.learn_count || 0) + (s.review_count || 0);
    }
    return total > 0;
}

// Grant the timed unlock token a blacklist session was reviewing toward and
// tear the session state down. Shared by the quota-met path (earned it) and
// the no-cards paths (nothing left to earn it WITH — the deck is done, so the
// gate opens rather than looping "finished for the day" forever).
async function grantBlacklistUnlock(session) {
    const { blacklistUnlocks = {} } = await chrome.storage.local.get('blacklistUnlocks');
    blacklistUnlocks[session.pattern] = Date.now() + session.durationMinutes * 60 * 1000;
    await chrome.storage.local.set({
        blacklistUnlocks,
        blacklistActiveSession: null,
        lockdownActive: false,
        lockdownCardsCompleted: 0,
        lockedTabId: null,
    });
}

// --- MIRROR MODE SCHEDULER ---
async function fetchAndShowCard() {
    if (isFetching) return;

    try {
        isFetching = true;
        console.log("BACKGROUND: Mirror Scheduler Fetch called.");

        const storage = await chrome.storage.local.get(['selectedDeck', 'lockedTabId']);
        const selectedDeck = storage.selectedDeck;
        if (!selectedDeck) return;

        // Prefer the locked tab (set by lockdown start / blacklist review) so
        // we don't lose the card to whichever tab happens to be active right
        // now. Fall back to the active tab for passive mode.
        let tab = null;
        if (storage.lockedTabId) {
            try { tab = await chrome.tabs.get(storage.lockedTabId); } catch (_) {}
        }
        if (!tab) {
            const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
            tab = active;
        }
        if (!tab || tab.status !== 'complete') return;

        // 0. QUIET PRE-CHECK (idle fetches only). When we're not already inside
        // a lockdown session, make sure something is actually due before forcing
        // the Anki GUI into review mode — otherwise a finished deck means we
        // flip the user's Anki window to the congrats screen on every poll
        // ("the extension keeps resetting Anki"). Mid-session fetches skip this:
        // Anki is already reviewing, and the GUI can serve learn-ahead cards
        // that the capped stats don't count yet.
        const { lockdownActive: inSession } = await chrome.storage.local.get('lockdownActive');
        if (!inSession) {
            const anythingDue = await deckHasAnythingDue(selectedDeck);
            if (anythingDue === false) {
                console.log("BACKGROUND: Nothing due (quiet check) — skipping GUI fetch.");
                await handleNoCards(tab.id, selectedDeck);
                return;
            }
            if (anythingDue === null) {
                console.warn("BACKGROUND: Anki unreachable during quiet due-check.");
                return;
            }
        }

        // 1. FORCE ANKI INTO REVIEW MODE
        const reviewStarted = await invokeAnkiConnect('guiDeckReview', { name: selectedDeck });
        if (!reviewStarted) {
             console.warn("Could not switch Anki to review mode. Is the deck empty?");
             return;
        }
        
        // INCREASED TIMEOUT: Give Anki 300ms to render the card fully
        await new Promise(r => setTimeout(r, 300)); 

        // 2. ASK ANKI: "WHAT ARE YOU LOOKING AT?"
        const currentCard = await invokeAnkiConnect('guiCurrentCard');

        if (!currentCard || !currentCard.cardId) {
            console.log("BACKGROUND: No card returned (Deck finished?)");
            await handleNoCards(tab.id, selectedDeck);
            return;
        }

        // 3a. Fetch the note's tags + id. guiCurrentCard doesn't include them,
        // so we chain cardsToNotes → notesInfo. Best-effort: if it fails, we
        // just render the card without tags (and without in-place editing).
        let tags = [];
        let noteId = null;
        try {
            const noteIds = await invokeAnkiConnect('cardsToNotes', { cards: [currentCard.cardId] });
            if (noteIds && noteIds.length) {
                noteId = noteIds[0];
                const notes = await invokeAnkiConnect('notesInfo', { notes: noteIds });
                tags = notes?.[0]?.tags || [];
            }
        } catch (e) {
            console.warn('BACKGROUND: tag fetch failed:', e);
        }

        // 3. TRANSFORM FOR YOUR EXTENSION
        const cardObject = {
            cardId: currentCard.cardId,
            noteId,
            question: currentCard.question,
            answer: currentCard.answer,
            css: currentCard.css || "",
            // Card ordinal (AnkiConnect calls it fieldOrder). For cloze cards
            // this is the cloze number - 1; type-in-cloze needs it.
            ord: typeof currentCard.fieldOrder === 'number' ? currentCard.fieldOrder : 0,
            nextReviews: currentCard.nextReviews,
            deckName: currentCard.deckName,
            // Raw note fields ({name: {value, order}}). Needed for: audio
            // filenames ([sound:] only survives in fields), type-in answers,
            // and the in-session field editor.
            fields: currentCard.fields || {},
            tags,
            // Flag to tell content script this is raw HTML from GUI
            isGuiCard: true
        };

        // 4. PROCESS MEDIA
        // We pass 'true' for isGuiCard so the processor knows how to handle paths
        const processedCard = await processCardMedia(cardObject);

        // 5. SAVE & SHOW
        await saveQueue([processedCard]);
        await displayCurrentCard();

    } catch (error) {
        console.error("MirrorScheduler Error:", error);
    } finally {
        isFetching = false;
    }
}

// --- ANSWER LOGIC (ROBUST VERSION) ---
async function answerCard(ease) {
    console.log(`BACKGROUND: Attempting to answer card with ease ${ease}`);
    
    // 1. First, check if we need to "Show Answer" first.
    // In Anki's GUI, you can't rate a card until you see the back.
    // We attempt to answer. If it fails, we try to "Show Answer" first, then answer.
    
    let result = await invokeAnkiConnect('guiAnswerCard', { ease: ease });

    if (result !== true) {
        console.log("BACKGROUND: Direct answer failed. Attempting 'guiShowAnswer' first...");
        
        // Try to show the answer screen
        const showResult = await invokeAnkiConnect('guiShowAnswer');
        
        if (showResult === true) {
            // Wait a tiny bit for the UI to update
            await new Promise(r => setTimeout(r, 150));
            // Try answering again
            result = await invokeAnkiConnect('guiAnswerCard', { ease: ease });
        }
    }

    if (result !== true) {
        console.warn("BACKGROUND: FINAL FAILURE. Could not answer card. Is Anki minimized or stuck?");
        // Force a refresh so the user isn't stuck looking at a stale card
        await fetchAndShowCard(); 
        return;
    }

    console.log("BACKGROUND: Card answered successfully.");

    // Advancing to the next card cuts off any audio still playing from the
    // one just answered (mirrors Anki's own reviewer).
    await stopOffscreenAudio();

    // Track cards finished today. The "logical day" rolls over at 4 AM so a
    // late-night session still counts toward the day it started.
    try {
        const stats = await chrome.storage.local.get(['dailyStats']);
        const now = new Date();
        
        // Shift time back by 4 hours to calculate "Logical Day"
        // (e.g., 3 AM becomes 11 PM previous day, 5 AM becomes 1 AM today)
        const logicalDate = new Date(now.getTime() - 4 * 60 * 60 * 1000).toDateString();
        
        let currentStats = stats.dailyStats || { count: 0, date: logicalDate };

        // If the logical day has changed since the last review, reset counter
        if (currentStats.date !== logicalDate) {
            currentStats = { count: 0, date: logicalDate };
        }

        currentStats.count++;
        await chrome.storage.local.set({ dailyStats: currentStats });
    } catch (e) {
        console.error("Error updating daily stats:", e);
    }

    // 2. Handle Lockdown Quotas
    const { lockdownActive, lockdownCardsCompleted, lockdownTotalCards } = 
        await chrome.storage.local.get(['lockdownActive', 'lockdownCardsCompleted', 'lockdownTotalCards']);

    if (lockdownActive) {
        const newCount = (lockdownCardsCompleted || 0) + 1;

        if (newCount >= lockdownTotalCards) {
            // Branch: blacklist-triggered sessions grant a per-pattern unlock
            // token and exit cleanly — no break-timer cycle, no Anki sync.
            const { blacklistActiveSession } = await chrome.storage.local.get('blacklistActiveSession');
            if (blacklistActiveSession) {
                await grantBlacklistUnlock(blacklistActiveSession);
                await removeLockdownOverlay();
                await saveQueue([]);
                console.log(`BACKGROUND: Blacklist '${blacklistActiveSession.pattern}' unlocked for ${blacklistActiveSession.durationMinutes} min.`);
                return;
            }

            await removeLockdownOverlay();
            // Completing a session pays off any outstanding skip debt, so the
            // next session returns to the normal quota and Emergency Unlock is
            // available again.
            await chrome.storage.local.set({ lockdownCardsCompleted: 0, lockdownActive: false, lockedTabId: null, lockdownDebt: false });

            // Arm the next break timer BEFORE syncing. Sync is a slow round-trip to
            // AnkiWeb and an MV3 service worker can be killed mid-await; if that
            // happened after this point but before the alarm was created, Focus
            // would be left running with no pending session and no way to recover
            // until the schedule block ended. Creating the alarm first closes that
            // window (evaluateSchedule's self-heal is the backstop if it slips).
            const s = await chrome.storage.local.get(['lockdownTimerMinutes', 'lockdownTimerSeconds']);
            const sec = (parseInt(s.lockdownTimerMinutes || 5) * 60) + parseInt(s.lockdownTimerSeconds || 0);
            console.log(`BACKGROUND: Lockdown Quota Met. Starting break timer for ${sec} seconds.`);
            chrome.alarms.create(lockdownAlarmName, { delayInMinutes: sec / 60 });

            // Lockdown cleared — push the reviews back to AnkiWeb.
            console.log("BACKGROUND: Lockdown finished. Triggering Auto-Sync.");
            await invokeAnkiConnect('sync');
            return;
        } else {
            await chrome.storage.local.set({ lockdownCardsCompleted: newCount });
            await broadcastMessageToAllTabs({
                type: 'UPDATE_LOCKDOWN_PROGRESS',
                completed: newCount,
                total: lockdownTotalCards
            });
        }
    }

    // 3. NEXT CARD — but only in Focus/lockdown mode.
    // Lockdown makes the user clear a quota back-to-back, so we immediately queue
    // the next card. Passive mode is the opposite: a card is meant to appear once
    // per interval. Pulling the next card the instant the user answers ignores the
    // timer entirely and floods them with cards ("too fast"). So in passive mode
    // we just clear the answered card and wait for the next scheduled alarm.
    // (`lockdownActive` captured above is still true here only mid-quota — the
    // quota-met case already returned.)
    if (lockdownActive) {
        // Wait for Anki to animate the slide-out, then show the next quota card.
        await new Promise(r => setTimeout(r, 250));
        await fetchAndShowCard();
    } else {
        await saveQueue([]);
        await broadcastMessageToAllTabs({ type: 'HIDE_CARD' });
    }
}

async function handleNoCards(tabId, deck) {
    // A blacklist-gated session that runs out of cards is DONE reviewing —
    // grant the unlock token instead of tearing down into a state where the
    // very next navigation re-triggers the gate and loops the "finished for
    // the day" toast forever.
    const { blacklistActiveSession } = await chrome.storage.local.get('blacklistActiveSession');
    if (blacklistActiveSession) {
        console.log(`BACKGROUND: No cards left mid-blacklist-session — unlocking '${blacklistActiveSession.pattern}'.`);
        await grantBlacklistUnlock(blacklistActiveSession);
        await removeLockdownOverlay();
        await saveQueue([]);
        await sendMessage(tabId, { type: 'NO_CARDS_FOUND', deck: deck });
        return;
    }

    // Tear the lockdown/focus overlay down FIRST, then show the "finished"
    // toast. Otherwise the toast renders inside the still-fullscreen dark
    // overlay and is instantly killed by the DISABLE_LOCKDOWN that
    // stopReviewTimer broadcasts — which is the deck-finished flicker that only
    // cleared on a tab switch.
    await stopReviewTimer();

    // De-dupe the toast: polls/rechecks can land here every minute all day
    // once the deck is finished; one toast per 10 minutes is plenty.
    const { lastNoCardsToastAt = 0 } = await chrome.storage.local.get('lastNoCardsToastAt');
    if (Date.now() - lastNoCardsToastAt < 10 * 60 * 1000) return;
    await chrome.storage.local.set({ lastNoCardsToastAt: Date.now() });
    await sendMessage(tabId, { type: 'NO_CARDS_FOUND', deck: deck });
}

// Lightweight pre-flight: returns true iff Anki currently has a card to show
// for `deckName`. The quiet stats check runs first so a finished deck never
// touches the GUI; only when something appears servable do we do the
// guiDeckReview + guiCurrentCard handshake (which respects daily limits and
// learn-ahead exactly like a real session would).
async function deckHasCardReady(deckName) {
    const anythingDue = await deckHasAnythingDue(deckName);
    if (anythingDue !== true) return false; // false = deck done, null = Anki unreachable

    const reviewStarted = await invokeAnkiConnect('guiDeckReview', { name: deckName });
    if (!reviewStarted) return false;
    await new Promise(r => setTimeout(r, 300));
    const card = await invokeAnkiConnect('guiCurrentCard');
    return !!(card && card.cardId);
}

// --- Media Processor (Crucial Fix for Images) ---
async function processCardMedia(card) {
    // 1. Extract Filenames using Regex
    const imgRegex = /<img[^>]+src=(["'])([^"']+)\1[^>]*>/gi;
    const soundRegex = /\[sound:([^\]]+)\]/g;
    
    const pictureFiles = new Set();
    const audioFiles = [];

    // Scan Question
    let match;
    while ((match = imgRegex.exec(card.question)) !== null) pictureFiles.add(match[2]);
    while ((match = soundRegex.exec(card.question)) !== null) audioFiles.push(match[1]);

    // Scan Answer
    while ((match = imgRegex.exec(card.answer)) !== null) pictureFiles.add(match[2]);
    while ((match = soundRegex.exec(card.answer)) !== null) audioFiles.push(match[1]);

    // Modern Anki strips [sound:...] out of the rendered question/answer HTML
    // and leaves [anki:play:q/a:N] markers instead — the actual filenames only
    // survive in the raw note *fields*. Scan them in field order so the marker
    // indexes resolve. (HTML-scanned files stay first for legacy templates
    // that render raw [sound:] tags.)
    if (card.fields && typeof card.fields === 'object') {
        const ordered = Object.values(card.fields)
            .filter(f => f && typeof f.value === 'string')
            .sort((a, b) => (a.order || 0) - (b.order || 0));
        for (const f of ordered) {
            let m;
            const re = /\[sound:([^\]]+)\]/g;
            while ((m = re.exec(f.value)) !== null) {
                if (!audioFiles.includes(m[1])) audioFiles.push(m[1]);
            }
        }
    }

    card.audio = audioFiles.map(f => ({ filename: f }));
    card.imageDataUrls = {};

    // 2. Fetch Base64 for EVERY image found, going through the in-memory cache first.
    // guiCurrentCard returns filenames like "paste-123.jpg", NOT full paths.
    for (const filename of pictureFiles) {
        const cleanName = decodeURIComponent(filename).split('/').pop();

        let dataUrl = mediaCache.get(cleanName);
        if (!dataUrl) {
            const base64 = await invokeAnkiConnect('retrieveMediaFile', { filename: cleanName });
            if (base64) {
                const ext = cleanName.split('.').pop().toLowerCase();
                const mime = ext === 'svg' ? 'image/svg+xml' : `image/${ext}`;
                dataUrl = `data:${mime};base64,${base64}`;

                if (mediaCache.size >= MEDIA_CACHE_MAX) {
                    const oldest = mediaCache.keys().next().value;
                    if (oldest !== undefined) mediaCache.delete(oldest);
                }
                mediaCache.set(cleanName, dataUrl);
            }
        }

        if (dataUrl) {
            // Store under both raw and decoded keys so the content script's lookup
            // succeeds whether the HTML used encoded or decoded src attrs.
            card.imageDataUrls[filename] = dataUrl;
            card.imageDataUrls[cleanName] = dataUrl;
        }
    }

    return card;
}

// --- Standard Display & Timer Logic ---
async function displayCurrentCard() {
    // Prefer the locked tab — blacklist review and ongoing lockdown both pin
    // the card to a specific tab. Only fall back to the active tab when no
    // session has chosen one.
    const { lockedTabId } = await chrome.storage.local.get('lockedTabId');
    let tab = null;
    if (lockedTabId) {
        try { tab = await chrome.tabs.get(lockedTabId); } catch (_) {}
    }
    if (!tab) {
        const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        tab = active;
    }
    if (!tab || !tab.id || tab.status !== 'complete' || !(tab.url?.startsWith('http'))) return;

    const data = await chrome.storage.local.get('cardQueue');
    const currentQueue = data.cardQueue || [];
    
    if (currentQueue.length === 0) {
        await sendMessage(tab.id, { type: 'HIDE_CARD' });
        return;
    }

    const { lockdownActive } = await chrome.storage.local.get('lockdownActive');
    if (lockdownActive) await chrome.storage.local.set({ lockedTabId: tab.id });

    const card = currentQueue[0];
    await sendMessage(tab.id, { type: 'SHOW_CARD', card: card, queueSize: 1 });
}

// "Card follows you" (Focus mode): the card lives on whichever locked tab the
// user is currently looking at. Re-pin to `tabId`, strip the card from the tab
// that previously held it (keeping that tab's blur overlay so it stays
// blocked), then render the current card here. Falls back to a fresh fetch when
// the queue is momentarily empty (the gap between answering and the next fetch)
// so we never send HIDE_CARD and accidentally unblock the tab.
async function moveCardToTab(tabId) {
    if (!tabId) return;
    const { lockdownActive, lockedTabId } =
        await chrome.storage.local.get(['lockdownActive', 'lockedTabId']);
    if (!lockdownActive) return;
    // NOTE: we intentionally do NOT clear the card off the previous tab here.
    // Leaving it in place means the card is never "nowhere" if the render on
    // the new tab no-ops (e.g. tab not yet 'complete'); the old tab stays a
    // harmless duplicate in the background and gets refreshed by onActivated
    // when revisited.
    await chrome.storage.local.set({ lockedTabId: tabId });
    const { cardQueue = [] } = await chrome.storage.local.get('cardQueue');
    if (cardQueue.length > 0) await displayCurrentCard();
    else await fetchAndShowCard();
}

// Engage one Focus/lockdown session right now: verify Anki has a card, compute
// the quota (doubled when a skip debt is owed), lock the screen, and show the
// first card. If no card is ready, re-arm a 1-minute recheck and return false so
// the session begins as soon as cards come due — otherwise the overlay would
// trap the user with nothing to answer.
async function engageLockdownSession() {
    const { lockdownActive, cardsPerLockdown, selectedDeck, lockdownDebt } =
        await chrome.storage.local.get(['lockdownActive', 'cardsPerLockdown', 'selectedDeck', 'lockdownDebt']);
    if (lockdownActive) return true; // already in a session

    const ready = selectedDeck ? await deckHasCardReady(selectedDeck) : false;
    if (!ready) {
        console.log("BACKGROUND: Lockdown due but no cards available — rechecking in 1 minute.");
        chrome.alarms.create(lockdownAlarmName, { delayInMinutes: 1 });
        return false;
    }

    // Debt penalty: if the user bailed out of a previous session with Emergency
    // Unlock, this session's quota is multiplied. The debt isn't cleared until
    // this bigger session is actually completed (see the quota-met branch in
    // answerCard), so a skip always costs 2× the cards and can't be chained.
    const baseQuota = parseInt(cardsPerLockdown) || 5;
    const totalCards = lockdownDebt
        ? Math.ceil(baseQuota * LOCKDOWN_DEBT_MULTIPLIER)
        : baseQuota;

    await chrome.storage.local.set({
        lockdownActive: true,
        lockdownCardsCompleted: 0,
        lockdownTotalCards: totalCards,
        // Don't inherit a stale pin from a prior session — let the card go to the
        // tab the user is actually on (the content-side claim corrects a wrong
        // active-tab guess).
        lockedTabId: null,
        // Fresh session → user gets their one 15-second break back.
        lockdownPauseUsed: false,
        lockdownPauseUntil: 0
    });
    await injectLockdownOverlay();
    await fetchAndShowCard();
    return true;
}

async function startReviewTimer() {
    // Clear the session alarms but NOT the schedule heartbeat (which must keep
    // ticking to enforce the locked calendar).
    await chrome.alarms.clear(reviewAlarmName);
    await chrome.alarms.clear(lockdownAlarmName);
    await chrome.alarms.clear(autoResumeAlarmName);
    const s = await chrome.storage.local.get([
        'timerMinutes', 'timerSeconds', 'selectedDeck',
        'lockdownEnabled', 'lockdownTimerMinutes', 'lockdownTimerSeconds'
    ]);

    // A locked scheduled block can't be downgraded to Passive — force lockdown.
    if (await isScheduleStopBlocked()) {
        s.lockdownEnabled = true;
        await chrome.storage.local.set({ lockdownEnabled: true });
    }

    if (!s.selectedDeck) {
        console.warn("BACKGROUND: Cannot auto-start; no deck selected.");
        return;
    }

    if (!s.lockdownEnabled) {
        // Passive Mode
        const sec = (parseInt(s.timerMinutes||0)*60) + parseInt(s.timerSeconds||0);
        chrome.alarms.create(reviewAlarmName, { periodInMinutes: Math.max(sec/60, 0.0833) });
        await fetchAndShowCard();
    } else {
        // Lockdown Mode: session-first. Do the group of cards NOW; the interval
        // timer is armed only after the quota is met (see answerCard). Starting
        // with the wait instead made the first card appear a whole interval late
        // and looked like the quota was being ignored.
        await chrome.storage.local.set({ isTimerRunning: true });
        await engageLockdownSession();
        return;
    }
    await chrome.storage.local.set({ isTimerRunning: true });
}

async function stopReviewTimer() {
    await chrome.alarms.clear(reviewAlarmName);
    await chrome.alarms.clear(lockdownAlarmName);
    await saveQueue([]); 
    await chrome.storage.local.set({
        isTimerRunning: false,
        lockdownActive: false,
        lockedTabId: null,
        // Any in-progress blacklist review is abandoned along with the session.
        blacklistActiveSession: null,
    });
    await broadcastMessageToAllTabs({ type: 'HIDE_CARD' });
    await broadcastMessageToAllTabs({ type: 'DISABLE_LOCKDOWN' });
    await stopOffscreenAudio();

    const data = await chrome.storage.local.get(['autoResumeLockdown', 'autoResumeDelay']);
    if (data.autoResumeLockdown) {
        const delay = parseInt(data.autoResumeDelay || 30);
        console.log(`BACKGROUND: Auto-Resume active. Scheduling restart in ${delay} minutes.`);
        chrome.alarms.create(autoResumeAlarmName, { delayInMinutes: delay });
    }
}

async function sendMessage(tabId, message) {
    try { await chrome.tabs.sendMessage(tabId, message); } catch (e) {}
}

// --- Whitelist / Blacklist helpers ---
// Patterns are hostname substrings (case-insensitive). We extract the URL's
// hostname and check whether the pattern appears in it — so "youtube.com"
// matches www.youtube.com / m.youtube.com / music.youtube.com without needing
// wildcards.
function urlHostname(url) {
    if (!url) return '';
    try { return new URL(url).hostname.toLowerCase(); } catch (_) { return ''; }
}
function hostMatchesPattern(host, pattern) {
    if (!host || !pattern) return false;
    return host.includes(String(pattern).toLowerCase());
}
function urlMatchesAnyPattern(url, patterns) {
    if (!Array.isArray(patterns) || patterns.length === 0) return false;
    const host = urlHostname(url);
    if (!host) return false;
    return patterns.some(p => hostMatchesPattern(host, p));
}
function findBlacklistEntry(url, entries) {
    if (!Array.isArray(entries) || entries.length === 0) return null;
    const host = urlHostname(url);
    if (!host) return null;
    return entries.find(e => hostMatchesPattern(host, e.pattern)) || null;
}

// Resolve when a tab reaches status:'complete' (or immediately if it already
// is). Bounded to `timeoutMs` so a tab that never finishes loading doesn't
// strand the blacklist session.
function waitForTabComplete(tabId, timeoutMs = 15000) {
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

async function broadcastMessageToAllTabs(message) {
    const tabs = await chrome.tabs.query({ url: ["http://*/*", "https://*/*"] });
    for (const tab of tabs) sendMessage(tab.id, message);
}

async function injectLockdownOverlay() {
    const { lockdownWhitelist = [] } = await chrome.storage.local.get('lockdownWhitelist');
    const tabs = await chrome.tabs.query({ url: ["http://*/*", "https://*/*"], discarded: false });
    for (const tab of tabs) {
        if (urlMatchesAnyPattern(tab.url, lockdownWhitelist)) continue;
        sendMessage(tab.id, { type: 'ENABLE_LOCKDOWN' });
    }
}

// Trigger a forced-review session because the user navigated to a blacklisted
// site. We piggyback on the lockdown machinery (same overlay, same answer
// flow, same progress UI) but tag the session via `blacklistActiveSession` so
// answerCard knows to grant a per-pattern unlock token instead of starting the
// usual inter-lockdown break timer.
async function startBlacklistReview(tabId, entry) {
    // Pre-flight: if the user has nothing left to review, there is nothing to
    // gate the site behind. Grant the unlock instead of trapping them in an
    // empty session that instantly ends in a "finished for the day" toast and
    // re-triggers on the next navigation (the endless-loop bug).
    const { selectedDeck } = await chrome.storage.local.get('selectedDeck');
    const due = await deckHasAnythingDue(selectedDeck);
    if (due === false) {
        console.log(`BACKGROUND: Blacklist '${entry.pattern}' — deck finished; granting ${entry.durationMinutes} min unlock without a session.`);
        await grantBlacklistUnlock({ pattern: entry.pattern, durationMinutes: entry.durationMinutes });
        return;
    }
    if (due === null) {
        // Anki closed / no deck selected: we can't serve cards, so a session
        // would just be a blank locked page. Short grace instead of a trap;
        // the gate re-arms once Anki is back.
        console.warn(`BACKGROUND: Blacklist '${entry.pattern}' — Anki unreachable or no deck; granting 5 min grace.`);
        await grantBlacklistUnlock({ pattern: entry.pattern, durationMinutes: 5 });
        return;
    }

    console.log(`BACKGROUND: Blacklist hit on tab ${tabId}: ${entry.pattern} (quota ${entry.quota}, unlock ${entry.durationMinutes}m).`);
    await chrome.storage.local.set({
        lockdownActive: true,
        lockdownCardsCompleted: 0,
        lockdownTotalCards: entry.quota,
        lockdownPauseUsed: false,
        lockdownPauseUntil: 0,
        lockedTabId: tabId,
        blacklistActiveSession: {
            pattern: entry.pattern,
            durationMinutes: entry.durationMinutes,
            triggeringTabId: tabId,
        }
    });
    // injectLockdownOverlay catches *other* tabs immediately. The triggering
    // tab is still loading at this point, so its content script isn't ready
    // yet — we wait for it to finish before sending its overlay + card.
    await injectLockdownOverlay();
    await waitForTabComplete(tabId);
    sendMessage(tabId, { type: 'ENABLE_LOCKDOWN' });
    // Tiny breather so the content script's message listener is wired before
    // SHOW_CARD lands.
    await new Promise(r => setTimeout(r, 100));
    await fetchAndShowCard();
}

async function removeLockdownOverlay() {
    await broadcastMessageToAllTabs({ type: 'DISABLE_LOCKDOWN' });
    await chrome.storage.local.set({ lockdownActive: false });
    await getOrCreateOffscreenDocument();
    // Bundled, license-free chime (see docs/ARCHITECTURE.md §8 — no remote assets).
    chrome.runtime.sendMessage({ type: 'PLAY_AUDIO', src: chrome.runtime.getURL('assets/chime.wav') });
}

async function getOrCreateOffscreenDocument() {
  const existingContexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (existingContexts.length > 0) return;
  try {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['AUDIO_PLAYBACK'],
      justification: 'Anki Audio',
    });
  } catch (e) {
    // Two playback paths can reach here almost simultaneously (e.g. the
    // "session done" chime and a tapped audio button). The getContexts check
    // above isn't atomic, so the loser hits "Only a single offscreen document
    // may be created" — which is benign, the document exists either way.
    // Re-throw anything else.
    if (!/single offscreen document/i.test(String(e?.message || e))) throw e;
  }
}

// ---- Audio helpers (offscreen playback) ----
function audioMimeFor(filename) {
    const ext = filename.split('.').pop().toLowerCase();
    return ext === 'mp3' ? 'audio/mpeg'
         : ext === 'm4a' ? 'audio/mp4'
         : ext === 'oga' || ext === 'opus' ? 'audio/ogg'
         : `audio/${ext}`;
}

// Resolve an Anki media filename to a playable data: URL via AnkiConnect's
// retrieveMediaFile, going through the shared in-memory cache.
async function getAudioDataUrl(filename) {
    const cleanName = decodeURIComponent(filename).split('/').pop();
    let dataUrl = mediaCache.get(cleanName);
    if (dataUrl) return dataUrl;

    const base64 = await invokeAnkiConnect('retrieveMediaFile', { filename: cleanName });
    if (!base64) {
        console.warn('BACKGROUND: AnkiConnect could not retrieve audio file:', cleanName);
        return null;
    }
    dataUrl = `data:${audioMimeFor(cleanName)};base64,${base64}`;
    if (mediaCache.size >= MEDIA_CACHE_MAX) {
        const oldest = mediaCache.keys().next().value;
        if (oldest !== undefined) mediaCache.delete(oldest);
    }
    mediaCache.set(cleanName, dataUrl);
    return dataUrl;
}

// Resolve a list of filenames and hand them to the offscreen document as one
// playlist (it plays them back-to-back, replacing whatever was playing).
async function playAudioFiles(filenames) {
    const srcs = [];
    for (const f of filenames || []) {
        if (!f) continue;
        const u = await getAudioDataUrl(f);
        if (u) srcs.push(u);
    }
    if (!srcs.length) return;
    await getOrCreateOffscreenDocument();
    chrome.runtime.sendMessage({ type: 'PLAY_AUDIO', srcs });
}

async function stopOffscreenAudio() {
    // Don't create an offscreen doc just to tell it to be quiet.
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (contexts.length > 0) chrome.runtime.sendMessage({ type: 'STOP_AUDIO' });
}

// Autoplay dedupe: card re-renders (tab switches in "card follows you" mode,
// re-shows after edits) must not replay the audio. Keyed on cardId + side.
// In-memory is fine — a worker restart replaying once is harmless.
let lastAutoplayKey = null;

// Undo the last review. Anki performs the undo asynchronously, so guiUndo
// returning true only means "undo started" — poll guiCurrentCard until the
// card on screen actually changes (bounded) before re-fetching. Re-fetching
// immediately used to grab the same still-current card, which made Ctrl+Z
// look like it did nothing.
async function undoLastAnswer() {
    const { cardQueue = [] } = await chrome.storage.local.get('cardQueue');
    const beforeId = cardQueue[0]?.cardId ?? null;

    const result = await invokeAnkiConnect('guiUndo');
    if (!result) {
        console.warn("BACKGROUND: guiUndo returned no result (nothing to undo?)");
        return;
    }

    for (let i = 0; i < 10; i++) {
        await new Promise(r => setTimeout(r, 150));
        const cur = await invokeAnkiConnect('guiCurrentCard');
        if (cur && cur.cardId && cur.cardId !== beforeId) break;
    }

    // Undoing "un-answers" a card, so give the quota point back — otherwise
    // the user pays one extra card for every undo.
    const { lockdownActive, lockdownCardsCompleted, lockdownTotalCards } =
        await chrome.storage.local.get(['lockdownActive', 'lockdownCardsCompleted', 'lockdownTotalCards']);
    if (lockdownActive && (lockdownCardsCompleted || 0) > 0) {
        const newCount = lockdownCardsCompleted - 1;
        await chrome.storage.local.set({ lockdownCardsCompleted: newCount });
        await broadcastMessageToAllTabs({
            type: 'UPDATE_LOCKDOWN_PROGRESS',
            completed: newCount,
            total: lockdownTotalCards
        });
    }

    await stopOffscreenAudio();
    await fetchAndShowCard();
}

// --- EVENT LISTENERS ---
// ---- Focus Schedule enforcement (When2Meet grid → auto lockdown) ----
// `focusSchedule` is a [7][48] boolean grid (day = getDay(), slot = 30 min).
// A filled slot forces Focus on and refuses manual stops regardless of the
// lock — Emergency Unlock is the only escape, and it frees exactly one cycle
// (the next cycle then runs at 2× debt). `scheduleLocked` is a stronger opt-in
// tier: a 3-day commitment that also freezes the grid so you can't edit blocks
// away or un-lock early.

function currentSlotIsBlack(schedule, date = new Date()) {
    if (!Array.isArray(schedule) || schedule.length !== 7) return false;
    const slot = date.getHours() * 2 + (date.getMinutes() >= 30 ? 1 : 0);
    const day = schedule[date.getDay()];
    return !!(day && day[slot]);
}

// True iff a manual Stop should be refused right now. A filled schedule slot
// always refuses Stop — Emergency Unlock is the only bail. No longer gated on
// `scheduleLocked` (which now only governs the 3-day grid-edit freeze).
async function isScheduleStopBlocked() {
    const st = await chrome.storage.local.get(['focusSchedule', 'scheduleEmergencyUntil']);
    if (st.scheduleEmergencyUntil && Date.now() < st.scheduleEmergencyUntil) return false;
    return currentSlotIsBlack(st.focusSchedule);
}

// Reconcile actual Focus state with the schedule. Focus engages during any
// filled slot whenever a schedule exists — the lock is NOT required for that
// (the lock only governs whether you may manually stop). Runs every minute, on
// startup, and whenever the schedule/lock changes.
async function evaluateSchedule() {
    const st = await chrome.storage.local.get([
        'focusSchedule', 'scheduleEngaged',
        'scheduleEmergencyUntil', 'isTimerRunning', 'selectedDeck',
        'lockdownActive'
    ]);

    const hasSchedule = Array.isArray(st.focusSchedule) &&
        st.focusSchedule.some(d => Array.isArray(d) && d.some(Boolean));
    if (!hasSchedule || !st.selectedDeck) {
        if (st.scheduleEngaged) {
            await chrome.storage.local.set({ scheduleEngaged: false });
            await stopReviewTimer();
        }
        return;
    }

    const reprieved = st.scheduleEmergencyUntil && Date.now() < st.scheduleEmergencyUntil;
    const shouldEngage = currentSlotIsBlack(st.focusSchedule) && !reprieved;

    if (shouldEngage) {
        // "Engaged" must mean a card is on screen (lockdownActive) OR a timer
        // alarm is actually pending — NOT a bare isTimerRunning flag, which can
        // be stale. The killer case: an MV3 service worker dies mid-`sync` after
        // a session ends but before the next break alarm is armed, leaving
        // isTimerRunning=true with no alarm and no session. Trusting the flag
        // would keep Focus "locked but dead" until the block ended, so we verify
        // a real alarm/session exists and re-arm the timer when it doesn't.
        const alarmAlive = !!st.lockdownActive ||
            !!(await chrome.alarms.get(lockdownAlarmName)) ||
            !!(await chrome.alarms.get(reviewAlarmName));
        if (!st.scheduleEngaged || !alarmAlive) {
            await chrome.storage.local.set({ scheduleEngaged: true, lockdownEnabled: true });
            await startReviewTimer();
        }
    } else if (st.scheduleEngaged) {
        await chrome.storage.local.set({ scheduleEngaged: false });
        await stopReviewTimer();
        await chrome.alarms.clear(autoResumeAlarmName); // don't let auto-resume fight the schedule
    }
}

// Emergency Unlock: skip the current Focus *cycle* and pay for it. This frees
// you for one cycle (one break-timer), NOT for the rest of the scheduled block.
// The schedule grid is never touched — it remains the macro on/off switch:
//   • If the filled block is still active when the break ends, the next cycle
//     engages at 2× cards (lockdownDebt) and can't be skipped until completed.
//   • If the block ends during the break, the schedule heartbeat tears Focus
//     down on time, exactly as it would normally.
async function emergencyUnlock() {
    const st = await chrome.storage.local.get([
        'focusSchedule', 'lockdownDebt',
        'lockdownTimerMinutes', 'lockdownTimerSeconds',
    ]);
    if (st.lockdownDebt) return; // already owed — can't chain skips

    await chrome.storage.local.set({
        lockdownActive: false,
        lockdownCardsCompleted: 0,
        blacklistActiveSession: null,
        lockdownDebt: true,
        scheduleEmergencyUntil: 0, // clear any stale block-length reprieve
    });

    // Drop the current card/overlay (the "unlock"), then re-arm the next cycle
    // ourselves rather than leaning on a reprieve — keeps it to exactly one cycle.
    await stopReviewTimer();
    await chrome.alarms.clear(autoResumeAlarmName);

    // One cycle of freedom = one break-timer. Floored at 60s; parsed so a legit
    // 0-minute setting isn't clobbered to the 5-minute default.
    const mm = parseInt(st.lockdownTimerMinutes, 10);
    const ss = parseInt(st.lockdownTimerSeconds, 10);
    const breakSec = (Number.isFinite(mm) ? mm : 5) * 60 + (Number.isFinite(ss) ? ss : 0);
    const breakMin = Math.max(breakSec, 60) / 60;

    // When inside a filled block, mark the schedule "engaged" so its heartbeat
    // treats this as a normal between-cycles break and leaves our alarm alone
    // (instead of re-arming it). Outside a schedule, the alarm just drives the
    // next manual cycle. Either way the next session reads the 2× debt.
    const inBlock = currentSlotIsBlack(st.focusSchedule);
    await chrome.storage.local.set({
        lockdownEnabled: true,
        isTimerRunning: true,
        ...(inBlock ? { scheduleEngaged: true } : {}),
    });
    chrome.alarms.create(lockdownAlarmName, { delayInMinutes: breakMin });
}

async function handleAutoStart() {
    // Keep the schedule-enforcement heartbeat alive across restarts.
    chrome.alarms.create(scheduleAlarmName, { periodInMinutes: 1 });
    await evaluateSchedule();

    const data = await chrome.storage.local.get(['alwaysOnLockdown', 'selectedDeck']);
    if (data.alwaysOnLockdown && data.selectedDeck) {
        await chrome.storage.local.set({ lockdownEnabled: true });
        await startReviewTimer();
    }
}

chrome.runtime.onStartup.addListener(handleAutoStart);
chrome.runtime.onInstalled.addListener(handleAutoStart);

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    (async () => {
        if (request.type === 'START_TIMER') await startReviewTimer();
        else if (request.type === 'STOP_TIMER') {
            // A filled schedule block forbids manual stops — Emergency Unlock is
            // the only way out (see EMERGENCY_UNLOCK).
            if (await isScheduleStopBlocked()) {
                console.log('BACKGROUND: Stop ignored — schedule block active.');
            } else {
                await stopReviewTimer();
            }
        }
        else if (request.type === 'EMERGENCY_UNLOCK') await emergencyUnlock();
        else if (request.type === 'SCHEDULE_UPDATED') {
            chrome.alarms.create(scheduleAlarmName, { periodInMinutes: 1 });
            await evaluateSchedule();
        }
        else if (request.type === 'ANSWER_CARD') await answerCard(request.ease);
        else if (request.type === 'SHOW_CARD_NOW') await fetchAndShowCard();
        else if (request.type === 'REQUEST_CARD_HERE') await moveCardToTab(sender.tab?.id);
        else if (request.type === 'PLAY_AUDIO_IN_BACKGROUND') {
            // Single-file playback (audio button click). Replaces the queue.
            const filename = request.filename || request.src;
            if (filename) await playAudioFiles([filename]);
        }
        else if (request.type === 'PLAY_AUDIO_LIST') {
            // Replay request (R shortcut): play these files as one playlist.
            await playAudioFiles(request.filenames || []);
        }
        else if (request.type === 'AUTOPLAY_CARD_AUDIO') {
            // Fired by the content script when a card side renders. Deduped so
            // overlay re-renders (tab switches, edits) don't replay.
            const key = `${request.cardId}:${request.side}`;
            if (key === lastAutoplayKey) return;
            const { autoPlayAudio } = await chrome.storage.local.get('autoPlayAudio');
            if (autoPlayAudio === false) return; // default ON, like Anki
            lastAutoplayKey = key;
            await playAudioFiles(request.filenames);
        }
        else if (request.type === 'STOP_AUDIO') {
            await stopOffscreenAudio();
        }
        else if (request.type === 'UPDATE_NOTE_FIELDS') {
            // In-session typo fixing: write the edited fields back to the note,
            // then re-fetch so the overlay reflects the change.
            const ok = await invokeAnkiConnectOk('updateNoteFields', {
                note: { id: request.noteId, fields: request.fields || {} }
            });
            if (ok) {
                await new Promise(r => setTimeout(r, 150));
                await fetchAndShowCard();
            }
            sendResponse({ ok });
        }
        else if (request.type === 'CANCEL_AUTO_RESUME') {
            await chrome.alarms.clear(autoResumeAlarmName);
        }
        else if (request.type === 'UNDO_ANSWER') {
            await undoLastAnswer();
        }
    })();
    // Keep the message port open for handlers that respond asynchronously
    // (UPDATE_NOTE_FIELDS).
    return true;
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
    if (alarm.name === reviewAlarmName) {
        await fetchAndShowCard();
    } else if (alarm.name === lockdownAlarmName) {
        // The interval elapsed — start the next Focus session (same path used to
        // start the first session immediately on "Start Focus Mode").
        await engageLockdownSession();
    }
    else if (alarm.name === autoResumeAlarmName) {
        await chrome.storage.local.set({ lockdownEnabled: true });
        await startReviewTimer();
    }
    else if (alarm.name === scheduleAlarmName) {
        await evaluateSchedule();
    }
});

// Re-evaluate per-tab lockdown state on every navigation, and trigger forced
// review when the user lands on a blacklisted host. Fires on both URL change
// (early; some messages may no-op if content script isn't loaded yet) and
// status:'complete' (late; content script is ready).
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
    if (!changeInfo.url && changeInfo.status !== 'complete') return;
    const url = changeInfo.url || tab?.url;
    if (!url || !/^https?:\/\//i.test(url)) return;

    const state = await chrome.storage.local.get([
        'lockdownActive',
        'lockdownWhitelist',
        'blacklistEntries',
        'blacklistUnlocks',
        'blacklistActiveSession',
    ]);
    const whitelist = state.lockdownWhitelist || [];

    // 1. Whitelist re-evaluation: keep the overlay in sync with the tab's
    //    current URL whenever lockdown is active.
    if (state.lockdownActive) {
        if (urlMatchesAnyPattern(url, whitelist)) {
            sendMessage(tabId, { type: 'DISABLE_LOCKDOWN' });
        } else if (changeInfo.status === 'complete') {
            sendMessage(tabId, { type: 'ENABLE_LOCKDOWN' });
        }
        // Don't stack a blacklist session on top of an existing lockdown.
        return;
    }

    // 2. Blacklist enforcement: only check when nothing else is gating the
    //    user. The active-session guard prevents triggering during the
    //    review itself.
    if (state.blacklistActiveSession) return;

    const entry = findBlacklistEntry(url, state.blacklistEntries);
    if (!entry) return;

    const unlocks = state.blacklistUnlocks || {};
    if ((unlocks[entry.pattern] || 0) > Date.now()) return;

    await startBlacklistReview(tabId, entry);
});

// ---- Image Occlusion editor entry points ----
// Right-click an image (or the page) → open the IO editor tab with the image
// stashed in storage. The editor page (io-editor.js) talks to AnkiConnect
// directly to store media + create the notes, mirroring how popup.js works.
const IO_MENU_IMAGE = 'anki-io-from-image';
const IO_MENU_PAGE = 'anki-io-from-page';

function setupContextMenus() {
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
chrome.runtime.onInstalled.addListener(setupContextMenus);

// First-run onboarding: open the setup wizard once on real installs. Unpacked
// reloads and version updates fire reason 'update', so they never re-open it;
// the setupCompletedAt flag guards against duplicate tabs on the same install.
chrome.runtime.onInstalled.addListener(async (details) => {
    if (details.reason !== 'install') return;
    const { setupCompletedAt } = await chrome.storage.local.get('setupCompletedAt');
    if (!setupCompletedAt) {
        chrome.tabs.create({ url: chrome.runtime.getURL('setup.html') });
    }
});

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

if (chrome.contextMenus) {
    chrome.contextMenus.onClicked.addListener(async (info, tab) => {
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
            console.error('BACKGROUND: IO editor open failed:', e);
            // Open the editor anyway with an error note — it offers paste/upload
            // as a fallback, which beats silently doing nothing.
            await openIoEditor({
                dataUrl: null,
                error: String(e?.message || e),
                pageUrl: tab?.url || '',
                createdAt: Date.now(),
            });
        }
    });
}

chrome.tabs.onActivated.addListener(async (activeInfo) => {
    const { lockdownActive, lockedTabId, lockdownWhitelist = [] } =
        await chrome.storage.local.get(['lockdownActive', 'lockedTabId', 'lockdownWhitelist']);
    if (!lockdownActive || activeInfo.tabId === lockedTabId) return;

    let newTab = null;
    try {
        newTab = await chrome.tabs.get(activeInfo.tabId);
    } catch (_) { return; /* tab disappeared between activation and lookup */ }

    // Whitelisted tabs are the user's chosen exemptions — leave them alone.
    if (urlMatchesAnyPattern(newTab?.url, lockdownWhitelist)) return;

    // Card follows the user: on a normal page, hand the card to the tab they
    // just switched to (moveCardToTab clears the old tab and renders here).
    // On a page we can't inject into (chrome://, the web store, etc.) we can't
    // show the overlay, so fall back to the old behaviour and pull them back to
    // the card tab — no escape hatch.
    const injectable = newTab.url && /^https?:\/\//i.test(newTab.url);
    if (injectable) {
        sendMessage(activeInfo.tabId, { type: 'ENABLE_LOCKDOWN' });
        await moveCardToTab(activeInfo.tabId);
    } else if (lockedTabId) {
        try { await chrome.tabs.update(lockedTabId, { active: true }); } catch (_) {}
    }
});