// background/modes/schedule.js — Focus Schedule enforcement (When2Meet grid → auto lockdown).
// `focusSchedule` is a [7][48] boolean grid (day = getDay(), slot = 30 min).
// A filled slot forces Focus on and refuses manual stops regardless of the
// lock — Emergency Unlock is the only escape, and it frees exactly one cycle
// (the next cycle then runs at 2× debt). `scheduleLocked` is a stronger opt-in
// tier: a 3-day commitment that also freezes the grid so you can't edit blocks
// away or un-lock early.
import { lockdownAlarmName, reviewAlarmName, autoResumeAlarmName } from '../scheduler.js';
import { startReviewTimer, stopReviewTimer } from '../session.js';
import { getSession, updateSession } from '../session-state.js';

export function currentSlotIsBlack(schedule, date = new Date()) {
    if (!Array.isArray(schedule) || schedule.length !== 7) return false;
    const slot = date.getHours() * 2 + (date.getMinutes() >= 30 ? 1 : 0);
    const day = schedule[date.getDay()];
    return !!(day && day[slot]);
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

// Reconcile actual Focus state with the schedule. Focus engages during any
// filled slot whenever a schedule exists — the lock is NOT required for that
// (the lock only governs whether you may manually stop). Runs every minute, on
// startup, and whenever the schedule/lock changes.
export async function evaluateSchedule() {
    const [{ focusSchedule, selectedDeck }, st] = await Promise.all([
        chrome.storage.local.get(['focusSchedule', 'selectedDeck']),
        getSession(),
    ]);

    const hasSchedule = Array.isArray(focusSchedule) &&
        focusSchedule.some(d => Array.isArray(d) && d.some(Boolean));
    if (!hasSchedule || !selectedDeck) {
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
        if (!st.scheduleEngaged || !alarmAlive) {
            await updateSession({ scheduleEngaged: true }, { lockdownEnabled: true });
            await startReviewTimer();
        }
    } else if (st.scheduleEngaged) {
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
export async function emergencyUnlock() {
    const [st, { lockdownDebt }] = await Promise.all([
        chrome.storage.local.get([
            'focusSchedule', 'lockdownTimerMinutes', 'lockdownTimerSeconds',
        ]),
        getSession(),
    ]);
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
    await updateSession({
        isTimerRunning: true,
        ...(inBlock ? { scheduleEngaged: true } : {}),
    }, { lockdownEnabled: true });
    chrome.alarms.create(lockdownAlarmName, { delayInMinutes: breakMin });
}
