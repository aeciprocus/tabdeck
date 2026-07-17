// background/session.js — the review-session flows: fetching/showing cards,
// answering, quota accounting, session start/stop, undo. This is the module
// the Phase-1b state machine will grow out of; for now it keeps the legacy
// storage keys byte-for-byte (see docs/ARCHITECTURE.md Phase 1).
import { MSG } from '../shared/messages.js';
import {
    forceDeckReview, getCurrentCardAfterReview, fetchNoteMeta,
    answerViaGui, undoViaGui, syncCollection, deckHasAnythingDue,
} from './anki/mirror.js';
import { processCardMedia } from './anki/media.js';
import { stopOffscreenAudio } from './audio.js';
import { sendMessage, broadcastMessageToAllTabs } from './tabs.js';
import {
    reviewAlarmName, lockdownAlarmName, autoResumeAlarmName, armScheduleHeartbeat,
} from './scheduler.js';
import { engageLockdownSession, removeLockdownOverlay } from './modes/lockdown.js';
import { grantBlacklistUnlock } from './modes/blacklist.js';
import { isScheduleStopBlocked, evaluateSchedule } from './modes/schedule.js';

// *** Global Fetch Lock ***
let isFetching = false;

// --- Queue Management (Simplified for Mirror Mode) ---
export async function saveQueue(queue) {
    await chrome.storage.local.set({ cardQueue: queue });
}

// --- MIRROR MODE SCHEDULER ---
export async function fetchAndShowCard() {
    if (isFetching) return;

    try {
        isFetching = true;
        console.log("SESSION: Mirror Scheduler Fetch called.");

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
                console.log("SESSION: Nothing due (quiet check) — skipping GUI fetch.");
                await handleNoCards(tab.id, selectedDeck);
                return;
            }
            if (anythingDue === null) {
                console.warn("SESSION: Anki unreachable during quiet due-check.");
                return;
            }
        }

        // 1. FORCE ANKI INTO REVIEW MODE
        const reviewStarted = await forceDeckReview(selectedDeck);
        if (!reviewStarted) {
             console.warn("Could not switch Anki to review mode. Is the deck empty?");
             return;
        }

        // 2. ASK ANKI: "WHAT ARE YOU LOOKING AT?" (polls until the reviewer
        // has actually rendered a card — see getCurrentCardAfterReview).
        const currentCard = await getCurrentCardAfterReview();

        if (!currentCard) {
            console.log("SESSION: No card returned (Deck finished?)");
            await handleNoCards(tab.id, selectedDeck);
            return;
        }

        // 3a. Note tags + id (best-effort; card renders without them on failure).
        const { noteId, tags } = await fetchNoteMeta(currentCard.cardId);

        // 3. TRANSFORM FOR THE EXTENSION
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

// Track cards finished today. The "logical day" rolls over at 4 AM so a
// late-night session still counts toward the day it started.
async function recordDailyReview() {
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
}

