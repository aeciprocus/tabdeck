// tests/anki-client.test.mjs — the connection classifier (AnkiClient.diagnose /
// invoke) against local mock servers that force each diagnosed state, plus an
// optional live smoke when a real AnkiConnect answers on 8765. The states and
// signals under test are the verified ones in
// docs/ONBOARDING_IMPLEMENTATION_GUIDE.md §1/§3.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { installChromeStub } from './chrome-stub.mjs';

const { store, calls } = installChromeStub();
await import('../background/anki/client.js');
const AnkiClient = globalThis.AnkiClient;

function mockServer(handler) {
    return new Promise((resolve) => {
        const srv = http.createServer((req, res) => {
            let body = '';
            req.on('data', (c) => { body += c; });
            req.on('end', () => handler(req, res, body));
        });
        srv.listen(0, '127.0.0.1', () => resolve(srv));
    });
}

function jsonReply(res, obj) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
}

// Run fn with a mock AnkiConnect on a fresh port wired into the client's
// config; always restores config and tears the server down (even the
// never-responding one, via closeAllConnections).
async function withServer(handler, fn) {
    const srv = await mockServer(handler);
    store.ankiConnectPort = srv.address().port;
    try {
        return await fn(srv);
    } finally {
        delete store.ankiConnectPort;
        srv.closeAllConnections?.();
        await new Promise((r) => srv.close(r));
    }
}

test('UNREACHABLE: nothing listening → fetch rejects', async () => {
    // Grab a real free port, then close it so the dial is guaranteed refused.
    const srv = await mockServer(() => {});
    const port = srv.address().port;
    await new Promise((r) => srv.close(r));
    store.ankiConnectPort = port;
    try {
        const s = await AnkiClient.diagnose();
        assert.equal(s.state, 'UNREACHABLE');
    } finally {
        delete store.ankiConnectPort;
    }
});

test('FOREIGN_SERVICE: 200 but not AnkiConnect JSON', async () => {
    await withServer((req, res) => { res.writeHead(200); res.end('hello world'); }, async () => {
        const s = await AnkiClient.diagnose();
        assert.equal(s.state, 'FOREIGN_SERVICE');
    });
});

test('ORIGIN_BLOCKED: HTTP 403 with empty body (the gate signal)', async () => {
    await withServer((req, res) => { res.writeHead(403); res.end(); }, async () => {
        const s = await AnkiClient.diagnose();
        assert.equal(s.state, 'ORIGIN_BLOCKED');
    });
});

test('APIKEY_REQUIRED: the exact pre-dispatch error string', async () => {
    await withServer(
        (req, res) => jsonReply(res, { result: null, error: 'valid api key must be provided' }),
        async () => {
            const s = await AnkiClient.diagnose();
            assert.equal(s.state, 'APIKEY_REQUIRED');
        },
    );
});

test('PROFILE_NOT_OPEN: version ok, collection actions unavailable', async () => {
    await withServer((req, res, body) => {
        const { action } = JSON.parse(body);
        if (action === 'version') jsonReply(res, { result: 6, error: null });
        else jsonReply(res, { result: null, error: 'collection is not available' });
    }, async () => {
        const s = await AnkiClient.diagnose();
        assert.equal(s.state, 'PROFILE_NOT_OPEN');
        assert.equal(s.ankiConnectVersion, 6);
    });
});

test('OLD_ANKICONNECT: version < 6', async () => {
    await withServer((req, res, body) => {
        const { action } = JSON.parse(body);
        if (action === 'version') jsonReply(res, { result: 4, error: null });
        else jsonReply(res, { result: ['Default'], error: null });
    }, async () => {
        const s = await AnkiClient.diagnose();
        assert.equal(s.state, 'OLD_ANKICONNECT');
        assert.equal(s.ankiConnectVersion, 4);
    });
});

test('CONNECTED: version 6 + deckNames array', async () => {
    await withServer((req, res, body) => {
        const { action } = JSON.parse(body);
        if (action === 'version') jsonReply(res, { result: 6, error: null });
        else jsonReply(res, { result: ['Default', 'MCAT'], error: null });
    }, async () => {
        const s = await AnkiClient.diagnose();
        assert.equal(s.state, 'CONNECTED');
        assert.equal(s.ankiConnectVersion, 6);
    });
});

