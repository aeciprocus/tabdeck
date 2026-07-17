// background/index.js — service worker entry point. Wires chrome.* events to
// the modules; contains no business logic of its own.
import './anki/client.js'; // dual-context file; attaches AnkiClient to globalThis
import { MSG } from '../shared/messages.js';
import { urlMatchesAnyPattern, findBlacklistEntry } from '../shared/url-match.js';
import { invokeAnkiConnectOk } from './anki/invoke.js';
import {
    reviewAlarmName, lockdownAlarmName, autoResumeAlarmName, scheduleAlarmName,
    armScheduleHeartbeat,
} from './scheduler.js';
import {
    fetchAndShowCard, answerCard, moveCardToTab, undoLastAnswer,
    startReviewTimer, stopReviewTimer, handleAutoStart,
} from './session.js';
import { engageLockdownSession } from './modes/lockdown.js';
import { startBlacklistReview } from './modes/blacklist.js';
import { isScheduleStopBlocked, evaluateSchedule, emergencyUnlock } from './modes/schedule.js';
import { playAudioFiles, stopOffscreenAudio, autoplayCardAudio } from './audio.js';
import { sendMessage } from './tabs.js';
import { setupContextMenus, handleIoMenuClick } from './io-menu.js';
import { getSession, updateSession } from './session-state.js';

// One 15-second overlay pause per Focus session (see content.js pause button).
const LOCKDOWN_PAUSE_SECONDS = 15;

// --- Lifecycle ---
chrome.runtime.onStartup.addListener(handleAutoStart);
chrome.runtime.onInstalled.addListener(handleAutoStart);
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

// --- Message router ---
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    (async () => {
        if (request.type === MSG.START_TIMER) {
            // Starting fresh clears any stale in-session flags (this reset used
            // to live in popup.js as a direct storage write — session state is
            // background-owned now).
            await updateSession({ lockdownActive: false, lockdownCardsCompleted: 0 });
            await startReviewTimer();
        }
        else if (request.type === MSG.STOP_TIMER) {
            // A filled schedule block forbids manual stops — Emergency Unlock is
            // the only way out (see EMERGENCY_UNLOCK).
            if (await isScheduleStopBlocked()) {
                console.log('ROUTER: Stop ignored — schedule block active.');
            } else {
                await stopReviewTimer();
            }
        }
        else if (request.type === MSG.EMERGENCY_UNLOCK) await emergencyUnlock();
        else if (request.type === MSG.SCHEDULE_UPDATED) {
            armScheduleHeartbeat();
            await evaluateSchedule();
        }
        else if (request.type === MSG.ANSWER_CARD) await answerCard(request.ease);
        else if (request.type === MSG.SHOW_CARD_NOW) await fetchAndShowCard();
        else if (request.type === MSG.REQUEST_CARD_HERE) await moveCardToTab(sender.tab?.id);
        else if (request.type === MSG.PLAY_AUDIO_IN_BACKGROUND) {
            // Single-file playback (audio button click). Replaces the queue.
            const filename = request.filename || request.src;
            if (filename) await playAudioFiles([filename]);
        }
        else if (request.type === MSG.PLAY_AUDIO_LIST) {
            // Replay request (R shortcut): play these files as one playlist.
            await playAudioFiles(request.filenames || []);
        }
        else if (request.type === MSG.AUTOPLAY_CARD_AUDIO) {
            // Fired by the content script when a card side renders. Deduped so
            // overlay re-renders (tab switches, edits) don't replay.
            await autoplayCardAudio(request.cardId, request.side, request.filenames);
        }
        else if (request.type === MSG.STOP_AUDIO) {
            await stopOffscreenAudio();
        }
        else if (request.type === MSG.UPDATE_NOTE_FIELDS) {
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
        else if (request.type === MSG.CANCEL_AUTO_RESUME) {
            await chrome.alarms.clear(autoResumeAlarmName);
        }
        else if (request.type === MSG.UNDO_ANSWER) {
            await undoLastAnswer();
        }
        else if (request.type === MSG.GET_CURRENT_CARD) {
            // Authoritative pull for the v2 overlay frame (extension origin).
            // The overlay never trusts page-context pokes for data — it always
            // re-reads here.
            const [{ cardQueue = [] }, session] = await Promise.all([
                chrome.storage.local.get('cardQueue'), getSession(),
            ]);
            sendResponse({
                card: cardQueue[0] || null,
                lockdown: {
                    active: session.lockdownActive,
                    completed: session.lockdownCardsCompleted || 0,
                    total: session.lockdownTotalCards || 0,
                    pauseUsed: session.lockdownPauseUsed,
                    debt: session.lockdownDebt,
                },
            });
        }
        else if (request.type === MSG.REQUEST_LOCKDOWN_PAUSE) {
            // One-shot per session, enforced here (the content script's local
            // check is just fast-path UI; two tabs racing resolve here).
            const { lockdownPauseUsed } = await getSession();
            if (lockdownPauseUsed) {
                sendResponse({ granted: false });
            } else {
                const until = Date.now() + LOCKDOWN_PAUSE_SECONDS * 1000;
                await updateSession({ lockdownPauseUsed: true, lockdownPauseUntil: until });
                sendResponse({ granted: true, until });
            }
        }
    })();
    // Keep the message port open for handlers that respond asynchronously
    // (UPDATE_NOTE_FIELDS).
    return true;
});

