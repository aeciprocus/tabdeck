// background/anki/card-actions.js — the "More" menu's card/note operations.
// One implementation, driven by both shells over MSG.CARD_ACTION (the shells
// only render; every collection mutation happens here). Action ids match
// shared/card-menu.js.
//
// Returns { ok, message, advance?, data? }:
//   advance:true  → the card on screen is gone/changed, so the router
//                   re-runs the mirror fetch to pull whatever Anki shows now.
import { invokeAnkiConnect, invokeAnkiConnectOk } from './invoke.js';

const MARKED_TAG = 'marked';

async function noteIdForCard(cardId) {
    const ids = await invokeAnkiConnect('cardsToNotes', { cards: [cardId] });
    return (ids && ids.length) ? ids[0] : null;
}

async function cardIdsForNote(noteId) {
    const cards = await invokeAnkiConnect('findCards', { query: `nid:${noteId}` });
    return Array.isArray(cards) ? cards : [];
}

export async function performCardAction(action, { cardId, noteId, value } = {}) {
    if (!cardId && !noteId) return { ok: false, message: 'No card on screen.' };

    switch (action) {
        case 'flag': {
            const n = Number(value) || 0;
            // 'flags' is not in setSpecificValueOfCard's protected key list, so
            // no warning_check is needed (verified against the add-on source).
            const r = await invokeAnkiConnect('setSpecificValueOfCard', {
                card: cardId, keys: ['flags'], newValues: [n],
            });
            const ok = Array.isArray(r) ? r[0] === true : r !== null;
            return {
                ok,
                message: ok ? (n ? 'Card flagged' : 'Flag cleared') : "Couldn't set the flag.",
            };
        }

        case 'suspendCard': {
            const r = await invokeAnkiConnect('suspend', { cards: [cardId] });
            if (r === null) return { ok: false, message: "Couldn't suspend the card." };
            return r === false
                ? { ok: true, message: 'Card was already suspended.' }
                : { ok: true, message: 'Card suspended', advance: true };
        }

        case 'suspendNote': {
            const nid = noteId || await noteIdForCard(cardId);
            if (!nid) return { ok: false, message: "Couldn't find the note." };
            const cards = await cardIdsForNote(nid);
            if (!cards.length) return { ok: false, message: "Couldn't find the note's cards." };
            const r = await invokeAnkiConnect('suspend', { cards });
            if (r === null) return { ok: false, message: "Couldn't suspend the note." };
            return { ok: true, message: `Note suspended (${cards.length} card${cards.length === 1 ? '' : 's'})`, advance: true };
        }

        case 'markNote': {
            const nid = noteId || await noteIdForCard(cardId);
            if (!nid) return { ok: false, message: "Couldn't find the note." };
            // Toggle, like Anki: read current tags, add or remove "marked".
            const infos = await invokeAnkiConnect('notesInfo', { notes: [nid] });
            const tags = infos?.[0]?.tags || [];
            const isMarked = tags.includes(MARKED_TAG);
            const ok = await invokeAnkiConnectOk(isMarked ? 'removeTags' : 'addTags', {
                notes: [nid], tags: MARKED_TAG,
            });
            return {
                ok,
                message: ok ? (isMarked ? 'Mark removed' : 'Note marked') : "Couldn't change the mark.",
                // Re-pull so the tag strip reflects the change. sameCard: the
                // card is NOT retired here, so the re-fetch must accept the
                // card that's already on screen instead of waiting it out.
                advance: ok,
                sameCard: true,
            };
        }

        case 'forgetCard': {
            const ok = await invokeAnkiConnectOk('forgetCards', { cards: [cardId] });
            return { ok, message: ok ? 'Card reset to new' : "Couldn't reset the card.", advance: ok };
        }

        case 'setDueDate': {
            const days = String(value ?? '').trim();
            if (!days) return { ok: false, message: 'No due date given.' };
            const ok = await invokeAnkiConnectOk('setDueDate', { cards: [cardId], days });
            return { ok, message: ok ? `Due date set to ${days}` : "Couldn't set the due date.", advance: ok };
        }

        case 'deleteNote': {
            const nid = noteId || await noteIdForCard(cardId);
            if (!nid) return { ok: false, message: "Couldn't find the note." };
            const ok = await invokeAnkiConnectOk('deleteNotes', { notes: [nid] });
            return { ok, message: ok ? 'Note deleted' : "Couldn't delete the note.", advance: ok };
        }

        case 'cardInfo': {
            const infos = await invokeAnkiConnect('cardsInfo', { cards: [cardId] });
            const info = infos?.[0];
            if (!info) return { ok: false, message: "Couldn't read this card's info." };
            return { ok: true, data: info };
        }

        default:
            return { ok: false, message: `Unknown action: ${action}` };
    }
}
