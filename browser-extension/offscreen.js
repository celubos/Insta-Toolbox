// Plays the Watch alert chime. A service worker cannot play audio, so the
// worker opens this hidden page only when the sound setting is on.
chrome.runtime.onMessage.addListener((message) => {
  if (message?.type !== 'offscreen:chime') return;
  const context = new AudioContext();
  const start = context.currentTime;
  for (const [index, frequency] of [880, 1318.5].entries()) {
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = 'sine';
    oscillator.frequency.value = frequency;
    gain.gain.setValueAtTime(0.0001, start + index * 0.14);
    gain.gain.exponentialRampToValueAtTime(0.18, start + index * 0.14 + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + index * 0.14 + 0.32);
    oscillator.connect(gain).connect(context.destination);
    oscillator.start(start + index * 0.14);
    oscillator.stop(start + index * 0.14 + 0.34);
  }
  setTimeout(() => context.close(), 800);
});