// --- Alarms ---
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

// --- Navigation: whitelist re-evaluation + blacklist enforcement ---
// Re-evaluate per-tab lockdown state on every navigation, and trigger forced
// review when the user lands on a blacklisted host. Fires on both URL change
// (early; some messages may no-op if content script isn't loaded yet) and
// status:'complete' (late; content script is ready).
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
    if (!changeInfo.url && changeInfo.status !== 'complete') return;
    const url = changeInfo.url || tab?.url;
    if (!url || !/^https?:\/\//i.test(url)) return;

    const [state, session] = await Promise.all([
        chrome.storage.local.get([
            'lockdownWhitelist',
            'blacklistEntries',
            'blacklistUnlocks',
        ]),
        getSession(),
    ]);
    const whitelist = state.lockdownWhitelist || [];

    // 1. Whitelist re-evaluation: keep the overlay in sync with the tab's
    //    current URL whenever lockdown is active.
    if (session.lockdownActive) {
        if (urlMatchesAnyPattern(url, whitelist)) {
            sendMessage(tabId, { type: MSG.DISABLE_LOCKDOWN });
        } else if (changeInfo.status === 'complete') {
            sendMessage(tabId, { type: MSG.ENABLE_LOCKDOWN });
        }
        // Don't stack a blacklist session on top of an existing lockdown.
        return;
    }

    // 2. Blacklist enforcement: only check when nothing else is gating the
    //    user. The active-session guard prevents triggering during the
    //    review itself.
    if (session.blacklistActiveSession) return;

    const entry = findBlacklistEntry(url, state.blacklistEntries);
    if (!entry) return;

    const unlocks = state.blacklistUnlocks || {};
    if ((unlocks[entry.pattern] || 0) > Date.now()) return;

    await startBlacklistReview(tabId, entry);
});

// --- Tab switches: card follows the user in Focus mode ---
chrome.tabs.onActivated.addListener(async (activeInfo) => {
    const [{ lockdownWhitelist = [] }, { lockdownActive, lockedTabId }] =
        await Promise.all([
            chrome.storage.local.get('lockdownWhitelist'), getSession(),
        ]);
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
        sendMessage(activeInfo.tabId, { type: MSG.ENABLE_LOCKDOWN });
        await moveCardToTab(activeInfo.tabId);
    } else if (lockedTabId) {
        try { await chrome.tabs.update(lockedTabId, { active: true }); } catch (_) {}
    }
});

// --- Context menus (Image Occlusion) ---
if (chrome.contextMenus) {
    chrome.contextMenus.onClicked.addListener(handleIoMenuClick);
}
