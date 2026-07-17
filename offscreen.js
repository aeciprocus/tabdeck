// offscreen.js — plays Anki card audio for the extension.
// Supports a playlist: PLAY_AUDIO with `srcs` (array) or legacy `src` plays
// the files back-to-back, replacing whatever was playing. STOP_AUDIO silences
// everything (sent when a card is answered or a session ends).
let queue = [];
let current = null;

function stopPlayback() {
  if (current) {
    try {
      current.pause();
      current.src = '';
    } catch (_) {}
    current = null;
  }
  queue = [];
}

function playNext() {
  const src = queue.shift();
  if (!src) {
    current = null;
    return;
  }
  current = new Audio(src);
  current.addEventListener('ended', playNext);
  // A bad/undecodable file shouldn't stall the rest of the playlist.
  current.addEventListener('error', playNext);
  current.play()
    .then(() => console.log('🔊 OFFSCREEN: playing'))
    .catch(err => {
      console.error('❌ OFFSCREEN: Audio play failed:', err);
      playNext();
    });
}

chrome.runtime.onMessage.addListener((request) => {
  if (request.type === 'PLAY_AUDIO') {
    const srcs = Array.isArray(request.srcs)
      ? request.srcs
      : (request.src ? [request.src] : []);
    stopPlayback();
    queue = srcs.slice();
    playNext();
  } else if (request.type === 'STOP_AUDIO') {
    stopPlayback();
  }
});
