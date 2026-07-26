// background/disclosure.js — consent gate for the Focus/lockdown features
// (ARCHITECTURE §6 Phase 3: disclosure BEFORE lockdown/schedule can engage).
// The flag is set exactly once by disclosure.html and never un-sets, so
// guarding the session ENTRY points is sufficient; the popup additionally
// opens disclosure.html instead of starting anything while the flag is absent.
export const DISCLOSURE_KEY = 'lockdownDisclosureAcceptedAt';

export async function isDisclosureAccepted() {
    const v = await chrome.storage.local.get(DISCLOSURE_KEY);
    return !!v[DISCLOSURE_KEY];
}
