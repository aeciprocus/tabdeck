// background/badge.js — toolbar badge as glanceable session/connection state.
// Empty when idle (no clutter); repainted from index.js hooks: sessionState /
// ankiState storage changes, every alarm tick (keeps the break countdown
// fresh at minute granularity), and worker wake.
//
// States, in priority order:
//   '!'  red    — session active but Anki unreachable (persistent-failure surfacing)
//   'N'  red    — Focus session live, N = cards left in the quota
//   'Nm' amber  — running, next session/card in ~N minutes (break or passive interval)
//   ''          — idle
import { getSession } from './session-state.js';
import { reviewAlarmName, lockdownAlarmName } from './scheduler.js';

// PROFILE_NOT_OPEN counts as "Anki present" — the session machinery can't
// serve cards, but that's a transient the user is likely mid-fixing; the
// alarm-based states stay more informative than a blanket '!'.
const badgeTickAlarmName = 'badgeTick';

const REACHABLE_STATES = new Set(['CONNECTED', 'PROFILE_NOT_OPEN']);

export async function refreshBadge() {
    if (!chrome.action) return;
    const [session, { ankiState }, breakAlarm, reviewAlarm] = await Promise.all([
        getSession(),
        chrome.storage.local.get('ankiState'),
        chrome.alarms.get(lockdownAlarmName),
        chrome.alarms.get(reviewAlarmName),
    ]);

    let text = '';
    let color = '#9b9a97';
    let title = 'TabDeck';

    if (session.lockdownActive) {
        const left = Math.max(0, (session.lockdownTotalCards || 0) - (session.lockdownCardsCompleted || 0));
        text = String(left);
        color = '#d44c47';
        title = `Focus session: ${left} card${left === 1 ? '' : 's'} left in the quota`;
    } else if (session.isTimerRunning) {
        const alarm = breakAlarm || reviewAlarm;
        if (alarm) {
            const msLeft = alarm.scheduledTime - Date.now();
            const min = Math.max(1, Math.ceil(msLeft / 60000));
            text = msLeft < 60000 ? '<1m' : `${min}m`;
            // Repaint when the minute count next drops; the once-a-minute
            // heartbeat is not aligned to it and left the badge up to a minute
            // behind the popup's countdown.
            const nextDrop = alarm.scheduledTime - (min - 1) * 60000 + 500;
            if (nextDrop > Date.now() + 1000 && msLeft >= 60000) {
                chrome.alarms.create(badgeTickAlarmName, { when: nextDrop });
            }
            color = '#e0ac00';
            const when = msLeft < 60000 ? 'under a minute' : `~${min} min`;
            title = breakAlarm ? `Focus break: next session in ${when}` : `Passive: next card in ${when}`;
        } else {
            text = '…';
            color = '#e0ac00';
            title = 'Session re-arming…';
        }
    }

    if ((session.isTimerRunning || session.lockdownActive) &&
        ankiState && !REACHABLE_STATES.has(ankiState.state)) {
        text = '!';
        color = '#d44c47';
        title = 'Anki unreachable, open the popup for fixes';
    }

    try {
        await chrome.action.setBadgeText({ text });
        await chrome.action.setBadgeBackgroundColor({ color });
        await chrome.action.setTitle({ title });
    } catch (_) { /* badge is cosmetic; never let it break a real flow */ }
}
