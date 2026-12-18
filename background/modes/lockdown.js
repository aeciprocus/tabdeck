// background/modes/lockdown.js — Focus/lockdown session engagement + overlay control.
import { MSG } from '../../shared/messages.js';
import { urlMatchesAnyPattern } from '../../shared/url-match.js';
import { lockdownAlarmName } from '../scheduler.js';
import { deckHasCardReady, deckHasAnythingDue } from '../anki/mirror.js';
import { sendMessage, broadcastMessageToAllTabs } from '../tabs.js';
import { playChime } from '../audio.js';
import { fetchAndShowCard } from '../session.js';
import { getSession, updateSession } from '../session-state.js';
import { isDisclosureAccepted } from '../disclosure.js';
import { activeFocusSettings } from './focus-settings.js';

// When the user bails on a session with Emergency Unlock, the NEXT lockdown
// session's card quota is multiplied by this factor. Cleared only once that
// penalty session is completed.
export const LOCKDOWN_DEBT_MULTIPLIER = 2;

// How long to wait before rechecking when no card is ready yet, growing with
// consecutive misses. A flat 1-minute retry used to mean a persistently-not-
// ready deck (a stats/serve mismatch, or a day-learning card not yet inside
// Anki's serve window) forced Anki's real window into review mode once every
// minute, forever — "the extension keeps flashing back to the card" even
// outside any session. Resets as soon as a session actually engages.
const RECHECK_BACKOFF_MINUTES = [1, 2, 5, 10, 15];

async function nextRecheckDelayMinutes() {
    const { lockdownRecheckMisses = 0 } = await chrome.storage.local.get('lockdownRecheckMisses');
    const tier = Math.min(lockdownRecheckMisses, RECHECK_BACKOFF_MINUTES.length - 1);
    await chrome.storage.local.set({ lockdownRecheckMisses: lockdownRecheckMisses + 1 });
    return RECHECK_BACKOFF_MINUTES[tier];
}

// Engage one Focus/lockdown session right now: verify Anki has a card, compute
// the quota (doubled when a skip debt is owed), lock the screen, and show the
// first card. If no card is ready, re-arm a backed-off recheck and return
// false so the session begins as soon as cards come due — otherwise the
// overlay would trap the user with nothing to answer.
export async function engageLockdownSession() {
    const [{ selectedDeck }, { lockdownActive, lockdownDebt }] =
        await Promise.all([
            chrome.storage.local.get(['selectedDeck']),
            getSession(),
        ]);
    if (lockdownActive) return true; // already in a session

    // Consent gate (defense in depth — the popup and evaluateSchedule gate
    // first): nothing may lock the screen before the Focus disclosure was
    // accepted once. No recheck alarm either; the chain simply stops.
    if (!(await isDisclosureAccepted())) {
        console.warn('LOCKDOWN: engagement blocked — Focus disclosure not accepted yet (disclosure.html).');
        return false;
    }

    let ready = selectedDeck ? await deckHasCardReady(selectedDeck) : false;
    // A scheduled block locks even when Anki can't be reached: leaving Anki
    // closed must not be a way to skip it. The overlay shows "Open Anki to
    // continue" and retries (session.js); Emergency Unlock is the way out.
    // A deck that is reachable but finished still doesn't lock.
    if (!ready && selectedDeck) {
        const { scheduleEngaged } = await getSession();
        if (scheduleEngaged && (await deckHasAnythingDue(selectedDeck)) === null) ready = true;
    }
    if (!ready) {
        const delay = await nextRecheckDelayMinutes();
        console.log(`LOCKDOWN: due but no cards available — rechecking in ${delay} minute(s).`);
        chrome.alarms.create(lockdownAlarmName, { delayInMinutes: delay });
        return false;
    }
    await chrome.storage.local.remove('lockdownRecheckMisses');

    // Quota comes from the schedule slot's Focus profile when one is active,
    // otherwise from the popup's Focus tab (manual sessions).
    const focus = await activeFocusSettings();

    // Debt penalty: if the user bailed out of a previous session with Emergency
    // Unlock, this session's quota is multiplied. The debt isn't cleared until
    // this bigger session is actually completed (see the quota-met branch in
    // answerCard), so a skip always costs 2× the cards and can't be chained.
    const baseQuota = focus.cards;
    const totalCards = lockdownDebt
        ? Math.ceil(baseQuota * LOCKDOWN_DEBT_MULTIPLIER)
        : baseQuota;

    await updateSession({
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

export async function injectLockdownOverlay() {
    const { lockdownWhitelist = [] } = await chrome.storage.local.get('lockdownWhitelist');
    const tabs = await chrome.tabs.query({ url: ["http://*/*", "https://*/*"], discarded: false });
    for (const tab of tabs) {
        if (urlMatchesAnyPattern(tab.url, lockdownWhitelist)) continue;
        sendMessage(tab.id, { type: MSG.ENABLE_LOCKDOWN });
    }
}

export async function removeLockdownOverlay() {
    await broadcastMessageToAllTabs({ type: MSG.DISABLE_LOCKDOWN });
    await updateSession({ lockdownActive: false });
    // Not awaited: the chime needs an offscreen document, and callers arm the
    // break alarm right after this returns. A schedule heartbeat landing in
    // that gap saw "in a block, no session, no alarm" and locked again.
    playChime().catch(() => {});
}
