// shared/messages.js — every runtime message type, in one place.
// The string values ARE the wire format: content.js / popup.js / offscreen.js
// still send and match these as literals until their own refactor phases, so
// changing a value here is a breaking protocol change, not a rename.

export const MSG = Object.freeze({
    // UI / content → background
    START_TIMER: 'START_TIMER',
    STOP_TIMER: 'STOP_TIMER',
    EMERGENCY_UNLOCK: 'EMERGENCY_UNLOCK',
    SCHEDULE_UPDATED: 'SCHEDULE_UPDATED',
    ANSWER_CARD: 'ANSWER_CARD',
    SHOW_CARD_NOW: 'SHOW_CARD_NOW',
    REQUEST_CARD_HERE: 'REQUEST_CARD_HERE',
    RETRY_CARD: 'RETRY_CARD',       // waiting overlay asks for another fetch
    PLAY_AUDIO_IN_BACKGROUND: 'PLAY_AUDIO_IN_BACKGROUND',
    PLAY_AUDIO_LIST: 'PLAY_AUDIO_LIST',
    AUTOPLAY_CARD_AUDIO: 'AUTOPLAY_CARD_AUDIO',
    STOP_AUDIO: 'STOP_AUDIO',
    UPDATE_NOTE_FIELDS: 'UPDATE_NOTE_FIELDS',
    CANCEL_AUTO_RESUME: 'CANCEL_AUTO_RESUME',
    UNDO_ANSWER: 'UNDO_ANSWER',
    REQUEST_LOCKDOWN_PAUSE: 'REQUEST_LOCKDOWN_PAUSE',
    RESET_SESSION_STATE: 'RESET_SESSION_STATE',
    // Liveness probe behind "Copy diagnostics" (shared/diagnostics.js). The
    // report is assembled in the popup from storage, so this is the one fact it
    // cannot learn on its own: did the worker's router answer?
    PING: 'PING',
    // The content script asks for KaTeX the first time a card on that page
    // contains math (it is no longer loaded into every page).
    LOAD_KATEX: 'LOAD_KATEX',
    // "More" menu (shared/card-menu.js → background/anki/card-actions.js).
    CARD_ACTION: 'CARD_ACTION',
    // Renderer v2: the overlay frame pulls card + session state itself, so
    // card data never transits a page-context script (see ARCHITECTURE §1).
    GET_CURRENT_CARD: 'GET_CURRENT_CARD',
    // Shell authentication: the content script registers a per-mount key,
    // the overlay frame proves it holds the same one.
    V2_REGISTER: 'V2_REGISTER',
    V2_HELLO: 'V2_HELLO',

    // background → content
    SHOW_CARD: 'SHOW_CARD',
    HIDE_CARD: 'HIDE_CARD',
    NO_CARDS_FOUND: 'NO_CARDS_FOUND',
    ANKI_WAITING: 'ANKI_WAITING',   // Focus stays locked while Anki is unreachable
    ENABLE_LOCKDOWN: 'ENABLE_LOCKDOWN',
    DISABLE_LOCKDOWN: 'DISABLE_LOCKDOWN',
    UPDATE_LOCKDOWN_PROGRESS: 'UPDATE_LOCKDOWN_PROGRESS',

    // background → offscreen
    PLAY_AUDIO: 'PLAY_AUDIO',
    PAUSE_AUDIO: 'PAUSE_AUDIO',
    SEEK_AUDIO: 'SEEK_AUDIO',
});
