// background/anki/invoke.js — result-or-null wrappers over the shared client.
import './client.js'; // dual-context file; attaches AnkiClient to globalThis

// Thin wrapper over AnkiClient preserving the result-or-null contract every
// caller relies on. Real traffic also keeps the 'ankiState' cache honest.
export async function invokeAnkiConnect(action, params = {}) {
    try {
        const result = await AnkiClient.invoke(action, params);
        AnkiClient.noteResult(true);
        return result;
    } catch (error) {
        AnkiClient.noteResult(false, error);
        // Don't clutter the console for the routine profile-not-open case
        // (server string is lowercase "collection is not available").
        if (!(error.kind === 'api-error' && /collection is not available/i.test(error.apiError))) {
            console.warn(`AnkiConnect '${action}' failed:`, error.message);
        }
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
        console.warn(`AnkiConnect '${action}' failed:`, error.message);
        return false;
    }
}
