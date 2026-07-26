// background/modes/focus-settings.js — "what are this session's numbers?"
//
// A Focus session's quota and break length come from the profile assigned to
// the current schedule slot; outside any block (a manual Start Focus Mode)
// they come from the popup's Focus tab, exactly as before profiles existed.
// Kept dependency-free on purpose: lockdown.js, session.js and schedule.js all
// need it, and routing it through any of them would add an import cycle.
import '../../shared/focus-profiles.js';

export async function activeFocusSettings(now = new Date()) {
    const {
        focusSchedule, focusProfiles,
        cardsPerLockdown, lockdownTimerMinutes, lockdownTimerSeconds,
    } = await chrome.storage.local.get([
        'focusSchedule', 'focusProfiles',
        'cardsPerLockdown', 'lockdownTimerMinutes', 'lockdownTimerSeconds',
    ]);

    const FP = globalThis.FocusProfiles;
    const legacy = { cardsPerLockdown, lockdownTimerMinutes, lockdownTimerSeconds };
    const id = FP.slotProfileId(focusSchedule, now);

    if (id) {
        const profiles = FP.normalizeProfiles(focusProfiles, legacy);
        const p = FP.profileById(profiles, id);
        if (p) {
            return {
                cards: p.cards,
                breakSeconds: FP.breakSeconds(p),
                profileName: p.name,
                fromProfile: true,
            };
        }
    }

    const mm = parseInt(lockdownTimerMinutes, 10);
    const ss = parseInt(lockdownTimerSeconds, 10);
    return {
        cards: parseInt(cardsPerLockdown, 10) || 5,
        breakSeconds: Math.max(60,
            (Number.isFinite(mm) ? mm : 5) * 60 + (Number.isFinite(ss) ? ss : 0)),
        profileName: null,
        fromProfile: false,
    };
}
