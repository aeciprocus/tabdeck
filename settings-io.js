// settings-io.js — Settings tab extras: blacklist starter lists and
// settings export/import.
(() => {
    'use strict';

    const $ = (id) => document.getElementById(id);

    // ---- blacklist starter lists --------------------------------------
    const PRESETS = {
        Social: ['instagram.com', 'x.com', 'twitter.com', 'facebook.com', 'tiktok.com', 'reddit.com'],
        Video: ['youtube.com', 'netflix.com', 'twitch.tv'],
        News: ['news.ycombinator.com', 'nytimes.com', 'cnn.com', 'bbc.com'],
    };
    const blacklistInput = $('blacklist-input');
    const presetRow = $('bl-presets');
    if (blacklistInput && presetRow) {
        for (const [name, hosts] of Object.entries(PRESETS)) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'tag-option';
            btn.textContent = `+ ${name}`;
            btn.style.direction = 'ltr'; // .tag-option is rtl so long tags clip on the left
            btn.title = hosts.join(', ');
            btn.addEventListener('click', () => {
                const have = new Set(blacklistInput.value.split('\n').map(l => l.trim().split(/\s+/)[0]));
                const add = hosts.filter(h => !have.has(h)).map(h => `${h} 5 30`);
                if (!add.length) return;
                const current = blacklistInput.value.trim();
                blacklistInput.value = (current ? current + '\n' : '') + add.join('\n');
                // popup.js saves the list on input.
                blacklistInput.dispatchEvent(new Event('input', { bubbles: true }));
            });
            presetRow.append(btn);
        }
    }

    // ---- export / import ----------------------------------------------
    // Preferences only. Left out on purpose: the AnkiConnect API key, session
    // state, skip debt and the schedule lock (an import must not undo a lock).
    const KEYS = [
        'selectedDeck', 'createDeck', 'timerMinutes', 'timerSeconds',
        'cardsPerLockdown', 'lockdownTimerMinutes', 'lockdownTimerSeconds',
        'focusProfiles', 'focusSchedule', 'lockdownWhitelist', 'blacklistEntries',
        'showCardTags', 'autoPlayAudio', 'completionChime',
        'autoResumeLockdown', 'autoResumeDelay', 'alwaysOnLockdown',
        'darkMode', 'rendererV2', 'ankiConnectPort',
    ];
    const statusEl = $('settings-io-status');
    const say = (text, bad = false) => {
        if (!statusEl) return;
        statusEl.textContent = text;
        statusEl.style.color = bad ? 'var(--danger)' : 'var(--text-secondary)';
    };

    const exportBtn = $('export-settings-btn');
    if (exportBtn) exportBtn.addEventListener('click', async () => {
        const settings = await chrome.storage.local.get(KEYS);
        const file = {
            tabdeck: 1,
            version: chrome.runtime.getManifest().version,
            exportedAt: new Date().toISOString(),
            settings,
        };
        const url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = `tabdeck-settings-${new Date().toISOString().slice(0, 10)}.json`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        say('Exported. The API key is not included.');
    });

    function validate(settings) {
        const out = {};
        for (const key of KEYS) {
            if (!(key in settings)) continue;
            const v = settings[key];
            if (key === 'focusSchedule') {
                if (!Array.isArray(v) || v.length !== 7 || v.some(d => !Array.isArray(d) || d.length !== 48)) continue;
            } else if (key === 'focusProfiles') {
                if (!Array.isArray(v) || !v.length) continue;
                out[key] = globalThis.FocusProfiles.normalizeProfiles(v);
                continue;
            } else if (key === 'lockdownWhitelist') {
                if (!Array.isArray(v) || v.some(x => typeof x !== 'string')) continue;
            } else if (key === 'blacklistEntries') {
                if (!Array.isArray(v) || v.some(e => !e || typeof e.pattern !== 'string'
                    || !Number.isFinite(e.quota) || !Number.isFinite(e.durationMinutes))) continue;
            } else if (key === 'ankiConnectPort') {
                if (!Number.isInteger(v) || v < 1 || v > 65535) continue;
            } else if (!['string', 'number', 'boolean'].includes(typeof v)) {
                continue;
            }
            out[key] = v;
        }
        return out;
    }

    const importBtn = $('import-settings-btn');
    const fileInput = $('import-settings-file');
    if (importBtn && fileInput) {
        importBtn.addEventListener('click', () => fileInput.click());
        fileInput.addEventListener('change', async () => {
            const file = fileInput.files[0];
            fileInput.value = '';
            if (!file) return;
            try {
                const { scheduleLocked, scheduleLockedUntil } =
                    await chrome.storage.local.get(['scheduleLocked', 'scheduleLockedUntil']);
                if (scheduleLocked && Date.now() < (scheduleLockedUntil || 0)) {
                    return say('The schedule is locked. Import after the lock ends.', true);
                }
                const parsed = JSON.parse(await file.text());
                if (!parsed || parsed.tabdeck !== 1 || typeof parsed.settings !== 'object') {
                    return say("That isn't a TabDeck settings file.", true);
                }
                const settings = validate(parsed.settings);
                const count = Object.keys(settings).length;
                if (!count) return say('No settings found in that file.', true);
                if (!confirm(`Replace ${count} settings with the ones in ${file.name}?`)) return;
                await chrome.storage.local.set(settings);
                location.reload();
            } catch (e) {
                say("Couldn't read that file.", true);
            }
        });
    }

    // ---- theme toggle: fade the icon through the swap -------------------
    const themeToggle = $('theme-toggle');
    if (themeToggle) {
        themeToggle.addEventListener('click', () => {
            themeToggle.classList.add('is-swapping');
            setTimeout(() => themeToggle.classList.remove('is-swapping'), 120);
        }, true);
    }
})();
