// shared/diagnostics.js — the "Copy diagnostics" report + the worker error log.
//
// DUAL-CONTEXT FILE (same contract as background/anki/client.js): loaded as a
// classic <script> by popup.html AND side-effect-imported by the ES-module
// service worker. Attaches `Diagnostics` to globalThis; must not use `export`.
//
// Why the popup collects the report itself instead of asking the worker for it:
// the single most valuable moment for a bug report is when the worker is wedged
// or dead. collect() therefore reads only chrome.storage + chrome.alarms, which
// the popup can do unaided; the worker is merely *pinged* so the report can say
// whether it answered. A diagnostics tool that needs a healthy worker cannot
// report the bug class that matters most.
//
// PRIVACY CONTRACT (PRIVACY.md — the extension collects nothing; this
// report is generated locally and pasted by the user, so it must be safe to
// paste in public). The report carries NO:
//   - page/browsing URLs, and no white/blacklist entries (counts only)
//   - deck, note-type, or tag names (booleans/counts only)
//   - card content of any kind (queue length only)
// Free-text error messages are additionally run through scrub() before storage.
(() => {
    const ERROR_LOG_KEY = 'errorLog';
    const MAX_ERRORS = 25;
    const MAX_MESSAGE_CHARS = 300;
    const MAX_STACK_FRAMES = 3;

    // Redact the things that leak into thrown-error text: page URLs, absolute
    // filesystem paths (which carry the OS account name), and e-mail addresses.
    // Loopback URLs survive on purpose — "which port did it try" is the single
    // most useful fact in a connection report, and it is not identifying.
    // Scrubbing is capped: callers keep at most a few hundred characters, and
    // these patterns should never be handed an unbounded string in the
    // service worker.
    const MAX_SCRUB_CHARS = 4000;

    function scrub(input) {
        if (input == null) return '';
        return String(input).slice(0, MAX_SCRUB_CHARS)
            // chrome-extension://<id>/background/x.js → background/x.js. The id is
            // sha256(install path) for unpacked loads, and the noise buries the
            // part that matters.
            .replace(/chrome-extension:\/\/[a-p]{32}\//gi, '')
            .replace(/\b[\w.+-]{1,64}@[\w-]{1,63}\.[\w.-]{1,63}\b/g, '<email>')
            .replace(/\bfile:\/\/\S*/gi, '<path>')
            // The account folder goes, up to the next separator — it can
            // contain a space ("John Smith"). The rest of the path stays: it
            // names the file that threw.
            .replace(/\b[A-Za-z]:\\Users\\[^\\\n]+/g, '<path>')
            .replace(/\/(?:Users|home)\/[^\/\n]+/g, '<path>')
            // Any scheme, not only http(s). Loopback survives only when the
            // host IS loopback — "localhost.example.com" is somebody's site.
            .replace(/\b[a-z][a-z0-9+.-]*:\/\/(?!(?:127\.0\.0\.1|localhost)(?=[:\/?#\s]|$))\S*/gi, '<url>');
    }

    // AnkiConnect's own error strings embed collection objects — "deck was not
    // found: Japanese::Core2k", "model was not found: 'Basic'". The fixed phrase
    // is the diagnostic; the tail is the user's data. Keep the phrase, drop the
    // tail (see the PRIVACY CONTRACT above: no deck/note-type/tag names).
    function scrubAnkiError(message) {
        return scrub(message)
            .replace(/"[^"]*"/g, '"<name>"')
            .replace(/'[^']*'/g, "'<name>'")
            .replace(/:\s*\S[\s\S]*$/, ': <name>');
    }

    // Settings that should be numbers are stored as whatever the input (or an
    // imported file) held. Only a number may reach the report — never the text.
    function num(v) {
        if (v === null || v === undefined || v === '') return null;
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
    }

    // Appends are serialized: two async failures landing together must not
    // read-modify-write over each other and lose an entry.
    let writeChain = Promise.resolve();

    function recordError(context, err, { scrubber = scrub } = {}) {
        const entry = {
            t: Date.now(),
            ctx: String(context || 'unknown').slice(0, 60),
            kind: (err && (err.kind || err.name)) || null,
            msg: scrubber((err && err.message) || err).slice(0, MAX_MESSAGE_CHARS),
        };
        const stack = err && err.stack;
        if (stack) {
            entry.at = scrub(stack).split('\n').slice(1, 1 + MAX_STACK_FRAMES)
                .map(l => l.trim().replace(/^at\s+/, '')).filter(Boolean);
        }
        writeChain = writeChain.then(async () => {
            const { [ERROR_LOG_KEY]: log } = await chrome.storage.local.get(ERROR_LOG_KEY);
            const next = Array.isArray(log) ? log.slice() : [];
            // Collapse repeats: a closed Anki with a 30-second passive timer
            // would otherwise push every other entry out of a 25-slot log.
            const last = next[next.length - 1];
            if (last && last.ctx === entry.ctx && last.msg === entry.msg) {
                next[next.length - 1] = { ...last, t: entry.t, n: (last.n || 1) + 1 };
            } else {
                next.push(entry);
            }
            await chrome.storage.local.set({
                [ERROR_LOG_KEY]: next.slice(-MAX_ERRORS),
            });
        }).catch(() => {});
        return writeChain;
    }

    // Worker-side global capture. Registered by background/index.js only, so the
    // popup never logs its own noise into the worker's log. No-ops where there
    // is nothing to listen on (node:test imports the same module graph).
    function installGlobalHandlers(scope = globalThis) {
        if (!scope || typeof scope.addEventListener !== 'function') return false;
        scope.addEventListener('error', (e) => {
            recordError('worker.onerror', e.error || { message: e.message });
        });
        scope.addEventListener('unhandledrejection', (e) => {
            recordError('worker.unhandledrejection', e.reason);
        });
        return true;
    }

    // Guarded: this module is also imported by node:test, which has no
    // navigator (or a Node-shaped one).
    function chromeVersion() {
        const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
        const m = /Chrom(?:e|ium)\/([\d.]+)/.exec(ua);
        return m ? m[1] : 'unknown';
    }

    function platform() {
        if (typeof navigator === 'undefined') return 'unknown';
        return (navigator.userAgentData && navigator.userAgentData.platform)
            || navigator.platform || 'unknown';
    }

    function ageSeconds(ts) {
        return (typeof ts === 'number' && ts > 0)
            ? Math.round((Date.now() - ts) / 1000) : null;
    }

    // Count painted cells in the weekly Focus grid without revealing the shape
    // of the user's week.
    function countScheduleCells(schedule) {
        if (!schedule) return 0;
        const vals = Array.isArray(schedule) ? schedule : Object.values(schedule);
        let n = 0;
        for (const v of vals) {
            if (Array.isArray(v)) n += v.filter(Boolean).length;
            else if (v) n += 1;
        }
        return n;
    }

    function countLines(text) {
        if (typeof text === 'string') return text.split('\n').filter(l => l.trim()).length;
        return Array.isArray(text) ? text.length : 0;
    }

    // Is the service worker's message router actually running? Chrome revives a
    // stopped worker to deliver a message, so a timeout here means it failed to
    // boot (module-load throw) or is wedged — exactly the state a bug report
    // needs to name. Never throws: false IS the diagnostic.
    function pingWorker(timeoutMs = 1500) {
        return new Promise((resolve) => {
            let settled = false;
            const done = (v) => { if (!settled) { settled = true; resolve(v); } };
            const timer = setTimeout(() => done(false), timeoutMs);
            try {
                chrome.runtime.sendMessage({ type: 'PING' }, (response) => {
                    clearTimeout(timer);
                    void chrome.runtime.lastError;   // read it: suppresses the console warning
                    done(!!(response && response.pong));
                });
            } catch (_) {
                clearTimeout(timer);
                done(false);
            }
        });
    }

    async function collect({ ping = true } = {}) {
        const local = await chrome.storage.local.get(null);
        const manifest = chrome.runtime.getManifest();

        let alarms = [];
        try {
            alarms = (await chrome.alarms.getAll()).map(a => a.name);
        } catch (_) { /* permission-less context; not fatal */ }

        const session = { ...(local.sessionState || {}) };
        // The blacklist pattern is a hostname the user browses — never leaves.
        if (session.blacklistActiveSession) {
            session.blacklistActiveSession = {
                pattern: '<redacted>',
                durationMinutes: session.blacklistActiveSession.durationMinutes,
            };
        }

        const anki = local.ankiState || {};
        return {
            report: 1,
            at: new Date().toISOString(),
            ext: {
                version: manifest.version,
                // Absent means classic (see content.js). Which renderer drew the
                // card is the first triage question on any display bug, so this
                // must track the setting exactly.
                renderer: local.rendererV2 === true ? 'v2' : 'classic',
                chrome: chromeVersion(),
                os: platform(),
            },
            worker: {
                responsive: ping ? await pingWorker() : null,
                alarms,
            },
            anki: {
                state: anki.state || 'never-checked',
                ankiConnectVersion: anki.ankiConnectVersion ?? null,
                checkedSecondsAgo: ageSeconds(anki.checkedAt),
                port: num(local.ankiConnectPort) ?? 8765,
                apiKeySet: !!local.ankiApiKey,
            },
            session,
            config: {
                deckSelected: !!local.selectedDeck,
                passiveInterval: `${num(local.timerMinutes) ?? '?'}m${num(local.timerSeconds) ?? '?'}s`,
                focusQuota: num(local.cardsPerLockdown),
                autoResume: !!local.autoResumeLockdown,
                autoResumeDelay: num(local.autoResumeDelay),
                alwaysOnLockdown: !!local.alwaysOnLockdown,
                chime: local.completionChime !== false,
                autoPlayAudio: local.autoPlayAudio !== false,
                showCardTags: !!local.showCardTags,
                darkMode: !!local.darkMode,
                whitelistCount: countLines(local.lockdownWhitelist),
                blacklistCount: countLines(local.blacklistEntries),
                scheduleCells: countScheduleCells(local.focusSchedule),
                scheduleLocked: !!local.scheduleLocked,
                focusProfiles: Array.isArray(local.focusProfiles) ? local.focusProfiles.length : 0,
                disclosureAccepted: !!local.lockdownDisclosureAcceptedAt,
                setupCompleted: !!local.setupCompletedAt,
            },
            storage: {
                cardQueueLength: Array.isArray(local.cardQueue) ? local.cardQueue.length : 0,
                keyCount: Object.keys(local).length,
            },
            errors: Array.isArray(local[ERROR_LOG_KEY]) ? local[ERROR_LOG_KEY] : [],
        };
    }

    globalThis.Diagnostics = {
        ERROR_LOG_KEY, MAX_ERRORS,
        scrub, scrubAnkiError, recordError, installGlobalHandlers, collect, pingWorker,
    };
})();