test('timeout classification: silent server → AnkiClientError kind timeout', async () => {
    await withServer(() => { /* accept, never respond */ }, async () => {
        await assert.rejects(
            AnkiClient.invoke('version', {}, { timeoutMs: 150 }),
            (e) => e.name === 'AnkiClientError' && e.kind === 'timeout',
        );
        // and the classifier maps it to the TIMEOUT state
        const err = await AnkiClient.invoke('version', {}, { timeoutMs: 150 }).catch((e) => e);
        assert.equal(AnkiClient.classifyError(err), 'TIMEOUT');
    });
});

test('api-error passthrough: action-level errors are NOT connection states', async () => {
    await withServer(
        (req, res) => jsonReply(res, { result: null, error: 'cannot create note because it is a duplicate' }),
        async () => {
            const err = await AnkiClient.invoke('addNote', {}).catch((e) => e);
            assert.equal(err.kind, 'api-error');
            assert.equal(AnkiClient.classifyError(err), null, 'duplicate note must not paint the footer');
        },
    );
});

test('stored ankiApiKey travels as the top-level `key` field', async () => {
    let seenKey;
    await withServer((req, res, body) => {
        seenKey = JSON.parse(body).key;
        jsonReply(res, { result: 6, error: null });
    }, async () => {
        store.ankiApiKey = 'sekret';
        try {
            await AnkiClient.invoke('version');
        } finally {
            delete store.ankiApiKey;
        }
        assert.equal(seenKey, 'sekret');
    });
});

test('ankiState cache: persisted on change, not rewritten when unchanged', async () => {
    await withServer((req, res, body) => {
        const { action } = JSON.parse(body);
        if (action === 'version') jsonReply(res, { result: 6, error: null });
        else jsonReply(res, { result: [], error: null });
    }, async () => {
        delete store.ankiState;
        await AnkiClient.diagnose();
        assert.equal(store.ankiState?.state, 'CONNECTED');
        const setsAfterFirst = calls.storageSet;
        await AnkiClient.diagnose();
        assert.equal(calls.storageSet, setsAfterFirst, 'same state must not rewrite storage');
    });
});

test('live smoke: real AnkiConnect on 8765 (skipped when not running)', async (t) => {
    delete store.ankiConnectPort;
    // Cheap reachability probe with a short budget; anything other than a real
    // AnkiConnect envelope skips (a foreign dev server on 8765 is not a failure
    // of THIS suite).
    let live = false;
    try {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 800);
        const resp = await fetch('http://127.0.0.1:8765', {
            method: 'POST',
            body: JSON.stringify({ action: 'version', version: 6 }),
            signal: ctl.signal,
        });
        clearTimeout(timer);
        const json = await resp.json().catch(() => null);
        live = !!json && json.result === 6 && json.error === null;
    } catch { /* not reachable */ }
    if (!live) return t.skip('AnkiConnect not reachable on 8765');

    const s = await AnkiClient.diagnose();
    assert.ok(
        s.state === 'CONNECTED' || s.state === 'PROFILE_NOT_OPEN',
        `live state was ${s.state}`,
    );
    assert.equal(s.ankiConnectVersion, 6);
});

test('self-heal: stale stored key is dropped when the server wants none', async () => {
    // Real AnkiConnect requires key === apiKey EXACTLY, so a server whose
    // apiKey is null rejects any stored key with the same error a wrong key
    // gets. The mock mirrors that.
    await withServer((req, res, body) => {
        const parsed = JSON.parse(body);
        if (parsed.key !== undefined) {
            jsonReply(res, { result: null, error: 'valid api key must be provided' });
        } else if (parsed.action === 'version') {
            jsonReply(res, { result: 6, error: null });
        } else {
            jsonReply(res, { result: ['Default'], error: null });
        }
    }, async () => {
        store.ankiApiKey = 'stale-from-old-test';
        const s = await AnkiClient.diagnose();
        assert.equal(s.state, 'CONNECTED', 'keyless retry must succeed and re-diagnose');
        assert.equal(store.ankiApiKey, undefined, 'stale key removed from storage');
    });
});

test('self-heal does NOT fire when the server genuinely wants a key', async () => {
    await withServer((req, res, body) => {
        const parsed = JSON.parse(body);
        if (parsed.key === 'right-key' && parsed.action === 'version') {
            jsonReply(res, { result: 6, error: null });
        } else {
            jsonReply(res, { result: null, error: 'valid api key must be provided' });
        }
    }, async () => {
        store.ankiApiKey = 'wrong-key';
        const s = await AnkiClient.diagnose();
        assert.equal(s.state, 'APIKEY_REQUIRED');
        assert.equal(store.ankiApiKey, 'wrong-key', 'a wrong-but-wanted key must NOT be deleted');
        delete store.ankiApiKey;
    });
});
