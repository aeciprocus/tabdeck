// client.js — shared AnkiConnect transport + connection diagnostics.
// DUAL-CONTEXT FILE: loaded as a classic <script> by popup.html / io-editor.html /
// setup.html AND side-effect-imported (`import './client.js'`) by the ES-module
// service worker. It therefore attaches AnkiClient to globalThis and must not
// use `export` syntax (which would break the classic-script pages). Convert to
// a real module only when those pages become type="module" (Phase 4).
// See docs/ONBOARDING_IMPLEMENTATION_GUIDE.md §1/§3 for the verified server
// behavior every classification rule below is based on.
(() => {
    const DEFAULT_PORT = 8765;

    const States = Object.freeze({
        CONNECTED: 'CONNECTED',
        PROFILE_NOT_OPEN: 'PROFILE_NOT_OPEN',
        ORIGIN_BLOCKED: 'ORIGIN_BLOCKED',
        APIKEY_REQUIRED: 'APIKEY_REQUIRED',
        PERMISSION_DENIED: 'PERMISSION_DENIED',
        FOREIGN_SERVICE: 'FOREIGN_SERVICE',
        OLD_ANKICONNECT: 'OLD_ANKICONNECT',
        TIMEOUT: 'TIMEOUT',
        UNREACHABLE: 'UNREACHABLE',
    });

    class AnkiClientError extends Error {
        // kind: 'unreachable' | 'timeout' | 'origin-blocked' | 'foreign' | 'api-error'
        constructor(kind, message, extra = {}) {
            super(message);
            this.name = 'AnkiClientError';
            this.kind = kind;
            Object.assign(this, extra);
        }
    }

    async function getConfig() {
        const { ankiConnectPort, ankiApiKey } =
            await chrome.storage.local.get(['ankiConnectPort', 'ankiApiKey']);
        const port = (Number.isInteger(ankiConnectPort) && ankiConnectPort > 0 && ankiConnectPort <= 65535)
            ? ankiConnectPort : DEFAULT_PORT;
        return {
            url: `http://127.0.0.1:${port}`,
            port,
            key: (typeof ankiApiKey === 'string' && ankiApiKey) ? ankiApiKey : null,
        };
    }

    async function rawRequest(bodyObj, timeoutMs, { omitKey = false } = {}) {
        const { url, key } = await getConfig();
        if (!omitKey && key !== null) bodyObj.key = key; // top-level field, per AnkiConnect API
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), timeoutMs);
        let response;
        try {
            response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(bodyObj),
                signal: ctl.signal,
            });
        } catch (e) {
            if (e.name === 'AbortError')
                throw new AnkiClientError('timeout', `AnkiConnect did not answer within ${timeoutMs} ms`);
            throw new AnkiClientError('unreachable', 'Could not reach AnkiConnect');
        } finally {
            clearTimeout(timer);
        }

        // Origin gate: 403 comes with an EMPTY body — classify before .json().
        if (response.status === 403)
            throw new AnkiClientError('origin-blocked', 'AnkiConnect refused this origin (HTTP 403)');
        let json;
        try {
            json = await response.json();
        } catch {
            throw new AnkiClientError('foreign', `Non-JSON response (HTTP ${response.status})`);
        }
        if (response.status !== 200 || typeof json !== 'object' || json === null || !('error' in json))
            throw new AnkiClientError('foreign', `Unexpected response shape (HTTP ${response.status})`);
        if (json.error) throw new AnkiClientError('api-error', json.error, { apiError: json.error });
        return json.result;
    }

    function invoke(action, params = {}, { timeoutMs = 60000 } = {}) {
        return rawRequest({ action, version: 6, params }, timeoutMs);
    }

    // AnkiClientError → connection state, or null when the error is an ordinary
    // action-level failure that says nothing about connectivity.
    function classifyError(e) {
        switch (e && e.kind) {
            case 'unreachable':    return States.UNREACHABLE;
            case 'timeout':        return States.TIMEOUT;
            case 'origin-blocked': return States.ORIGIN_BLOCKED;
            case 'foreign':        return States.FOREIGN_SERVICE;
            case 'api-error':
                if (e.apiError === 'valid api key must be provided') return States.APIKEY_REQUIRED;
                return null;
            default:               return States.UNREACHABLE;
        }
    }

    async function persistState(out) {
        const { ankiState } = await chrome.storage.local.get('ankiState');
        if (!ankiState || ankiState.state !== out.state) {
            await chrome.storage.local.set({ ankiState: out });
        }
    }

    // The two-probe classifier body (version → deckNames).
    async function runProbes() {
        try {
            const v = await invoke('version', {}, { timeoutMs: 2500 });
            const old = (typeof v === 'number' && v < 6);
            try {
                const decks = await invoke('deckNames', {}, { timeoutMs: 5000 });
                return Array.isArray(decks)
                    ? { state: old ? States.OLD_ANKICONNECT : States.CONNECTED, ankiConnectVersion: v }
                    : { state: States.FOREIGN_SERVICE };
            } catch (e2) {
                if (e2.kind === 'api-error' && /collection is not available/i.test(e2.apiError)) {
                    return { state: States.PROFILE_NOT_OPEN, ankiConnectVersion: v };
                }
                return { state: classifyError(e2) ?? States.FOREIGN_SERVICE, ankiConnectVersion: v };
            }
        } catch (e1) {
            return { state: classifyError(e1) ?? States.FOREIGN_SERVICE };
        }
    }

    // Diagnose (in-flight-deduped). Includes the stale-key self-heal: sending
    // a stored key to a server whose apiKey is null FAILS (AnkiConnect
    // requires key == apiKey exactly), which happens when the user unsets
    // AnkiConnect's key after testing — every request then looks like
    // APIKEY_REQUIRED for no visible reason. If a keyless retry succeeds, the
    // stored key is stale: drop it and re-run.
    let inflight = null;
    async function diagnose({ persist = true } = {}) {
        if (inflight) return inflight;
        inflight = (async () => {
            let out = await runProbes();
            if (out.state === States.APIKEY_REQUIRED) {
                const { key } = await getConfig();
                if (key !== null) {
                    try {
                        await rawRequest({ action: 'version', version: 6 }, 2500, { omitKey: true });
                        await chrome.storage.local.remove('ankiApiKey');
                        out = await runProbes();
                    } catch (_) { /* server genuinely wants a key; keep the state */ }
                }
            }
            out.checkedAt = Date.now();
            if (persist) await persistState(out);
            return out;
        })().finally(() => { inflight = null; });
        return inflight;
    }

    // The one-click connect handshake. MUST only be called from an explicit user
    // gesture: when the origin is not yet allowed it pops a modal dialog inside
    // Anki, and the HTTP response blocks until that dialog is dismissed (the
    // server is single-threaded, so every other request queues behind it).
    async function requestPermission({ timeoutMs = 300000 } = {}) {
        const t0 = Date.now();
        const r = await rawRequest({ action: 'requestPermission', version: 6 }, timeoutMs);
        // Source returns `requireApikey`; the README documents `requireApiKey`.
        const requireApiKey = !!(r && (r.requireApikey ?? r.requireApiKey));
        return {
            permission: r && r.permission,
            requireApiKey,
            version: r && r.version,
            elapsedMs: Date.now() - t0,
        };
    }

    // Passive cache maintenance: callers report the outcome of their real
    // traffic so the popup can paint an honest footer without extra polling.
    async function noteResult(ok, error) {
        let next = null;
        if (ok) {
            next = { state: States.CONNECTED };
        } else {
            const s = classifyError(error);
            if (s) next = { state: s };
        }
        if (!next) return;              // action-level error: connectivity unknown, leave cache
        next.checkedAt = Date.now();
        await persistState(next);
    }

    globalThis.AnkiClient = {
        States, AnkiClientError,
        invoke, diagnose, requestPermission, noteResult, classifyError, getConfig,
    };
})();
