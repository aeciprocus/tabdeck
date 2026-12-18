// background/audio.js — offscreen-document audio playback.
import { MSG } from '../shared/messages.js';
import { getAudioDataUrl } from './anki/media.js';

export async function getOrCreateOffscreenDocument() {
  const existingContexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (existingContexts.length > 0) return;
  try {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['AUDIO_PLAYBACK'],
      justification: 'Anki Audio',
    });
  } catch (e) {
    // Two playback paths can reach here almost simultaneously (e.g. the
    // "session done" chime and a tapped audio button). The getContexts check
    // above isn't atomic, so the loser hits "Only a single offscreen document
    // may be created" — which is benign, the document exists either way.
    // Re-throw anything else.
    if (!/single offscreen document/i.test(String(e?.message || e))) throw e;
  }
}

// Resolve a list of filenames and hand them to the offscreen document as one
// playlist (it plays them back-to-back, replacing whatever was playing).
export async function playAudioFiles(filenames) {
    const srcs = [];
    for (const f of filenames || []) {
        if (!f) continue;
        const u = await getAudioDataUrl(f);
        if (u) srcs.push(u);
    }
    if (!srcs.length) return;
    await getOrCreateOffscreenDocument();
    chrome.runtime.sendMessage({ type: MSG.PLAY_AUDIO, srcs });
}

export async function stopOffscreenAudio() {
    // Don't create an offscreen doc just to tell it to be quiet.
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (contexts.length > 0) chrome.runtime.sendMessage({ type: MSG.STOP_AUDIO });
}

// Transport controls for the More menu (Anki keys 5 / 6 / 7). Like stop,
// these never create an offscreen document — with nothing playing there is
// nothing to pause or seek.
export async function controlOffscreenAudio(type, delta) {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (contexts.length === 0) return false;
    chrome.runtime.sendMessage({ type, ...(delta === undefined ? {} : { delta }) });
    return true;
}

// Session-complete chime. Bundled, license-free (see docs/ARCHITECTURE.md §8 —
// no remote assets).
export async function playChime() {
    // Settings → "Play a chime when a session completes" (default on).
    const { completionChime } = await chrome.storage.local.get('completionChime');
    if (completionChime === false) return;
    await getOrCreateOffscreenDocument();
    chrome.runtime.sendMessage({ type: MSG.PLAY_AUDIO, src: chrome.runtime.getURL('assets/chime.wav') });
}

// Autoplay dedupe: card re-renders (tab switches in "card follows you" mode,
// re-shows after edits) must not replay the audio. Keyed on cardId + side.
// In-memory is fine — a worker restart replaying once is harmless.
let lastAutoplayKey = null;

// A rated card that comes back (Again, or the last learning card) is a new
// showing and plays again, as it does in Anki.
export function resetAutoplayDedupe() { lastAutoplayKey = null; }

// Fired by the content script when a card side renders.
export async function autoplayCardAudio(cardId, side, filenames) {
    const key = `${cardId}:${side}`;
    if (key === lastAutoplayKey) return;
    const { autoPlayAudio } = await chrome.storage.local.get('autoPlayAudio');
    if (autoPlayAudio === false) return; // default ON, like Anki
    lastAutoplayKey = key;
    await playAudioFiles(filenames);
}
