// background/modes/schedule.js — Focus Schedule enforcement (When2Meet grid → auto lockdown).
// `focusSchedule` is a [7][48] boolean grid (day = getDay(), slot = 30 min).
// A filled slot forces Focus on and refuses manual stops regardless of the
// lock — Emergency Unlock is the only escape, and it frees exactly one cycle
// (the next cycle then runs at 2× debt). `scheduleLocked` is a stronger opt-in
// tier: a 3-day commitment that also freezes the grid so you can't edit blocks
// away or un-lock early.
import { lockdownAlarmName, reviewAlarmName, autoResumeAlarmName } from '../scheduler.js';
import { startReviewTimer, stopReviewTimer, saveQueue } from '../session.js';
import { grantBlacklistUnlock } from './blacklist.js';
import { broadcastMessageToAllTabs } from '../tabs.js';
import { MSG } from '../../shared/messages.js';
import { getSession, updateSession } from '../session-state.js';
import { isDisclosureAccepted } from '../disclosure.js';
import { activeFocusSettings } from './focus-settings.js';
import '../../shared/focus-profiles.js';

// A cell now holds a Focus-profile id (or false); `true` from a pre-profiles
// schedule still counts as blocking. Boolean contract kept for callers.
export function currentSlotIsBlack(schedule, date = new Date()) {
    return globalThis.FocusProfiles.slotProfileId(schedule, date) !== null;
}

// True iff a manual Stop should be refused right now. A filled schedule slot
// always refuses Stop — Emergency Unlock is the only bail. No longer gated on
// `scheduleLocked` (which now only governs the 3-day grid-edit freeze).
export async function isScheduleStopBlocked() {
    const [{ focusSchedule }, { scheduleEmergencyUntil }] = await Promise.all([
        chrome.storage.local.get('focusSchedule'), getSession(),
    ]);
    if (scheduleEmergencyUntil && Date.now() < scheduleEmergencyUntil) return false;
    return currentSlotIsBlack(focusSchedule);
}

// A scheduled block keeps the deck and the whitelist it started with. A
// finished deck frees the block and a whitelisted site is exempt from it, so
// being able to change either mid-block would make "pick an empty deck" or
// "whitelist this site" a one-click way out. The popup disables both controls
// during a block; this puts things back if they change anyway. Removing a site
// from the whitelist is allowed — that only makes the block stricter.
// Returns true if it had to change anything.
export async function enforceBlockSettings() {
    const { blockDeck, blockWhitelist, selectedDeck, lockdownWhitelist = [] } =
        await chrome.storage.local.get(['blockDeck', 'blockWhitelist', 'selectedDeck', 'lockdownWhitelist']);
    const fix = {};
    if (blockDeck && blockDeck !== selectedDeck) fix.selectedDeck = blockDeck;
    if (Array.isArray(blockWhitelist) && Array.isArray(lockdownWhitelist)) {
        const kept = lockdownWhitelist.filter(h => blockWhitelist.includes(h));
        if (kept.length !== lockdownWhitelist.length) fix.lockdownWhitelist = kept;
    }
    if (!Object.keys(fix).length) return false;
    if (!(await isScheduleStopBlocked())) return false;
    await chrome.storage.local.set(fix);
    return true;
}

// Reconcile actual Focus state with the schedule. Focus engages during any
// filled slot whenever a schedule exists — the lock is NOT required for that
// (the lock only governs whether you may manually stop). Runs every minute, on
// startup, and whenever the schedule/lock changes.
export async function evaluateSchedule() {
    const [{ focusSchedule, selectedDeck }, st] = await Promise.all([
        chrome.storage.local.get(['focusSchedule', 'selectedDeck']),
        getSession(),
    ]);

    const hasSchedule = globalThis.FocusProfiles.scheduleHasAnyBlock(focusSchedule);
    if (!hasSchedule || !selectedDeck) {
        await chrome.storage.local.remove(['blockDeck', 'blockWhitelist']);
        if (st.scheduleEngaged) {
            await updateSession({ scheduleEngaged: false });
            await stopReviewTimer();
        }
        return;
    }

    // Consent gate: a painted schedule stays saved but inert until the user
    // accepts the Focus disclosure (the popup opens disclosure.html when a
    // grid is painted pre-consent; this is the enforcement half).
    if (!(await isDisclosureAccepted())) {
        await chrome.storage.local.remove(['blockDeck', 'blockWhitelist']);
        if (st.scheduleEngaged) {
            await updateSession({ scheduleEngaged: false });
            await stopReviewTimer();
        }
        return;
    }

    const reprieved = st.scheduleEmergencyUntil && Date.now() < st.scheduleEmergencyUntil;
    const shouldEngage = currentSlotIsBlack(focusSchedule) && !reprieved;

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
        // The deck is fixed for the length of the block (see enforceBlockSettings).
        const { blockDeck, blockWhitelist, lockdownWhitelist = [] } =
            await chrome.storage.local.get(['blockDeck', 'blockWhitelist', 'lockdownWhitelist']);
        if (!blockDeck || !Array.isArray(blockWhitelist)) {
            await chrome.storage.local.set({
                blockDeck: blockDeck || selectedDeck,
                blockWhitelist: Array.isArray(blockWhitelist) ? blockWhitelist : lockdownWhitelist,
            });
        }
        if (!st.scheduleEngaged || !alarmAlive) {
            await updateSession({ scheduleEngaged: true }, { lockdownEnabled: true });
            await startReviewTimer();
        }
    } else {
        await chrome.storage.local.remove(['blockDeck', 'blockWhitelist']);
    }
    if (!shouldEngage && st.scheduleEngaged) {
        await updateSession({ scheduleEngaged: false });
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
const GATE_SKIP_GRACE_MINUTES = 5;

export async function emergencyUnlock() {
    const [st, session] = await Promise.all([
        chrome.storage.local.get(['focusSchedule']),
        getSession(),
    ]);
    const { lockdownDebt } = session;

    // A site gate is not a Focus session: skipping one must not start Focus,
    // arm a break alarm or charge skip debt to someone who only uses the
    // blacklist. It opens the gate for the same short grace the gate gives
    // when Anki is closed, then the site is gated again.
    if (session.blacklistActiveSession) {
        await grantBlacklistUnlock({
            pattern: session.blacklistActiveSession.pattern,
            durationMinutes: GATE_SKIP_GRACE_MINUTES,
        });
        await saveQueue([]);
        await broadcastMessageToAllTabs({ type: MSG.DISABLE_LOCKDOWN });
        return;
    }

    // Nothing is locked, so there is nothing to skip. Without this, a click on
    // the popup's button while idle would start Focus at 2×.
    if (!session.lockdownActive) return;

    if (lockdownDebt) return; // already owed — can't chain skips

    await updateSession({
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

    // One cycle of freedom = one break-timer, taken from the profile running
    // this block (or the manual Focus settings outside a schedule).
    const breakMin = (await activeFocusSettings()).breakSeconds / 60;

    // When inside a filled block, mark the schedule "engaged" so its heartbeat
    // treats this as a normal between-cycles break and leaves our alarm alone
    // (instead of re-arming it). Outside a schedule, the alarm just drives the
    // next manual cycle. Either way the next session reads the 2× debt.
    const inBlock = currentSlotIsBlack(st.focusSchedule);
    await updateSession({
        isTimerRunning: true,
        ...(inBlock ? { scheduleEngaged: true } : {}),
    }, { lockdownEnabled: true });
    chrome.alarms.create(lockdownAlarmName, { delayInMinutes: breakMin });
}
