// shared/focus-profiles.js — named Focus profiles and the schedule cells that
// reference them.
//
// DUAL-CONTEXT FILE (same pattern as background/anki/client.js): loaded as a
// classic <script> by popup.html and side-effect-imported by the ES-module
// worker, so it attaches globalThis.FocusProfiles and must not use `export`.
//
// Model
//   focusProfiles : [{ id, name, cards, minutes, seconds, color }]
//   focusSchedule : [7][48] cells, each `false` or a profile id
//
// The grid used to hold plain booleans. `true` still reads as "the first
// profile", and migrateSchedule() rewrites it in place the first time the
// popup saves — so an existing schedule keeps working untouched.
(() => {
    const SLOTS = 48;
    const PALETTE = ['#2e2e2e', '#4a90d9', '#4fbf72', '#e2a252', '#9b6ede', '#e268b8', '#3fc4c4', '#d44c47'];

    function makeId() {
        return 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    }

    const clampInt = (v, def, min, max) => {
        const n = parseInt(v, 10);
        if (!Number.isFinite(n)) return def;
        return Math.min(max, Math.max(min, n));
    };

    function sanitize(p, i = 0) {
        let minutes = clampInt(p && p.minutes, 5, 0, 600);
        let seconds = clampInt(p && p.seconds, 0, 0, 59);
        // Show the one-minute floor breakSeconds() applies, not "0:00".
        if (minutes === 0) { minutes = 1; seconds = 0; }
        return {
            id: (p && p.id) ? String(p.id) : makeId(),
            name: (p && String(p.name || '').trim().slice(0, 24)) || `Mode ${i + 1}`,
            cards: clampInt(p && p.cards, 5, 1, 999),
            minutes,
            seconds,
            color: (p && p.color) || PALETTE[i % PALETTE.length],
        };
    }

    // Always yields at least one profile. On first run it's seeded from the
    // user's existing manual Focus settings, so turning on the schedule
    // doesn't silently change their quota or break length.
    function normalizeProfiles(raw, legacy = {}) {
        if (Array.isArray(raw) && raw.length) return raw.map(sanitize);
        return [sanitize({
            id: 'default',
            name: 'Focus',
            cards: legacy.cardsPerLockdown,
            minutes: legacy.lockdownTimerMinutes,
            seconds: legacy.lockdownTimerSeconds,
            color: PALETTE[0],
        })];
    }

    // A break shorter than a minute would re-lock instantly; the popup already
    // enforces this for manual sessions, so profiles get the same floor.
    function breakSeconds(profile) {
        const raw = (profile.minutes || 0) * 60 + (profile.seconds || 0);
        return Math.max(60, raw);
    }

    function migrateSchedule(schedule, defaultId) {
        if (!Array.isArray(schedule) || schedule.length !== 7) return schedule;
        return schedule.map(day => {
            const row = new Array(SLOTS).fill(false);
            if (!Array.isArray(day)) return row;
            for (let i = 0; i < SLOTS; i++) {
                const v = day[i];
                if (!v) continue;
                row[i] = (v === true) ? defaultId : String(v);
            }
            return row;
        });
    }

    // Which profile owns the half-hour slot `date` falls in (null = free).
    function slotProfileId(schedule, date = new Date()) {
        if (!Array.isArray(schedule) || schedule.length !== 7) return null;
        const slot = date.getHours() * 2 + (date.getMinutes() >= 30 ? 1 : 0);
        const day = schedule[date.getDay()];
        const v = day && day[slot];
        if (!v) return null;
        return v === true ? 'default' : String(v);
    }

    // Falls back to the first profile: a cell pointing at a deleted profile
    // must still block, or deleting a profile would silently free the day.
    function profileById(profiles, id) {
        if (!Array.isArray(profiles) || !profiles.length) return null;
        return profiles.find(p => p.id === id) || profiles[0];
    }

    function scheduleHasAnyBlock(schedule) {
        return Array.isArray(schedule) && schedule.some(d => Array.isArray(d) && d.some(Boolean));
    }

    globalThis.FocusProfiles = {
        SLOTS, PALETTE, makeId, sanitize, normalizeProfiles,
        breakSeconds, migrateSchedule, slotProfileId, profileById, scheduleHasAnyBlock,
    };
})();
