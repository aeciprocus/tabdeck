// background/anki/invoke.js — result-or-null wrappers over the shared client.
import './client.js'; // dual-context file; attaches AnkiClient to globalThis
import '../../shared/diagnostics.js'; // dual-context file; attaches Diagnostics to globalThis

// Every AnkiConnect failure funnels through here, and both wrappers swallow it
// to keep callers null-checking instead of try/catching. That makes this the
// one place worth teeing into the diagnostics log — otherwise a tester's "it
// stopped working" arrives with nothing behind it. The routine profile-not-open
// case is excluded from both the console and the log.
function logAnkiFailure(action, error) {
    const routine = error.kind === 'api-error'
        && /collection is not available/i.test(error.apiError || '');
    if (routine) return;
    console.warn(`AnkiConnect '${action}' failed:`, error.message);
    Diagnostics.recordError(`anki.${action}`, error,
        { scrubber: Diagnostics.scrubAnkiError });
}

// Thin wrapper over AnkiClient preserving the result-or-null contract every
// caller relies on. Real traffic also keeps the 'ankiState' cache honest.
export async function invokeAnkiConnect(action, params = {}) {
    try {
        const result = await AnkiClient.invoke(action, params);
        AnkiClient.noteResult(true);
        return result;
    } catch (error) {
        AnkiClient.noteResult(false, error);
        logAnkiFailure(action, error);
        return null;
    }
}

// Variant for AnkiConnect actions whose success result is null (void actions
// like updateNoteFields): success can't be read off `result`, only off the
// absence of `error`. Returns true/false.
export async function invokeAnkiConnectOk(action, params = {}) {
    try {
        await AnkiClient.invoke(action, params);
        AnkiClient.noteResult(true);
        return true;
    } catch (error) {
        AnkiClient.noteResult(false, error);
        logAnkiFailure(action, error);
        return false;
    }
}
