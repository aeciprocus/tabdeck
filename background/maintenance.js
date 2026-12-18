// background/maintenance.js — the "Reset extension state" recovery tool
// (ARCHITECTURE §6 Phase 3). Un-wedges a stuck session: clears session alarms,
// resets the sessionState doc, drops the card queue, and tears the overlay
// down everywhere. Deliberately NOT reset: user settings, the schedule (its
// heartbeat re-engages a filled block right after — this tool recovers wedges,
// it is not a lockdown bypass), the disclosure consent, and lockdownDebt
// (clearing debt here would be a free Emergency-Unlock escape).
import { MSG } from '../shared/messages.js';
import { reviewAlarmName, lockdownAlarmName, autoResumeAlarmName } from './scheduler.js';
import { broadcastMessageToAllTabs } from './tabs.js';
import { stopOffscreenAudio } from './audio.js';
import { getSession, updateSession, SESSION_DEFAULTS } from './session-state.js';

export async function resetExtensionState() {
    await chrome.alarms.clear(reviewAlarmName);
    await chrome.alarms.clear(lockdownAlarmName);
    await chrome.alarms.clear(autoResumeAlarmName);
    // (The 1-minute schedule heartbeat stays armed on purpose.)

    const { lockdownDebt } = await getSession();
    const defaults = Object.fromEntries(
        Object.entries(SESSION_DEFAULTS).filter(([k]) => k !== 'v'),
    );
    await updateSession(
        { ...defaults, lockdownDebt },              // debt survives the reset
        { cardQueue: [], lockdownEnabled: false },  // rides in the same atomic write
    );

    await chrome.storage.local.remove(
        ['deckConfirmedEmptyAt', 'lockdownRecheckMisses', 'lastNoCardsToastAt']);

    await broadcastMessageToAllTabs({ type: MSG.HIDE_CARD });
    await broadcastMessageToAllTabs({ type: MSG.DISABLE_LOCKDOWN });
    await stopOffscreenAudio();
    console.log('MAINTENANCE: extension session state reset.');
}
