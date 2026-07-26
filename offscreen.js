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
  } else if (request.type === 'PAUSE_AUDIO') {
    // Toggle, like Anki's "Pause Audio" (key 5). No-op with nothing loaded.
    if (!current) return;
    try {
      if (current.paused) current.play().catch(() => {});
      else current.pause();
    } catch (_) {}
  } else if (request.type === 'SEEK_AUDIO') {
    // Anki's Audio −5s / +5s (keys 6 / 7).
    if (!current) return;
    try {
      const dur = Number.isFinite(current.duration) ? current.duration : Infinity;
      current.currentTime = Math.max(0, Math.min(dur, current.currentTime + (request.delta || 0)));
    } catch (_) {}
  }
});
