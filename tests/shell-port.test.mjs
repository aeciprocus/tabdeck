// The overlay shell port: connecting shells get an immediate snapshot,
// session/connection transitions get pushed, disconnected ports are dropped,
// and card data never rides the channel (the snapshot is data-light).
import test from 'node:test';
import assert from 'node:assert/strict';
import { installChromeStub } from './chrome-stub.mjs';

const boot = installChromeStub();
const { registerShellPorts, pushShellState, SHELL_PORT_NAME } =
    await import('../background/shell-port.js');
registerShellPorts();
const handleConnect = boot.chrome.runtime.onConnect._listeners[0];
assert.equal(typeof handleConnect, 'function');

const flush = () => new Promise((r) => setTimeout(r, 10));

function fakePort(name) {
    const disconnectListeners = [];
    return {
        name,
        posted: [],
        postMessage(m) { this.posted.push(m); },
        onMessage: { addListener() {} },
        onDisconnect: { addListener: (f) => disconnectListeners.push(f) },
        _disconnect() { disconnectListeners.forEach((f) => f()); },
    };
}

test('foreign ports are ignored', async () => {
    installChromeStub();
    const port = fakePort('devtools-panel');
    handleConnect(port);
    await flush();
    assert.equal(port.posted.length, 0);
});

test('a connecting shell receives an immediate data-light snapshot', async () => {
    const { store } = installChromeStub();
    store.sessionState = {
        v: 1, isTimerRunning: true, lockdownActive: true,
        lockdownCardsCompleted: 2, lockdownTotalCards: 5, lockedTabId: 1,
        lockdownDebt: false, lockdownPauseUsed: true, lockdownPauseUntil: 0,
        blacklistActiveSession: null, scheduleEngaged: false, scheduleEmergencyUntil: 0,
    };
    store.ankiState = { state: 'CONNECTED', checkedAt: 42 };
    store.cardQueue = [{ cardId: 9, question: 'SECRET' }];

    const port = fakePort(SHELL_PORT_NAME);
    handleConnect(port);
    await flush();

    assert.equal(port.posted.length, 1);
    const s = port.posted[0];
    assert.equal(s.t, 'shell-state');
    assert.deepEqual(s.lockdown, { active: true, completed: 2, total: 5, pauseUsed: true, debt: false });
    assert.deepEqual(s.connection, { state: 'CONNECTED', checkedAt: 42 });
    assert.ok(!JSON.stringify(s).includes('SECRET'), 'card data must never ride the port');

    port._disconnect();
});

test('pushShellState pushes transitions to connected shells', async () => {
    const { store } = installChromeStub();
    store.sessionState = {
        v: 1, isTimerRunning: true, lockdownActive: true,
        lockdownCardsCompleted: 0, lockdownTotalCards: 5, lockedTabId: 1,
        lockdownDebt: false, lockdownPauseUsed: false, lockdownPauseUntil: 0,
        blacklistActiveSession: null, scheduleEngaged: false, scheduleEmergencyUntil: 0,
    };
    const port = fakePort(SHELL_PORT_NAME);
    handleConnect(port);
    await flush();
    assert.equal(port.posted.length, 1);

    store.sessionState = { ...store.sessionState, lockdownCardsCompleted: 3 };
    store.ankiState = { state: 'UNREACHABLE', checkedAt: 99 };
    await pushShellState();

    assert.equal(port.posted.length, 2);
    assert.equal(port.posted[1].lockdown.completed, 3);
    assert.equal(port.posted[1].connection.state, 'UNREACHABLE');

    port._disconnect();
});

test('disconnected shells stop receiving pushes', async () => {
    installChromeStub();
    const port = fakePort(SHELL_PORT_NAME);
    handleConnect(port);
    await flush();
    const before = port.posted.length;

    port._disconnect();
    await pushShellState();
    assert.equal(port.posted.length, before, 'no pushes after disconnect');
});
