// background/modes/blacklist.js — blacklist review-gates (visit a listed site →
// review a quota of cards → earn a timed unlock token for that pattern).
import { MSG } from '../../shared/messages.js';
import { deckHasAnythingDue } from '../anki/mirror.js';
import { sendMessage, waitForTabComplete } from '../tabs.js';
import { injectLockdownOverlay } from './lockdown.js';
import { fetchAndShowCard } from '../session.js';
import { updateSession } from '../session-state.js';
import { isDisclosureAccepted } from '../disclosure.js';

// Grant the timed unlock token a blacklist session was reviewing toward and
// tear the session state down. Shared by the quota-met path (earned it) and
// the no-cards paths (nothing left to earn it WITH — the deck is done, so the
// gate opens rather than looping "finished for the day" forever).
export async function grantBlacklistUnlock(session) {
    const { blacklistUnlocks = {} } = await chrome.storage.local.get('blacklistUnlocks');
    blacklistUnlocks[session.pattern] = Date.now() + session.durationMinutes * 60 * 1000;
    // The token grant and the session teardown must land together — `extra`
    // rides in the same atomic write.
    await updateSession({
        blacklistActiveSession: null,
        lockdownActive: false,
        lockdownCardsCompleted: 0,
        lockedTabId: null,
    }, { blacklistUnlocks });
}

// Trigger a forced-review session because the user navigated to a blacklisted
// site. We piggyback on the lockdown machinery (same overlay, same answer
// flow, same progress UI) but tag the session via `blacklistActiveSession` so
// answerCard knows to grant a per-pattern unlock token instead of starting the
// usual inter-lockdown break timer.
// A page load fires several tab updates; only the first may start a session.
let starting = false;

export async function startBlacklistReview(tabId, entry) {
    if (starting) return;
    starting = true;
    try {
        await startBlacklistReviewOnce(tabId, entry);
    } finally {
        starting = false;
    }
}

async function startBlacklistReviewOnce(tabId, entry) {
    // Consent gate: the blacklist may not lock anything before the Focus
    // disclosure was accepted. No token is granted either — the gate is
    // simply inert until consent exists.
    if (!(await isDisclosureAccepted())) {
        console.log(`BLACKLIST: '${entry.pattern}' hit ignored — Focus disclosure not accepted yet.`);
        return;
    }

    // Pre-flight: if the user has nothing left to review, there is nothing to
    // gate the site behind. Grant the unlock instead of trapping them in an
    // empty session that instantly ends in a "finished for the day" toast and
    // re-triggers on the next navigation (the endless-loop bug).
    const { selectedDeck } = await chrome.storage.local.get('selectedDeck');
    const due = await deckHasAnythingDue(selectedDeck);
    if (due === false) {
        console.log(`BLACKLIST: '${entry.pattern}' — deck finished; granting ${entry.durationMinutes} min unlock without a session.`);
        await grantBlacklistUnlock({ pattern: entry.pattern, durationMinutes: entry.durationMinutes });
        return;
    }
    if (due === null) {
        // Anki closed / no deck selected: we can't serve cards, so a session
        // would just be a blank locked page. Short grace instead of a trap;
        // the gate re-arms once Anki is back.
        console.warn(`BLACKLIST: '${entry.pattern}' — Anki unreachable or no deck; granting 5 min grace.`);
        await grantBlacklistUnlock({ pattern: entry.pattern, durationMinutes: 5 });
        return;
    }

    console.log(`BLACKLIST: hit on tab ${tabId}: ${entry.pattern} (quota ${entry.quota}, unlock ${entry.durationMinutes}m).`);
    await updateSession({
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
    sendMessage(tabId, { type: MSG.ENABLE_LOCKDOWN });
    // Tiny breather so the content script's message listener is wired before
    // SHOW_CARD lands.
    await new Promise(r => setTimeout(r, 100));
    await fetchAndShowCard();
}
