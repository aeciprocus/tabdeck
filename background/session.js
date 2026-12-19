// background/session.js — the review-session flows: fetching/showing cards,
// answering, quota accounting, session start/stop, undo. All volatile session
// state goes through session-state.js (atomic doc + legacy mirrors); the
// direct storage calls left here are for non-session keys only (cardQueue,
// dailyStats, settings).
import { MSG } from '../shared/messages.js';
import {
    getOrStartReview, fetchNoteMeta,
    answerViaGui, undoViaGui, syncCollection, deckHasAnythingDue, reviewStartFailed
} from './anki/mirror.js';
import { processCardMedia } from './anki/media.js';
import { stopOffscreenAudio, resetAutoplayDedupe } from './audio.js';
import { sendMessage, broadcastMessageToAllTabs } from './tabs.js';
import {
    reviewAlarmName, lockdownAlarmName, autoResumeAlarmName, armScheduleHeartbeat,
} from './scheduler.js';
import { engageLockdownSession, removeLockdownOverlay } from './modes/lockdown.js';
import { grantBlacklistUnlock } from './modes/blacklist.js';
import { isScheduleStopBlocked, evaluateSchedule } from './modes/schedule.js';
import { activeFocusSettings } from './modes/focus-settings.js';
import { getSession, updateSession } from './session-state.js';
import { isDisclosureAccepted } from './disclosure.js';
import { urlMatchesAnyPattern } from '../shared/url-match.js';

// *** Global Fetch Lock ***
// Holds the in-flight fetch so callers can either drop (pollers: another
// refresh is already on its way) or queue behind it (user-initiated advances,
// which need a fetch that starts AFTER their own Anki mutation landed).
let fetchInFlight = null;

// Anki's reviewer is single-threaded and its answer/undo ops settle on a
// background thread after the call returns, so overlapping them is what
// crashes it (see mirror.js). Every reviewer mutation — answer AND undo —
// runs through this chain, one at a time.
let reviewerChain = Promise.resolve();
function serializeReviewerOp(fn) {
    // .then(fn, fn): a failed op must not wedge the queue behind it.
    const run = reviewerChain.then(fn, fn);
    reviewerChain = run.then(() => {}, () => {});
    return run;
}

// The card most recently rated, kept briefly so ANY fetch that races the
// advance — a card-follows-you tab switch, an alarm poll — excludes it like
// answerCard's own fetch does, instead of re-serving the card the user just
// rated. Cleared by undo, the one flow that legitimately returns to it.
let recentAnswer = null; // { cardId, at }
const RECENT_ANSWER_WINDOW_MS = 2000;

// The undo landing check (undoViaGui) needs the answered card + time, and the
// MV3 worker can die between an answer and the Ctrl+Z that undoes it — so a
// persisted twin of recentAnswer backs the module variable. TTL'd on read: a
// leftover from yesterday must not drive today's landing verification.
const LAST_ANSWER_TTL_MS = 6 * 60 * 60 * 1000;
const ANSWER_LOG_MAX = 20;

// --- Queue Management (Simplified for Mirror Mode) ---
export async function saveQueue(queue) {
    await chrome.storage.local.set({ cardQueue: queue });
}

// --- MIRROR MODE SCHEDULER ---
// `justAnsweredCardId` lets the guiCurrentCard poll tell "Anki hasn't advanced
// yet" apart from "here is the next card", which is what allows it to poll
// immediately instead of pre-sleeping. Only answerCard passes it — every other
// caller (session start, undo, re-render after an edit) legitimately wants
// whatever card the reviewer is on, including the current one.
// `wait: true` — the caller just mutated Anki's reviewer (answered, undid) and
// MUST end up rendering the result. Dropping those is invisible: the display
// keeps the stale card and the real one only appears on some later fetch.
// Pollers leave it false and drop, since a refresh is already on its way.
export async function fetchAndShowCard(justAnsweredCardId = null, { wait = false } = {}) {
    if (fetchInFlight) {
        if (!wait) return;
        try { await fetchInFlight; } catch (_) {}
    }
    const run = doFetchAndShowCard(justAnsweredCardId);
    fetchInFlight = run;
    try {
        return await run;
    } finally {
        if (fetchInFlight === run) fetchInFlight = null;
    }
}

