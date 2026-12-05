const stage = document.querySelector('.computer-stage');
const frame = document.querySelector('iframe');
const status = document.querySelector('#status');
const hudStatus = document.querySelector('#hud-status');
const reconnect = document.querySelector('#reconnect');
const touch = document.querySelector('#touch');
const full = document.querySelector('#fullscreen');
const hud = document.querySelector('.computer-hud');
const hudToggle = document.querySelector('#hud-toggle');

let direct = true;

function setState(state, text) {
  stage.dataset.state = state;
  status.textContent = text;
  if (hudStatus) hudStatus.textContent = text;
  if (reconnect) reconnect.hidden = state !== 'disconnected';
  if (state !== 'ready' && hud) {
    hud.dataset.open = 'false';
    hudToggle?.setAttribute('aria-expanded', 'false');
  }
}

hudToggle?.addEventListener('click', () => {
  const open = hud.dataset.open !== 'true';
  hud.dataset.open = open ? 'true' : 'false';
  hudToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
});

reconnect?.addEventListener('click', () => {
  setState('connecting', 'Reconnecting…');
  frame.src = 'novnc/view.html?work=0';
});

touch?.addEventListener('click', () => {
  frame.contentWindow?.postMessage(
    { type: 'tesi-touch-mode', mode: direct ? 'trackpad' : 'direct', persist: true },
    location.origin,
  );
});

full?.addEventListener('click', async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch {
    if (hudStatus) hudStatus.textContent = 'Full screen unavailable';
  }
});

document.addEventListener('fullscreenchange', () => {
  if (full) full.textContent = document.fullscreenElement ? 'Exit full screen' : 'Full screen';
});

addEventListener('message', (event) => {
  if (event.origin !== location.origin || event.source !== frame.contentWindow) return;
  if (event.data?.type === 'tesi-touch-mode-changed') {
    direct = event.data.mode === 'direct';
    if (touch) touch.textContent = direct ? 'Direct touch' : 'Trackpad';
  }
  if (event.data?.type === 'tesi-display-connected') {
    setState('ready', 'Connected');
    fetch('ready', { method: 'POST' }).catch(() => {});
    try { frame.focus(); } catch {}
  }
  if (event.data?.type === 'tesi-display-disconnected') {
    setState('disconnected', 'Disconnected');
  }
  if (event.data?.type === 'tesi-user-input' && hud?.dataset.open === 'true') {
    hud.dataset.open = 'false';
    hudToggle?.setAttribute('aria-expanded', 'false');
  }
});
