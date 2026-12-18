// background/index.js — service worker entry point. Wires chrome.* events to
// the modules; contains no business logic of its own.
import './anki/client.js'; // dual-context file; attaches AnkiClient to globalThis
import '../shared/diagnostics.js'; // dual-context file; attaches Diagnostics to globalThis
import { MSG } from '../shared/messages.js';
import { urlMatchesAnyPattern, findBlacklistEntry } from '../shared/url-match.js';
import { invokeAnkiConnectOk } from './anki/invoke.js';
import { forceDeckReview } from './anki/mirror.js';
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
import { isScheduleStopBlocked, evaluateSchedule, emergencyUnlock, enforceBlockSettings } from './modes/schedule.js';
import { playAudioFiles, stopOffscreenAudio, autoplayCardAudio, controlOffscreenAudio } from './audio.js';
import { performCardAction } from './anki/card-actions.js';
import { sendMessage } from './tabs.js';
import { setupContextMenus, handleIoMenuClick } from './io-menu.js';
import { getSession, updateSession } from './session-state.js';
import { resetExtensionState } from './maintenance.js';
import { refreshBadge } from './badge.js';
import { registerShellPorts, pushShellState } from './shell-port.js';

const blacklistExpiryAlarmName = 'blacklistUnlockExpiry';

// One 15-second overlay pause per Focus session (see content.js pause button).
const LOCKDOWN_PAUSE_SECONDS = 15;

// Capture worker-level failures into the rolling error log the "Copy
// diagnostics" button reports. Registered here (not inside the module) so the
// popup, which loads the same file, never logs its own noise into it.
Diagnostics.installGlobalHandlers(globalThis);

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
// The v2 overlay page is web-accessible, so any site can embed it. A shell is
// only served when it presents the key our own content script registered for
// that tab — the page can neither read that key nor register one itself.
const OVERLAY_URL_PREFIX = chrome.runtime.getURL('overlay/');
const EXTENSION_ORIGIN = chrome.runtime.getURL('');
const shellKeySlot = (tabId) => `v2ShellKey:${tabId}`;

async function shellAuthorized(sender, key) {
    if (!sender.tab || typeof key !== 'string' || !key) return false;
    const slot = shellKeySlot(sender.tab.id);
    const stored = await chrome.storage.session.get(slot);
    return stored[slot] === key;
}

// The "this deck is empty" cache, the recheck backoff and the toast de-dupe
// exist to quiet background polling. A click from the user always gets a
// fresh answer from Anki.
function clearNoCardsMemory() {
    return chrome.storage.local.remove(
        ['deckConfirmedEmptyAt', 'lockdownRecheckMisses', 'lastNoCardsToastAt']);
}

