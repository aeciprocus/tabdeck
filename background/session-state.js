// background/session-state.js — the ONE writer of volatile session state.
//
// Why this exists: session state used to be ~10 loose storage keys written in
// sequences of chrome.storage.local.set() calls. An MV3 service worker can be
// killed between any two of those calls, leaving half-written state (the
// "locked but dead" class of bugs that evaluateSchedule's self-heal papers
// over). Here every transition is ONE set() containing the whole picture, so
// partial writes are unrepresentable.
//
// Storage layout:
//   sessionState        — the authoritative doc (this module's property)
//   <legacy keys>       — mirrors of the doc's fields, written in the SAME
//                         set() call. content.js and popup.js still read these
//                         (and get values that are now always mutually
//                         consistent). Dropped once those surfaces migrate
//                         (Phases 3–4). Nothing outside this module may WRITE
//                         a session key — UI surfaces request changes via
//                         messages (e.g. REQUEST_LOCKDOWN_PAUSE).
//
// NOT session state (separate keys, unchanged): user settings, cardQueue
// (large card payload), dailyStats, blacklistUnlocks*, lastNoCardsToastAt.
// (*blacklistUnlocks changes atomically WITH session teardown via the `extra`
// parameter — see grantBlacklistUnlock.)

export const SESSION_DEFAULTS = Object.freeze({
    v: 1,
    isTimerRunning: false,
    lockdownActive: false,
    lockdownCardsCompleted: 0,
    lockdownTotalCards: 0,
    lockedTabId: null,
    lockdownDebt: false,
    lockdownPauseUsed: false,
    lockdownPauseUntil: 0,
    blacklistActiveSession: null,
    scheduleEngaged: false,
    scheduleEmergencyUntil: 0,
});

const SESSION_FIELDS = Object.keys(SESSION_DEFAULTS).filter(k => k !== 'v');

// Serialize writes: two async flows patching concurrently must not lose each
// other's fields to a read-modify-write race. (Reads stay unserialized — same
// snapshot semantics a multi-key get() always had.)
let writeChain = Promise.resolve();

// One-time migration from the legacy loose keys. Runs lazily on first access
// after update — an MV3 worker woken by an alarm mid-session gets no
// onInstalled/onStartup, so eager-only migration would miss it.
async function ensureDoc() {
    const { sessionState } = await chrome.storage.local.get('sessionState');
    if (sessionState && sessionState.v === 1) return sessionState;

    const legacy = await chrome.storage.local.get(SESSION_FIELDS);
    const doc = { ...SESSION_DEFAULTS };
    for (const k of SESSION_FIELDS) {
        if (legacy[k] !== undefined) doc[k] = legacy[k];
    }
    // Write doc + full mirror set once, atomically.
    await chrome.storage.local.set({ sessionState: doc, ...mirrorOf(doc) });
    console.log('SESSION-STATE: migrated legacy keys → sessionState doc.');
    return doc;
}

function mirrorOf(doc) {
    const out = {};
    for (const k of SESSION_FIELDS) out[k] = doc[k];
    return out;
}

// Read the current session snapshot.
export async function getSession() {
    return ensureDoc();
}

// Apply `patch` (session fields only) atomically. `extra` rides in the same
// set() call for the rare non-session keys that must change together with a
// transition (settings toggles, blacklistUnlocks). Returns the new doc.
export async function updateSession(patch, extra = undefined) {
    const result = writeChain.then(async () => {
        for (const k of Object.keys(patch)) {
            if (!SESSION_FIELDS.includes(k)) {
                throw new Error(`updateSession: '${k}' is not a session field`);
            }
        }
        const doc = { ...(await ensureDoc()), ...patch };
        // Mirror only the patched keys: storage.onChanged consumers see exactly
        // the per-transition key sets the legacy code produced.
        await chrome.storage.local.set({
            sessionState: doc,
            ...Object.fromEntries(Object.keys(patch).map(k => [k, doc[k]])),
            ...(extra || {}),
        });
        return doc;
    });
    // Keep the chain alive even when a caller's write throws.
    writeChain = result.catch(() => {});
    return result;
}
