// background/shell-port.js — live push channel to the v2 overlay shells.
//
// The overlay PULLS the authoritative card (GET_CURRENT_CARD); this Port
// carries only the data-light live state — session progress and connection
// health — so the shell UI updates the instant a transition happens instead
// of waiting for a content-script poke or a visibility change. Card payloads
// deliberately never ride the port (ARCHITECTURE §1: card data stays on the
// authenticated pull).
//
// MV3 lifetime: when the worker idles out, Chrome closes the port and the
// overlay reconnects lazily on its next refresh(); the fresh connection gets
// a full snapshot, so nothing is missed.
import { getSession } from './session-state.js';

export const SHELL_PORT_NAME = 'overlay-shell';

const ports = new Set();

async function snapshot() {
    const [session, { ankiState }] = await Promise.all([
        getSession(),
        chrome.storage.local.get('ankiState'),
    ]);
    return {
        t: 'shell-state',
        lockdown: {
            active: session.lockdownActive,
            completed: session.lockdownCardsCompleted || 0,
            total: session.lockdownTotalCards || 0,
            pauseUsed: session.lockdownPauseUsed,
            debt: session.lockdownDebt,
        },
        connection: ankiState
            ? { state: ankiState.state, checkedAt: ankiState.checkedAt }
            : null,
    };
}

export function registerShellPorts() {
    chrome.runtime.onConnect.addListener((port) => {
        if (port.name !== SHELL_PORT_NAME) return;
        ports.add(port);
        port.onDisconnect.addListener(() => ports.delete(port));
        // New shell gets the current truth immediately.
        snapshot().then((s) => {
            try { port.postMessage(s); } catch (_) { ports.delete(port); }
        });
    });
}

export async function pushShellState() {
    if (ports.size === 0) return;
    const s = await snapshot();
    for (const port of ports) {
        try { port.postMessage(s); } catch (_) { ports.delete(port); }
    }
}
