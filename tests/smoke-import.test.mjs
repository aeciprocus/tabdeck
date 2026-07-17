// Smoke test: the whole background module graph must import cleanly (this
// catches syntax errors, bad import paths, and unsafe evaluation-time cycle
// access) and register exactly the expected chrome event listeners.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installChromeStub } from './chrome-stub.mjs';

test('background/index.js imports and registers all listeners', async () => {
    const { chrome } = installChromeStub();
    await import('../background/index.js');

    assert.equal(chrome.runtime.onStartup._listeners.length, 1, 'onStartup');
    // handleAutoStart + setupContextMenus + first-run wizard
    assert.equal(chrome.runtime.onInstalled._listeners.length, 3, 'onInstalled');
    assert.equal(chrome.runtime.onMessage._listeners.length, 1, 'onMessage');
    assert.equal(chrome.alarms.onAlarm._listeners.length, 1, 'onAlarm');
    assert.equal(chrome.tabs.onUpdated._listeners.length, 1, 'tabs.onUpdated');
    assert.equal(chrome.tabs.onActivated._listeners.length, 1, 'tabs.onActivated');
    assert.equal(chrome.contextMenus.onClicked._listeners.length, 1, 'contextMenus.onClicked');

    // The dual-context client must have attached its global.
    assert.ok(globalThis.AnkiClient, 'AnkiClient global attached');
    assert.equal(typeof globalThis.AnkiClient.invoke, 'function');
});