// katex-quirks.js first: it swallows the one warning KaTeX logs on pages
// without a doctype.
const KATEX_FILES = ['shared/katex-quirks.js', 'vendor/katex/katex.min.js', 'vendor/katex/mhchem.min.js'];

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    (async () => {
        if (request.type === MSG.V2_REGISTER) {
            const fromContentScript = sender.tab && !(sender.url || '').startsWith(EXTENSION_ORIGIN);
            if (fromContentScript && typeof request.key === 'string') {
                await chrome.storage.session.set({ [shellKeySlot(sender.tab.id)]: request.key });
            }
            return;
        }
        if ((sender.url || '').startsWith(OVERLAY_URL_PREFIX)) {
            const ok = await shellAuthorized(sender, request.shellKey);
            if (request.type === MSG.V2_HELLO) { sendResponse({ ok }); return; }
            if (!ok) { sendResponse({ ok: false, error: 'unauthorized' }); return; }
        }
        if (request.type === MSG.START_TIMER) {
            // Starting fresh clears any stale in-session flags (this reset used
            // to live in popup.js as a direct storage write — session state is
            // background-owned now).
            // A site gate is on screen: Start must not clear it. (It used to
            // drop the lock while leaving the gate's session record behind,
            // which then switched the blacklist off until the next Stop.)
            if ((await getSession()).blacklistActiveSession) return;
            await enforceBlockSettings();
            await updateSession({ lockdownActive: false, lockdownCardsCompleted: 0 });
            await clearNoCardsMemory();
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
        else if (request.type === MSG.LOAD_KATEX) {
            // Into the asking frame's isolated world, next to content.js.
            // Bundled files only; nothing is fetched.
            let ok = false;
            if (sender.tab) {
                try {
                    await chrome.scripting.executeScript({
                        target: { tabId: sender.tab.id, frameIds: [sender.frameId ?? 0] },
                        files: KATEX_FILES,
                    });
                    ok = true;
                } catch (e) {
                    console.warn('ROUTER: could not load KaTeX into the tab:', e?.message || e);
                }
            }
            sendResponse({ ok });
            return;
        }
        else if (request.type === MSG.SCHEDULE_UPDATED) {
            armScheduleHeartbeat();
            await evaluateSchedule();
        }
        // Both shells send the cardId they were showing so a stale duplicate
        // is dropped instead of rating the wrong card (absent = check skipped,
        // for a not-yet-reloaded content script mid-update).
        else if (request.type === MSG.ANSWER_CARD) await answerCard(request.ease, request.cardId ?? null);
        else if (request.type === MSG.SHOW_CARD_NOW) {
            await clearNoCardsMemory();
            await fetchAndShowCard();
        }
        else if (request.type === MSG.REQUEST_CARD_HERE) await moveCardToTab(sender.tab?.id);
        else if (request.type === MSG.RETRY_CARD) await fetchAndShowCard();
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
            // Answer first so the editor closes at once; the re-render waits
            // for any fetch already running instead of being dropped by it.
            sendResponse({ ok });
            if (ok) {
                await new Promise(r => setTimeout(r, 150));
                await fetchAndShowCard(null, { wait: true });
            }
        }
        else if (request.type === MSG.CANCEL_AUTO_RESUME) {
            await chrome.alarms.clear(autoResumeAlarmName);
        }
        else if (request.type === MSG.UNDO_ANSWER) {
            await undoLastAnswer();
        }
        else if (request.type === MSG.CARD_ACTION) {
            // "More" menu. Audio transport is local to the offscreen doc; the
            // rest are collection mutations that may retire the current card,
            // in which case we re-run the mirror fetch so the shell shows
            // whatever Anki moved on to.
            if (request.action === 'replayAudio') {
                await playAudioFiles(request.filenames || []);
                sendResponse({ ok: true });
            } else if (request.action === 'pauseAudio') {
                const ok = await controlOffscreenAudio(MSG.PAUSE_AUDIO);
                sendResponse({ ok, message: ok ? '' : 'No audio playing.' });
            } else if (request.action === 'audioBack' || request.action === 'audioFwd') {
                const ok = await controlOffscreenAudio(
                    MSG.SEEK_AUDIO, request.action === 'audioFwd' ? 5 : -5);
                sendResponse({ ok, message: ok ? '' : 'No audio playing.' });
            } else {
                const result = await performCardAction(request.action, request);
                sendResponse(result);
                // Retiring actions pass the old card id so the re-fetch waits
                // for Anki's reviewer to actually move off it; sameCard actions
                // (mark) re-render the very same card and must not.
                if (result.advance) {
                    // Suspend, reset, set due date and delete change the
                    // collection, not the reviewer: Anki's reviewer keeps
                    // holding the retired card (checked live, 2026-12-18), so
                    // waiting for it to move on just re-served that card.
                    // Rebuild the reviewer from the new queue instead. Safe
                    // here — the action has returned, so no answer is in flight.
                    if (!result.sameCard) {
                        const { selectedDeck } = await chrome.storage.local.get('selectedDeck');
                        if (selectedDeck) await forceDeckReview(selectedDeck);
                    }
                    await fetchAndShowCard(result.sameCard ? null : (request.cardId || null));
                }
            }
        }
        else if (request.type === MSG.PING) {
            // Answered first-thing-cheap: the point is only "the router ran".
            sendResponse({ pong: true, version: chrome.runtime.getManifest().version });
        }
        else if (request.type === MSG.RESET_SESSION_STATE) {
            // Popup Settings → "Reset extension state…" (recovery tool).
            await resetExtensionState();
            sendResponse({ ok: true });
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
    })().then(
        // Always close the channel with SOME response: `return true` promises
        // one, and senders that await fire-and-forget messages (ANSWER_CARD
        // et al.) otherwise reject with "message channel closed" noise.
        // Handlers that already responded are unaffected — a second
        // sendResponse is a no-op.
        () => { try { sendResponse({ ack: true }); } catch (_) {} },
        (err) => {
            console.error('ROUTER: handler failed:', err);
            try { sendResponse({ ack: false }); } catch (_) {}
        },
    );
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
    else if (alarm.name === blacklistExpiryAlarmName) {
        await gateActiveTabIfUnlockExpired();
        await armBlacklistExpiryAlarm();
    }
    // Every tick repaints the badge — this is what keeps the break-countdown
    // minutes fresh (the 1-min schedule heartbeat doubles as the badge clock).
    refreshBadge();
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

// Gate a tab that is already open on a blacklisted site once its unlock has
// run out. Navigation alone misses this: a video left playing would stay
// unlocked for as long as the tab is never reloaded.
async function gateIfUnlockExpired(tab) {
    if (!tab || !tab.id || !/^https?:\/\//i.test(tab.url || '')) return;
    const [state, session] = await Promise.all([
        chrome.storage.local.get(['blacklistEntries', 'blacklistUnlocks']),
        getSession(),
    ]);
    if (session.lockdownActive || session.blacklistActiveSession) return;
    const entry = findBlacklistEntry(tab.url, state.blacklistEntries);
    if (!entry) return;
    const until = (state.blacklistUnlocks || {})[entry.pattern];
    // Only re-gate a site that was unlocked before; a first visit is the
    // navigation handler's job.
    if (!until || until > Date.now()) return;
    await startBlacklistReview(tab.id, entry);
}

async function gateActiveTabIfUnlockExpired() {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    await gateIfUnlockExpired(tab);
}

// One alarm at the next unlock expiry (alarms survive the worker sleeping).
async function armBlacklistExpiryAlarm() {
    const { blacklistUnlocks = {} } = await chrome.storage.local.get('blacklistUnlocks');
    const next = Object.values(blacklistUnlocks).filter(t => t > Date.now()).sort((a, b) => a - b)[0];
    if (next) chrome.alarms.create(blacklistExpiryAlarmName, { when: next + 1000 });
}

// --- Tab switches: card follows the user in Focus mode ---
chrome.tabs.onActivated.addListener(async (activeInfo) => {
    const [{ lockdownWhitelist = [] }, { lockdownActive, lockedTabId }] =
        await Promise.all([
            chrome.storage.local.get('lockdownWhitelist'), getSession(),
        ]);
    if (!lockdownActive) {
        try { await gateIfUnlockExpired(await chrome.tabs.get(activeInfo.tabId)); } catch (_) {}
        return;
    }
    if (activeInfo.tabId === lockedTabId) return;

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

// --- Keyboard commands (unbound by default; user assigns at
// chrome://extensions/shortcuts) ---
if (chrome.commands) {
    chrome.commands.onCommand.addListener(async (command) => {
        if (command === 'show-card-now') await fetchAndShowCard();
    });
}

// --- Toolbar badge + live overlay shells ---
// sessionState and ankiState are each written by exactly one module, so this
// single storage listener catches every session/connection transition: it
// repaints the badge and pushes the new snapshot to any connected overlay
// shell. Badge also repaints once per worker wake so a restarted SW never
// shows a stale badge.
registerShellPorts();
chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (changes.sessionState || changes.ankiState)) {
        refreshBadge();
        pushShellState();
    }
    if (area === 'local' && changes.blacklistUnlocks) armBlacklistExpiryAlarm();
    if (area === 'local' && (changes.selectedDeck || changes.lockdownWhitelist)) enforceBlockSettings();
});
refreshBadge();