// --- ANSWER LOGIC (ROBUST VERSION) ---
export async function answerCard(ease) {
    console.log(`SESSION: Attempting to answer card with ease ${ease}`);

    const answered = await answerViaGui(ease);
    if (!answered) {
        console.warn("SESSION: FINAL FAILURE. Could not answer card. Is Anki minimized or stuck?");
        // Force a refresh so the user isn't stuck looking at a stale card
        await fetchAndShowCard();
        return;
    }

    console.log("SESSION: Card answered successfully.");

    // Advancing to the next card cuts off any audio still playing from the
    // one just answered (mirrors Anki's own reviewer).
    await stopOffscreenAudio();

    await recordDailyReview();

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
                console.log(`SESSION: Blacklist '${blacklistActiveSession.pattern}' unlocked for ${blacklistActiveSession.durationMinutes} min.`);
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
            console.log(`SESSION: Lockdown Quota Met. Starting break timer for ${sec} seconds.`);
            chrome.alarms.create(lockdownAlarmName, { delayInMinutes: sec / 60 });

            // Lockdown cleared — push the reviews back to AnkiWeb.
            console.log("SESSION: Lockdown finished. Triggering Auto-Sync.");
            await syncCollection();
            return;
        } else {
            await chrome.storage.local.set({ lockdownCardsCompleted: newCount });
            await broadcastMessageToAllTabs({
                type: MSG.UPDATE_LOCKDOWN_PROGRESS,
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
        await broadcastMessageToAllTabs({ type: MSG.HIDE_CARD });
    }
}

export async function handleNoCards(tabId, deck) {
    // A blacklist-gated session that runs out of cards is DONE reviewing —
    // grant the unlock token instead of tearing down into a state where the
    // very next navigation re-triggers the gate and loops the "finished for
    // the day" toast forever.
    const { blacklistActiveSession } = await chrome.storage.local.get('blacklistActiveSession');
    if (blacklistActiveSession) {
        console.log(`SESSION: No cards left mid-blacklist-session — unlocking '${blacklistActiveSession.pattern}'.`);
        await grantBlacklistUnlock(blacklistActiveSession);
        await removeLockdownOverlay();
        await saveQueue([]);
        await sendMessage(tabId, { type: MSG.NO_CARDS_FOUND, deck: deck });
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
    await sendMessage(tabId, { type: MSG.NO_CARDS_FOUND, deck: deck });
}

// --- Standard Display & Timer Logic ---
export async function displayCurrentCard() {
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
        await sendMessage(tab.id, { type: MSG.HIDE_CARD });
        return;
    }

    const { lockdownActive } = await chrome.storage.local.get('lockdownActive');
    if (lockdownActive) await chrome.storage.local.set({ lockedTabId: tab.id });

    const card = currentQueue[0];
    await sendMessage(tab.id, { type: MSG.SHOW_CARD, card: card, queueSize: 1 });
}

// "Card follows you" (Focus mode): the card lives on whichever locked tab the
// user is currently looking at. Re-pin to `tabId`, strip the card from the tab
// that previously held it (keeping that tab's blur overlay so it stays
// blocked), then render the current card here. Falls back to a fresh fetch when
// the queue is momentarily empty (the gap between answering and the next fetch)
// so we never send HIDE_CARD and accidentally unblock the tab.
export async function moveCardToTab(tabId) {
    if (!tabId) return;
    const { lockdownActive } =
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

export async function startReviewTimer() {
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
        console.warn("SESSION: Cannot auto-start; no deck selected.");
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

export async function stopReviewTimer() {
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
    await broadcastMessageToAllTabs({ type: MSG.HIDE_CARD });
    await broadcastMessageToAllTabs({ type: MSG.DISABLE_LOCKDOWN });
    await stopOffscreenAudio();

    const data = await chrome.storage.local.get(['autoResumeLockdown', 'autoResumeDelay']);
    if (data.autoResumeLockdown) {
        const delay = parseInt(data.autoResumeDelay || 30);
        console.log(`SESSION: Auto-Resume active. Scheduling restart in ${delay} minutes.`);
        chrome.alarms.create(autoResumeAlarmName, { delayInMinutes: delay });
    }
}

// Undo the last review, giving back the quota point it cost.
export async function undoLastAnswer() {
    const { cardQueue = [] } = await chrome.storage.local.get('cardQueue');
    const beforeId = cardQueue[0]?.cardId ?? null;

    const undone = await undoViaGui(beforeId);
    if (!undone) return;

    // Undoing "un-answers" a card, so give the quota point back — otherwise
    // the user pays one extra card for every undo.
    const { lockdownActive, lockdownCardsCompleted, lockdownTotalCards } =
        await chrome.storage.local.get(['lockdownActive', 'lockdownCardsCompleted', 'lockdownTotalCards']);
    if (lockdownActive && (lockdownCardsCompleted || 0) > 0) {
        const newCount = lockdownCardsCompleted - 1;
        await chrome.storage.local.set({ lockdownCardsCompleted: newCount });
        await broadcastMessageToAllTabs({
            type: MSG.UPDATE_LOCKDOWN_PROGRESS,
            completed: newCount,
            total: lockdownTotalCards
        });
    }

    await stopOffscreenAudio();
    await fetchAndShowCard();
}

// Startup: keep the schedule heartbeat alive across restarts, then apply
// always-on lockdown if configured.
export async function handleAutoStart() {
    armScheduleHeartbeat();
    await evaluateSchedule();

    const data = await chrome.storage.local.get(['alwaysOnLockdown', 'selectedDeck']);
    if (data.alwaysOnLockdown && data.selectedDeck) {
        await chrome.storage.local.set({ lockdownEnabled: true });
        await startReviewTimer();
    }
}
