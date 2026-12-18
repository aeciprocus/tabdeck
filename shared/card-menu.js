// shared/card-menu.js — the "More" menu model, shared by both renderers.
//
// CLASSIC SCRIPT (attaches globalThis.CardMenu): loaded as a content script
// alongside content.js AND via <script> in overlay.html, so the legacy and v2
// shells render the same menu and answer the same keys. The background
// implements the actions (background/anki/card-actions.js).
//
// Only actions AnkiConnect can genuinely perform are listed. Deliberately
// ABSENT, with reasons (see docs/TESTING.md):
//   • Bury Card/Note   — AnkiConnect exposes no bury action; the only way
//                        would be writing card.queue directly, which skips
//                        Anki's real bury logic (siblings, odue). Not faked.
//   • Deck Options / Previous Card Info / Create Copy — Anki-GUI-only dialogs.
//   • Record/Replay Own Voice — needs microphone capture; out of scope.
//   • Auto Advance     — an Anki reviewer timer, not a collection action.
(() => {
    // Keyboard shortcuts are Anki's own WHERE THE BROWSER ALLOWS IT. Anki's
    // Ctrl+1..7 (flags), ⇧⌘D (due date), ⌥⌘N (reset) and ⌘⌫ (delete) are
    // reserved by Chrome (tab switching, bookmarks, …), so those actions are
    // menu-only and show no shortcut rather than advertising a dead key.
    const ITEMS = [
        { id: 'flag',        label: 'Flag Card',            section: 'card',  kind: 'flags' },
        { id: 'suspendCard', label: 'Suspend Card',         section: 'card',  kbd: '@' },
        { id: 'forgetCard',  label: 'Reset Card',           section: 'card' },
        { id: 'setDueDate',  label: 'Set Due Date…',        section: 'card' },
        { id: 'cardInfo',    label: 'Card Info',            section: 'card',  kbd: 'I' },
        { id: 'markNote',    label: 'Mark Note',            section: 'note',  kbd: '*' },
        { id: 'suspendNote', label: 'Suspend Note',         section: 'note',  kbd: '!' },
        { id: 'deleteNote',  label: 'Delete Note',          section: 'note',  danger: true },
        { id: 'replayAudio', label: 'Replay Audio',         section: 'audio', kbd: 'R', audio: true },
        { id: 'pauseAudio',  label: 'Pause / Resume Audio', section: 'audio', kbd: '5', audio: true },
        { id: 'audioBack',   label: 'Audio −5s',            section: 'audio', kbd: '6', audio: true },
        { id: 'audioFwd',    label: 'Audio +5s',            section: 'audio', kbd: '7', audio: true },
    ];

    // Anki's flag palette (card.flags integer). 0 clears.
    const FLAGS = [
        { n: 1, name: 'Red',       color: '#e25252' },
        { n: 2, name: 'Orange',    color: '#e2a252' },
        { n: 3, name: 'Green',     color: '#4fbf72' },
        { n: 4, name: 'Blue',      color: '#4a90d9' },
        { n: 5, name: 'Pink',      color: '#e268b8' },
        { n: 6, name: 'Turquoise', color: '#3fc4c4' },
        { n: 7, name: 'Purple',    color: '#9b6ede' },
        { n: 0, name: 'None',      color: 'transparent' },
    ];

    // Actions that need a confirmation / a value before they run.
    const CONFIRM = {
        deleteNote: 'Delete this note (and all of its cards) from Anki?\n\nThis can be undone in Anki with Ctrl/Cmd+Z.',
        forgetCard: 'Reset this card?\n\nIt loses its review history and returns to the new queue.',
    };
    const PROMPT = {
        setDueDate: {
            text: 'Set due date: days from today.\n\n0 = today, 3 = in three days, 3-5 = a random day in that range. Add "!" to also change the interval (e.g. 3!).',
            def: '0',
        },
    };

    // Key → action id. Only keys the browser actually delivers to us and that
    // don't collide with our own review keys (1-4 = ease, Space/Enter, N, ,).
    function actionForKey(e) {
        if (e.ctrlKey || e.metaKey || e.altKey) return null;
        switch (e.key) {
            case '@': return 'suspendCard';   // Shift+2, like Anki
            case '!': return 'suspendNote';   // Shift+1
            case '*': return 'markNote';      // Shift+8
            case '5': return 'pauseAudio';
            case '6': return 'audioBack';
            case '7': return 'audioFwd';
        }
        const lower = (e.key || '').toLowerCase();
        if (lower === 'i') return 'cardInfo';
        if (lower === 'r') return 'replayAudio';
        return null;
    }

    // Card Info panel content, built from an AnkiConnect cardsInfo entry.
    function cardInfoRows(info) {
        if (!info) return [];
        const date = (ms) => ms ? new Date(ms).toLocaleString() : '-';
        const flagName = (FLAGS.find(f => f.n === info.flags) || {}).name || 'None';
        // Anki's raw numbers, made readable. `due` is a clock time (epoch
        // seconds) only for a card in its learning steps; for a review card it
        // is a day count from the collection's creation date, which this panel
        // doesn't have — so that row is left out rather than shown as a bare
        // integer. `interval` is days when positive, SECONDS when negative.
        const due = info.type === 0 ? 'New'
            : (info.due > 1e9 ? date(info.due * 1000) : null);
        const span = (sec) => sec < 60 ? `${sec} s`
            : sec < 3600 ? `${Math.round(sec / 60)} min`
            : `${Math.round(sec / 360) / 10} h`;
        const interval = !info.interval ? '-'
            : info.interval < 0 ? span(-info.interval)
            : `${info.interval} day${info.interval === 1 ? '' : 's'}`;
        return [
            ['Deck', info.deckName],
            ['Note type', info.modelName],
            ['Card', info.template || `#${(info.ord ?? 0) + 1}`],
            ...(due ? [['Due', due]] : []),
            ['Interval', interval],
            ['Ease', info.factor ? `${Math.round(info.factor / 10)}%` : '-'],
            ['Reviews', String(info.reps ?? 0)],
            ['Lapses', String(info.lapses ?? 0)],
            ['Flag', flagName],
            ['Note ID', String(info.note ?? '-')],
            ['Card ID', String(info.cardId ?? '-')],
            ['Modified', date(info.mod ? info.mod * 1000 : 0)],
        ];
    }

    globalThis.CardMenu = { ITEMS, FLAGS, CONFIRM, PROMPT, actionForKey, cardInfoRows };
})();