async function doFetchAndShowCard(justAnsweredCardId) {
    try {
        console.log("SESSION: Mirror Scheduler Fetch called.");

        // Callers that don't know an answer just happened (tab switches,
        // alarms) still must not re-serve the just-rated card.
        if (justAnsweredCardId === null && recentAnswer &&
            Date.now() - recentAnswer.at < RECENT_ANSWER_WINDOW_MS) {
            justAnsweredCardId = recentAnswer.cardId;
        }

        const [{ selectedDeck }, session] = await Promise.all([
            chrome.storage.local.get('selectedDeck'), getSession(),
        ]);
        if (!selectedDeck) return;

        // Prefer the locked tab (set by lockdown start / blacklist review) so
        // we don't lose the card to whichever tab happens to be active right
        // now. Fall back to the active tab for passive mode.
        let tab = null;
        if (session.lockedTabId) {
            try { tab = await chrome.tabs.get(session.lockedTabId); } catch (_) {}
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
        const inSession = session.lockdownActive;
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

        // 1+2. ASK ANKI "WHAT ARE YOU LOOKING AT?", forcing review mode only if
        // it isn't already showing a card. Never force it unconditionally: the
        // guiDeckReview state change tears the reviewer down and crashes Anki
        // when a just-issued answer op is still in flight (see mirror.js).
        let currentCard = await getOrStartReview(selectedDeck, justAnsweredCardId);
        // Anki refused to start the review (busy with a sync or another
        // collection operation). Wait it out rather than reporting an empty
        // deck, which would end Focus or hand out a blacklist unlock for free.
        const ankiUp = async () => {
            const { ankiState } = await chrome.storage.local.get('ankiState');
            return !ankiState || ankiState.state === 'CONNECTED';
        };
        for (let i = 0; !currentCard && reviewStartFailed() && i < 4 && await ankiUp(); i++) {
            console.log('SESSION: Anki is busy; retrying the review start.');
            await new Promise(r => setTimeout(r, 1500));
            currentCard = await getOrStartReview(selectedDeck, justAnsweredCardId);
        }

        if (!currentCard) {
            // null means "deck finished" OR "Anki stopped answering" — the
            // connection cache (kept honest by every call) tells them apart.
            const { ankiState } = await chrome.storage.local.get('ankiState');
            const disconnected = !!ankiState && ankiState.state !== 'CONNECTED';
            // "Connected" is not proof the deck is done either: with no
            // collection open (Switch Profile, a full sync) AnkiConnect still
            // answers, every action just fails, and the cache stays CONNECTED.
            // Only a positive "nothing due" from the quiet stats check counts
            // as finished. Outside a session that check already ran above and
            // said something IS due, so a missing card there is unexplained.
            const finished = !disconnected && inSession
                && (await deckHasAnythingDue(selectedDeck)) === false;
            const cantTell = !finished;
            console.log(`SESSION: No card returned (${disconnected ? 'Anki unreachable' : finished ? 'deck finished' : 'Anki has no card to give right now'}).`);
            // Quitting Anki (or closing the collection) must not be a way out
            // of Focus: keep the lock and wait. The overlay asks again every
            // few seconds; Emergency Unlock still works.
            if (cantTell && session.lockdownActive && !session.blacklistActiveSession) {
                await saveQueue([]);
                await sendMessage(tab.id, { type: MSG.ANKI_WAITING });
                return;
            }
            // Passive mode: say nothing and let the next tick try again.
            if (cantTell && !session.lockdownActive) return;
            await handleNoCards(tab.id, selectedDeck, { disconnected: cantTell });
            return;
        }

        // 3a. Note tags + id (best-effort; card renders without them on
        // failure). Kicked off here but NOT awaited yet: it's a two-hop chain
        // (cardsToNotes → notesInfo) that shares nothing with media retrieval,
        // so the two run concurrently below instead of back to back.
        const metaPromise = fetchNoteMeta(currentCard.cardId);

        // 3. TRANSFORM FOR THE EXTENSION
        const cardObject = {
            cardId: currentCard.cardId,
            noteId: null,
            question: currentCard.question,
            answer: currentCard.answer,
            css: currentCard.css || "",
            // Card ordinal (AnkiConnect calls it fieldOrder). For cloze cards
            // this is the cloze number - 1; type-in-cloze needs it.
            ord: typeof currentCard.fieldOrder === 'number' ? currentCard.fieldOrder : 0,
            nextReviews: currentCard.nextReviews,
            deckName: currentCard.deckName,
            // Note type + card template name: media.js reads the template to
            // work out which recording each audio marker means.
            modelName: currentCard.modelName,
            template: currentCard.template,
            // Raw note fields ({name: {value, order}}). Needed for: audio
            // filenames ([sound:] only survives in fields), type-in answers,
            // and the in-session field editor.
            fields: currentCard.fields || {},
            tags: [],
            // Flag to tell content script this is raw HTML from GUI
            isGuiCard: true
        };

        // 4. PROCESS MEDIA (concurrently with the note-meta chain above).
        // processCardMedia mutates and returns cardObject, so the queue below
        // still sees one fully-populated card.
        const [{ noteId, tags }] = await Promise.all([
            metaPromise,
            processCardMedia(cardObject),
        ]);
        cardObject.noteId = noteId;
        cardObject.tags = tags;

        // 5. SAVE & SHOW
        await saveQueue([cardObject]);
        await displayCurrentCard();

    } catch (error) {
        console.error("MirrorScheduler Error:", error);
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
// One answer at a time. The message router runs handlers concurrently, so a
// duplicate ANSWER_CARD (double-click on an ease button, a shell racing a
// re-render) would otherwise run a second guiAnswerCard against the NEXT,
// not-yet-seen card and blind-rate it. The lock spans the whole advance
// (rate → queue swap → next fetch); duplicates inside it are dropped — safe,
// because a legitimate next answer can only follow the next card's render,
// which only happens after the lock is released.
let isAnswering = false;

export async function answerCard(ease, expectedCardId = null) {
    if (isAnswering) {
        console.log('SESSION: Duplicate answer ignored — an answer is already in flight.');
        return;
    }
    isAnswering = true;
    try {
        await serializeReviewerOp(() => doAnswerCard(ease, expectedCardId));
    } finally {
        isAnswering = false;
    }
}

async function doAnswerCard(ease, expectedCardId) {
    console.log(`SESSION: Attempting to answer card with ease ${ease}`);

    // Captured before answering so the next fetch can recognise a reviewer that
    // hasn't advanced yet (see fetchAndShowCard).
    const { cardQueue } = await chrome.storage.local.get('cardQueue');
    const answeredCardId = cardQueue?.[0]?.cardId ?? null;

    // A rating belongs to the card the user was looking at. With no current
    // card (mid-advance stray) — or a different one than the shell had on
    // screen (stale duplicate) — answering would rate whatever Anki's
    // reviewer happens to show now. Drop it.
    if (answeredCardId === null) {
        console.warn('SESSION: Answer dropped — no current card.');
        return;
    }
    if (expectedCardId != null && expectedCardId !== answeredCardId) {
        console.warn(`SESSION: Answer dropped — meant for card ${expectedCardId}, current is ${answeredCardId}.`);
        return;
    }

    const answered = await answerViaGui(ease, answeredCardId);
    if (!answered) {
        console.warn("SESSION: FINAL FAILURE. Could not answer card. Is Anki minimized or stuck?");
        // Force a refresh so the user isn't stuck looking at a stale card
        await fetchAndShowCard();
        // With Anki gone that fetch shows nothing, and outside Focus the card
        // then just sat there or vanished as if the rating had counted. Say
        // it wasn't saved. (Focus has its own waiting screen.)
        const [{ ankiState }, s] = await Promise.all([
            chrome.storage.local.get('ankiState'), getSession(),
        ]);
        if (!s.lockdownActive && ankiState && ankiState.state !== 'CONNECTED') {
            const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
            if (tab?.id) {
                await sendMessage(tab.id, { type: MSG.NO_CARDS_FOUND, deck: null, disconnected: true, unsaved: true });
            }
        }
        return;
    }

    console.log("SESSION: Card answered successfully.");
    recentAnswer = { cardId: answeredCardId, at: Date.now() };
    // answerLog: every rating made here that can still be taken back, newest
    // last. Undo pops from it and does nothing when it is empty (see
    // doUndoLastAnswer).
    const { answerLog = [] } = await chrome.storage.local.get('answerLog');
    await chrome.storage.local.set({
        lastAnswer: recentAnswer,
        answerLog: [...answerLog, recentAnswer].slice(-ANSWER_LOG_MAX),
    });

    // The rated card must never be servable again: empty the queue BEFORE the
    // progress broadcast below. The v2 shell re-pulls GET_CURRENT_CARD on
    // every poke, and with the rated card still at queue[0] it re-rendered it
    // (its own currentCard is already cleared on answer) until the real next
    // card landed — "the same card shows up twice". fetchAndShowCard
    // repopulates the queue with the actual next card.
    await saveQueue([]);

    // Advancing to the next card cuts off any audio still playing from the
    // one just answered (mirrors Anki's own reviewer).
    await stopOffscreenAudio();
    resetAutoplayDedupe();

    await recordDailyReview();

    // 2. Handle Lockdown Quotas
    const { lockdownActive, lockdownCardsCompleted, lockdownTotalCards, blacklistActiveSession } =
        await getSession();

    if (lockdownActive) {
        const newCount = (lockdownCardsCompleted || 0) + 1;

        if (newCount >= lockdownTotalCards) {
            // Branch: blacklist-triggered sessions grant a per-pattern unlock
            // token and exit cleanly — no break-timer cycle, no Anki sync.
            if (blacklistActiveSession) {
                await grantBlacklistUnlock(blacklistActiveSession);
                await removeLockdownOverlay();
                await saveQueue([]);
                console.log(`SESSION: Blacklist '${blacklistActiveSession.pattern}' unlocked for ${blacklistActiveSession.durationMinutes} min.`);
                return;
            }

            // Arm the next break timer FIRST — before the lock is cleared and
            // before syncing. The schedule heartbeat treats "in a block, no
            // session on screen, no alarm pending" as a dead Focus and starts a
            // new session; clearing the lock before the alarm exists left it
            // exactly that window, and the break was locked again. Sync is a
            // slow round-trip and an MV3 worker can be killed mid-await, so the
            // alarm must not wait for it either.
            const focus = await activeFocusSettings();
            const sec = focus.breakSeconds;
            console.log(`SESSION: Lockdown Quota Met. Starting break timer for ${sec} seconds` +
                (focus.fromProfile ? ` (profile "${focus.profileName}").` : '.'));
            chrome.alarms.create(lockdownAlarmName, { delayInMinutes: sec / 60 });

            await removeLockdownOverlay();
            // Completing a session pays off any outstanding skip debt, so the
            // next session returns to the normal quota and Emergency Unlock is
            // available again.
            await updateSession({ lockdownCardsCompleted: 0, lockdownActive: false, lockedTabId: null, lockdownDebt: false });

            // Lockdown cleared — push the reviews back to AnkiWeb.
            console.log("SESSION: Lockdown finished. Triggering Auto-Sync.");
            // A sync clears Anki's undo history (checked live): none of the
            // ratings before it can be taken back any more.
            await chrome.storage.local.remove('answerLog');
            await syncCollection();
            return;
        } else {
            await updateSession({ lockdownCardsCompleted: newCount });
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
        // No fixed settle delay: this used to sleep 250ms for Anki's slide-out
        // animation before even asking for the next card. The guiCurrentCard
        // poll now waits on the reviewer adaptively (via justAnsweredCardId),
        // so it returns the instant Anki has advanced and still backs off when
        // it hasn't — same protection, without the flat cost on every card.
        await fetchAndShowCard(answeredCardId, { wait: true });
    } else {
        // Queue already emptied above — just take the card off the screen.
        await broadcastMessageToAllTabs({ type: MSG.HIDE_CARD });
    }
}

// De-dupe the "finished" toast: polls/rechecks/blacklist-preflights can land
// here every minute all day once a deck is finished; one toast per 10 minutes
// is plenty. Shared by both branches below — a blacklist session hitting an
// empty deck used to skip this check entirely and re-flash on every gate hit.
async function shouldShowNoCardsToast() {
    const { lastNoCardsToastAt = 0 } = await chrome.storage.local.get('lastNoCardsToastAt');
    if (Date.now() - lastNoCardsToastAt < 10 * 60 * 1000) return false;
    await chrome.storage.local.set({ lastNoCardsToastAt: Date.now() });
    return true;
}

// What a site gate hands out when Anki can't serve cards (closed, busy, no
// collection open). Same as the grace at the start of a gate in blacklist.js:
// enough not to trap the user on a blank lock, far less than the earned unlock.
const GATE_GRACE_MINUTES = 5;

export async function handleNoCards(tabId, deck, { disconnected = false } = {}) {
    // A blacklist-gated session that runs out of cards is DONE reviewing —
    // grant the unlock token instead of tearing down into a state where the
    // very next navigation re-triggers the gate and loops the "finished for
    // the day" toast forever. That is only earned when the deck really is
    // finished; if Anki just stopped serving cards, the gate gives its short
    // grace and comes back.
    const { blacklistActiveSession } = await getSession();
    if (blacklistActiveSession) {
        const grant = disconnected
            ? { ...blacklistActiveSession, durationMinutes: Math.min(GATE_GRACE_MINUTES, blacklistActiveSession.durationMinutes) }
            : blacklistActiveSession;
        console.log(`SESSION: No cards mid-blacklist-session — '${grant.pattern}' open for ${grant.durationMinutes} min.`);
        await grantBlacklistUnlock(grant);
        await removeLockdownOverlay();
        await saveQueue([]);
        if (await shouldShowNoCardsToast()) {
            await sendMessage(tabId, { type: MSG.NO_CARDS_FOUND, deck, disconnected });
        }
        return;
    }

    // Tear the lockdown/focus overlay down FIRST, then show the "finished"
    // toast. Otherwise the toast renders inside the still-fullscreen dark
    // overlay and is instantly killed by the DISABLE_LOCKDOWN that
    // stopReviewTimer broadcasts — which is the deck-finished flicker that only
    // cleared on a tab switch.
    await stopReviewTimer();

    if (await shouldShowNoCardsToast()) {
        await sendMessage(tabId, { type: MSG.NO_CARDS_FOUND, deck, disconnected });
    }
}

// What finishing the quota earns, shown beside the counter so the lock always
// states its own end: a break of known length, or the gated site.
async function whatComesAfter(session) {
    const gate = session.blacklistActiveSession;
    if (gate) return `then ${gate.pattern} for ${gate.durationMinutes} min`;
    const sec = (await activeFocusSettings()).breakSeconds;
    const min = Math.floor(sec / 60), rest = sec % 60;
    return `then a ${rest ? `${min}:${String(rest).padStart(2, '0')}` : `${min} min`} break`;
}

// --- Standard Display & Timer Logic ---
export async function displayCurrentCard() {
    // Prefer the locked tab — blacklist review and ongoing lockdown both pin
    // the card to a specific tab. Only fall back to the active tab when no
    // session has chosen one.
    const session = await getSession();

    // During Focus, the card may only land on a tab that actually received
    // ENABLE_LOCKDOWN. injectLockdownOverlay() skips whitelisted tabs, so a
    // card sent to one renders as the PASSIVE floating card (isLockdownActive
    // is still false there) — and line ~301 would then pin lockedTabId to a
    // tab the overlay will never cover, stranding the whole session.
    const { lockdownWhitelist = [] } = session.lockdownActive
        ? await chrome.storage.local.get('lockdownWhitelist')
        : {};
    const exempt = (t) => session.lockdownActive
        && urlMatchesAnyPattern(t?.url, lockdownWhitelist);

    let tab = null;
    if (session.lockedTabId) {
        try { tab = await chrome.tabs.get(session.lockedTabId); } catch (_) {}
    }
    if (exempt(tab)) tab = null;
    if (!tab) {
        const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        tab = exempt(active) ? null : active;
    }
    if (!tab && session.lockdownActive) {
        // User is sitting on an exempt site. Hand the card to a locked tab so
        // it's waiting when they leave the whitelist; if every open tab is
        // exempt there is nothing to gate, so show nothing at all.
        const open = await chrome.tabs.query({
            url: ['http://*/*', 'https://*/*'], discarded: false,
        });
        const locked = open.filter(t => !exempt(t) && t.status === 'complete');
        tab = locked.find(t => t.active) || locked[0] || null;
    }
    if (!tab || !tab.id || tab.status !== 'complete' || !(tab.url?.startsWith('http'))) return;

    const data = await chrome.storage.local.get('cardQueue');
    const currentQueue = data.cardQueue || [];

    if (currentQueue.length === 0) {
        await sendMessage(tab.id, { type: MSG.HIDE_CARD });
        return;
    }

    if (session.lockdownActive) await updateSession({ lockedTabId: tab.id });

    const card = currentQueue[0];
    // `lockdown` tells the v2 content shell which chrome to mount — it can't
    // infer a Focus session on its own when v2 takes over mid-session
    // (renderer switch, late injection).
    await sendMessage(tab.id, {
        type: MSG.SHOW_CARD, card: card, queueSize: 1,
        lockdown: session.lockdownActive === true,
        after: session.lockdownActive ? await whatComesAfter(session) : '',
    });
}

// "Card follows you" (Focus mode): the card lives on whichever locked tab the
// user is currently looking at. Re-pin to `tabId`, strip the card from the tab
// that previously held it (keeping that tab's blur overlay so it stays
// blocked), then render the current card here. Falls back to a fresh fetch when
// the queue is momentarily empty (the gap between answering and the next fetch)
// so we never send HIDE_CARD and accidentally unblock the tab.
export async function moveCardToTab(tabId) {
    if (!tabId) return;
    const { lockdownActive } = await getSession();
    if (!lockdownActive) return;
    // NOTE: we intentionally do NOT clear the card off the previous tab here.
    // Leaving it in place means the card is never "nowhere" if the render on
    // the new tab no-ops (e.g. tab not yet 'complete'); the old tab stays a
    // harmless duplicate in the background and gets refreshed by onActivated
    // when revisited.
    await updateSession({ lockedTabId: tabId });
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

    // Consent gate: Focus can't start before the disclosure was accepted
    // (covers manual START_TIMER, always-on autostart, and auto-resume).
    if (s.lockdownEnabled && !(await isDisclosureAccepted())) {
        console.warn('SESSION: Focus start blocked — disclosure not accepted yet (disclosure.html).');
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
        await updateSession({ isTimerRunning: true });
        await engageLockdownSession();
        return;
    }
    await updateSession({ isTimerRunning: true });
}

export async function stopReviewTimer() {
    await chrome.alarms.clear(reviewAlarmName);
    await chrome.alarms.clear(lockdownAlarmName);
    await saveQueue([]);
    await updateSession({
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
    // Serialized with answerCard: firing guiUndo while a guiAnswerCard op is
    // still settling is the overlap that crashes Anki (see mirror.js). A fast
    // Ctrl+Z right after rating therefore WAITS for the answer to finish
    // rather than racing it — and is never dropped, since undoing twice is a
    // legitimate thing to ask for.
    return serializeReviewerOp(doUndoLastAnswer);
}

async function doUndoLastAnswer() {
    const { cardQueue = [], selectedDeck = null, answerLog = [] } =
        await chrome.storage.local.get(['cardQueue', 'selectedDeck', 'answerLog']);
    // What is on screen. Mid-advance the queue is deliberately empty (the
    // rated card is unservable), and a null reference used to make the undo
    // poll return instantly — so fall back to the card we just rated, which
    // is also exactly the card undo should bring back.
    const beforeId = cardQueue[0]?.cardId ?? null;
    // The card the undo restores: module state when the worker lived through
    // the answer, else the persisted twin (TTL'd).
    const live = answerLog.filter(a => a && Date.now() - a.at < LAST_ANSWER_TTL_MS);
    const last = live[live.length - 1] ?? null;
    // Nothing rated here that could be taken back. Anki's undo is not limited
    // to reviews: sent blind, it would roll back whatever the user last did in
    // Anki itself (a note edit, a deletion) without them ever seeing it.
    if (!last) {
        console.log('SESSION: Undo ignored — no rating from this extension to take back.');
        if (answerLog.length) await chrome.storage.local.remove('answerLog');
        return;
    }
    const restoreId = last.cardId;

    // deckName lets undoViaGui rebuild Anki's reviewer when the collection
    // rolled back but the unfocused window never repainted (see mirror.js —
    // that stale widget was "Ctrl+Z keeps the new card" all along).
    const undone = await undoViaGui(beforeId ?? restoreId, restoreId, {
        deckName: selectedDeck, answeredAtMs: last?.at ?? null,
    });
    if (!undone) {
        // Anki's undo went to something else (or to nothing): its undo order
        // no longer matches this log, so none of it can be trusted.
        await chrome.storage.local.remove('answerLog');
        return;
    }

    // Undo legitimately brings the just-rated card back — the re-fetch below
    // must not treat it as stale and sit out the grace poll. A second Ctrl+Z
    // takes back the rating before it, while the log still has one.
    recentAnswer = null;
    await chrome.storage.local.remove('lastAnswer');
    await chrome.storage.local.set({ answerLog: live.slice(0, -1) });

    // Undoing "un-answers" a card, so give the quota point back — otherwise
    // the user pays one extra card for every undo.
    const { lockdownActive, lockdownCardsCompleted, lockdownTotalCards } =
        await getSession();
    if (lockdownActive && (lockdownCardsCompleted || 0) > 0) {
        const newCount = lockdownCardsCompleted - 1;
        await updateSession({ lockdownCardsCompleted: newCount });
        await broadcastMessageToAllTabs({
            type: MSG.UPDATE_LOCKDOWN_PROGRESS,
            completed: newCount,
            total: lockdownTotalCards
        });
    }

    await stopOffscreenAudio();
    // wait: an undo the user can't see didn't happen as far as they're
    // concerned — this refresh must never be dropped for an in-flight poll.
    await fetchAndShowCard(null, { wait: true });
}

// Startup: keep the schedule heartbeat alive across restarts, then apply
// always-on lockdown if configured.
export async function handleAutoStart() {
    // Eagerly migrate legacy session keys → sessionState doc (getSession is
    // also lazily migrating, this just does it at a calm moment).
    await getSession();
    armScheduleHeartbeat();
    await evaluateSchedule();

    const data = await chrome.storage.local.get(['alwaysOnLockdown', 'selectedDeck']);
    if (data.alwaysOnLockdown && data.selectedDeck) {
        await chrome.storage.local.set({ lockdownEnabled: true });
        await startReviewTimer();
    }
}
