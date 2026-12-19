import { ERRORS, codedError, describeError, errorCode, errorTitle, withCode } from './errors.js';

export { codedError, errorCode };

const STALE_MS = 40_000;
const RETRY_DELAYS_MS = [300, 600, 1200, 2400, 3000, 3000, 3000, 3000];

/**
 * Keeps a live view of show state via Server-Sent Events. EventSource
 * reconnects on its own; the watchdog covers the case where the socket goes
 * silent without closing (sleeping phones do this), and the polling fallback
 * covers browsers with EventSource disabled.
 *
 * `url` may be a function so the stream can carry who this device is;
 * call the returned handle's reconnect() when that changes. One-off events
 * from the server (buzz) arrive through onEvent(name, data).
 */
export function watchState({ onState, onStatus, onEvent = () => {}, url = () => '/api/stream' }) {
  let source = null;
  let lastMessage = 0;
  let lastRev = 0;
  let pollTimer = null;

  const apply = (snapshot) => {
    lastMessage = Date.now();
    // Presence changes re-send the same rev, so only reject strictly older frames.
    if (snapshot.rev < lastRev) return;
    lastRev = snapshot.rev;
    onState(snapshot);
  };

  const open = () => {
    if (source) source.close();
    source = new EventSource(typeof url === 'function' ? url() : url);
    source.addEventListener('state', (event) => {
      onStatus(true);
      try {
        apply(JSON.parse(event.data));
      } catch (error) {
        console.error('Bad state frame', error);
      }
    });
    source.addEventListener('buzz', (event) => {
      lastMessage = Date.now();
      try {
        onEvent('buzz', JSON.parse(event.data));
      } catch {
        onEvent('buzz', {});
      }
    });
    source.onopen = () => {
      lastMessage = Date.now();
      onStatus(true);
    };
    source.onerror = () => onStatus(false);
  };

  const poll = async () => {
    try {
      const res = await fetch('/api/state', { cache: 'no-store' });
      if (res.ok) {
        onStatus(true);
        apply(await res.json());
      } else {
        onStatus(false);
      }
    } catch {
      onStatus(false);
    }
  };

  if (typeof EventSource === 'undefined') {
    poll();
    pollTimer = setInterval(poll, 2000);
  } else {
    open();
    pollTimer = setInterval(() => {
      if (Date.now() - lastMessage > STALE_MS) {
        onStatus(false);
        open();
      }
    }, 5000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        poll();
        if (source?.readyState === EventSource.CLOSED) open();
      }
    });
  }

  return {
    reconnect() {
      if (source) open();
    },
    stop() {
      source?.close();
      clearInterval(pollTimer);
    },
  };
}

function newOpId() {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * POSTs JSON. A Wi-Fi blip must not lose a tap, so network failures and 5xx
 * responses are retried for ~15 s; every attempt carries the same opId and
 * the server applies it once, so a retry of something that actually landed
 * is harmless. onRetry fires when the first attempt did not get through.
 */
export async function post(url, body = {}, { onRetry = () => {} } = {}) {
  const payload = JSON.stringify({ opId: newOpId(), ...body });
  let lastError = null;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    if (attempt > 0) {
      onRetry(attempt);
      await wait(RETRY_DELAYS_MS[attempt - 1]);
    }
    let res;
    try {
      res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload });
    } catch {
      lastError = codedError('unreachable');
      continue;
    }
    const data = await res.json().catch(() => ({}));
    if (res.ok) return data;
    const error = responseError(res, data);
    if (res.status < 500) throw error;
    lastError = error;
  }
  throw lastError;
}

/** An Error for a failed response, carrying the server's slug and FMM- code. */
function responseError(res, data) {
  const slug = data.code && ERRORS[data.code] ? data.code : res.status >= 500 ? 'server_error' : 'unknown';
  return codedError(slug, data.error || ERRORS[slug].message, { status: res.status, errorCode: data.errorCode || errorCode(slug) });
}

/**
 * Keeps the screen on while the page is open (a locked phone can't show a
 * green confirmation or QR code). Uses the native Screen Wake Lock API on
 * secure pages (https:// or localhost), and falls back to a tiny silent
 * looping H.264 video (/media/keepalive.mp4) on plain http:// so phones and
 * tablets stay awake without certificate warnings.
 */
const KEEP_AWAKE_KEY = 'fixmymix.keepAwake';
const KEEP_AWAKE_VIDEO_SRC = '/media/keepalive.mp4';
const WAKE_LABELS = {
  off: 'Off',
  'active-native': 'On',
  'active-video': 'On',
  waiting: 'Tap once to keep on',
  blocked: 'Check Auto-Lock',
};

let wakeLock = null;
let wakeVideo = null;
let wakeInitialized = false;
let wakeWanted = false;
let wakeStatus = 'off';
let wakeAttempt = 0;
let gestureArmed = false;
const wakeListeners = new Set();

function ensureWakeStateLoaded() {
  if (wakeInitialized) return;
  wakeInitialized = true;
  wakeWanted = readKeepAwakePref();
  wakeStatus = wakeWanted
    ? (typeof navigator !== 'undefined' && 'wakeLock' in navigator ? 'active-native' : 'waiting')
    : 'off';
}

function setWakeStatus(next) {
  if (wakeStatus === next) return;
  wakeStatus = next;
  syncWakeUI();
  for (const fn of wakeListeners) fn(wakeStatus, wakeWanted);
}

function readKeepAwakePref() {
  try {
    const raw = localStorage.getItem(KEEP_AWAKE_KEY);
    if (raw === 'true' || raw === '1') return true;
    if (raw === 'false' || raw === '0') return false;
    // Carry over the existing /stage setting if someone already turned it off.
    const stageSettings = JSON.parse(localStorage.getItem('fixmymix.settings') ?? 'null');
    if (typeof stageSettings?.keepAwake === 'boolean') return stageSettings.keepAwake;
  } catch {
    // Private mode or blocked storage; default on.
  }
  return true;
}

export function getKeepAwakePref() {
  return readKeepAwakePref();
}

export function setKeepAwakePref(enabled) {
  try {
    localStorage.setItem(KEEP_AWAKE_KEY, enabled ? 'true' : 'false');
  } catch {
    // Private mode; fine.
  }
}

function ensureWakeVideo() {
  if (wakeVideo) return wakeVideo;
  const video = document.createElement('video');
  video.className = 'keepalive-video';
  video.src = KEEP_AWAKE_VIDEO_SRC;
  video.muted = true;
  video.defaultMuted = true;
  video.loop = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.setAttribute('muted', '');
  video.setAttribute('loop', '');
  video.setAttribute('playsinline', '');
  video.setAttribute('webkit-playsinline', '');
  video.setAttribute('aria-hidden', 'true');
  video.addEventListener('playing', () => {
    if (wakeWanted) {
      disarmWakeGesture();
      setWakeStatus('active-video');
    }
  });
  video.addEventListener('pause', () => {
    if (wakeWanted && !wakeLock && document.visibilityState === 'visible') {
      armWakeGesture();
      setWakeStatus('waiting');
    }
  });
  document.body.append(video);
  wakeVideo = video;
  return video;
}

function onWakeGesture(event) {
  if (!wakeWanted || wakeLock) return disarmWakeGesture();
  if (event.target?.closest?.('[data-awake-control]')) return;
  tryVideoFallback();
}

function armWakeGesture() {
  if (gestureArmed) return;
  gestureArmed = true;
  document.addEventListener('click', onWakeGesture, { capture: true, passive: true });
  document.addEventListener('touchend', onWakeGesture, { capture: true, passive: true });
  document.addEventListener('keydown', onWakeGesture, { capture: true, passive: true });
}

function disarmWakeGesture() {
  if (!gestureArmed) return;
  gestureArmed = false;
  document.removeEventListener('click', onWakeGesture, true);
  document.removeEventListener('touchend', onWakeGesture, true);
  document.removeEventListener('keydown', onWakeGesture, true);
}

function stopWakeVideo() {
  if (!wakeVideo) return;
  try {
    wakeVideo.pause();
  } catch {
    // Ignore pause failures.
  }
}

async function tryVideoFallback() {
  if (!wakeWanted || document.visibilityState !== 'visible') return;
  const attempt = ++wakeAttempt;
  const video = ensureWakeVideo();
  try {
    const playPromise = video.play();
    if (playPromise && typeof playPromise.then === 'function') await playPromise;
    if (attempt !== wakeAttempt || !wakeWanted) {
      stopWakeVideo();
      return;
    }
    disarmWakeGesture();
    setWakeStatus('active-video');
  } catch (error) {
    if (attempt !== wakeAttempt || !wakeWanted) return;
    if (error?.name === 'AbortError') return;
    if (error?.name === 'NotAllowedError') {
      armWakeGesture();
      setWakeStatus('waiting');
      return;
    }
    disarmWakeGesture();
    setWakeStatus('blocked');
  }
}

async function acquireWakeLock() {
  if (!wakeWanted || document.visibilityState !== 'visible') return;
  if ('wakeLock' in navigator) {
    if (wakeLock) {
      setWakeStatus('active-native');
      return;
    }
    try {
      const lock = await navigator.wakeLock.request('screen');
      if (!wakeWanted) {
        lock.release().catch(() => {});
        return;
      }
      wakeLock = lock;
      disarmWakeGesture();
      stopWakeVideo();
      setWakeStatus('active-native');
      lock.addEventListener('release', () => {
        if (wakeLock === lock) wakeLock = null;
      });
      return;
    } catch {
      wakeLock = null;
    }
  }
  await tryVideoFallback();
}

document.addEventListener('visibilitychange', () => {
  if (!wakeWanted) return;
  if (document.visibilityState === 'visible') {
    acquireWakeLock();
  } else {
    disarmWakeGesture();
    stopWakeVideo();
  }
});
/** A plain GET of a JSON endpoint, with the same error shape as post(). */
export async function get(url) {
  let res;
  try {
    res = await fetch(url, { headers: { Accept: 'application/json' } });
  } catch {
    throw codedError('unreachable');
  }
  const data = await res.json().catch(() => ({}));
  if (res.ok) return data;
  throw responseError(res, data);
}

export function keepScreenAwake(enabled) {
  wakeInitialized = true;
  wakeWanted = Boolean(enabled);
  wakeAttempt++;
  if (!wakeWanted) {
    disarmWakeGesture();
    stopWakeVideo();
    const lock = wakeLock;
    wakeLock = null;
    lock?.release().catch(() => {});
    setWakeStatus('off');
    return;
  }
  if (wakeStatus === 'off') {
    setWakeStatus(typeof navigator !== 'undefined' && 'wakeLock' in navigator ? 'active-native' : 'waiting');
  }
  acquireWakeLock();
}

export function syncWakeUI() {
  ensureWakeStateLoaded();
  const label = WAKE_LABELS[wakeStatus] ?? 'Off';
  for (const input of document.querySelectorAll('[data-awake-toggle]')) {
    input.checked = wakeWanted;
  }
  for (const badge of document.querySelectorAll('[data-awake-state]')) {
    badge.textContent = label;
    badge.dataset.state = wakeStatus;
  }
}

export function onKeepAwakeStatus(fn) {
  ensureWakeStateLoaded();
  wakeListeners.add(fn);
  fn(wakeStatus, wakeWanted);
  return () => wakeListeners.delete(fn);
}

let awakeUiBound = false;
export function initKeepAwake() {
  ensureWakeStateLoaded();
  if (!awakeUiBound) {
    awakeUiBound = true;
    document.addEventListener('change', (event) => {
      const input = event.target;
      if (!(input instanceof HTMLInputElement) || !input.matches('[data-awake-toggle]')) return;
      const enabled = input.checked;
      setKeepAwakePref(enabled);
      keepScreenAwake(enabled);
      syncWakeUI();
    });
  }
  keepScreenAwake(wakeWanted);
  syncWakeUI();
}

export const wakeLockSupported = () => typeof navigator !== 'undefined' && ('wakeLock' in navigator || typeof HTMLVideoElement !== 'undefined');

let toastTimer = null;
/** A passing note to the person: "Saved", "Sent". Errors go through showError(). */
export function toast(message, { ms = 2500 } = {}) {
  showToast(message, null, ms);
}

/**
 * Shows an error with its code: "Wrong passcode. (Error FMM-A02)". Takes an
 * Error from post()/get()/codedError(), or a slug from errors.js.
 */
export function showError(errorOrSlug, { ms = 6000 } = {}) {
  const error = typeof errorOrSlug === 'string' ? codedError(errorOrSlug) : errorOrSlug;
  showToast(describeError(error), codeOf(error), ms);
}

/** The FMM- code of any error value. */
function codeOf(error) {
  return error?.errorCode ?? errorCode(error?.code);
}

/** A "Help" link to this code on the app's own error list page. */
export function helpLink(code) {
  const a = document.createElement('a');
  a.href = `/errors#${code}`;
  a.target = '_blank';
  a.rel = 'noopener';
  a.className = 'error-help';
  a.textContent = 'Help';
  a.title = errorTitle(code);
  return a;
}

/**
 * Puts an error on screen in `node`: the message with its code, hover text
 * pointing to the error list page, and a Help link for touch screens (which
 * have no hover). Every error text in the pages goes through here or showError().
 */
export function renderError(node, errorOrSlug, message) {
  const error = typeof errorOrSlug === 'string' ? codedError(errorOrSlug, message) : errorOrSlug;
  const code = codeOf(error);
  node.replaceChildren(describeError(error), ' ', helpLink(code));
  node.title = errorTitle(code);
  node.dataset.errorCode = code;
  return node;
}

/** Clears what renderError() set, for an element that also shows normal text. */
export function clearError(node) {
  node.removeAttribute('title');
  delete node.dataset.errorCode;
}

/** The text of an error with its code, for places that cannot hold a link (logs, menus). */
export function errorText(errorOrSlug) {
  return describeError(typeof errorOrSlug === 'string' ? codedError(errorOrSlug) : errorOrSlug);
}

export { withCode };

function showToast(message, code, ms) {
  let el = document.querySelector('.toast');
  if (!el) {
    el = document.createElement('div');
    el.className = 'toast';
    el.setAttribute('role', 'status');
    document.body.appendChild(el);
  }
  el.textContent = message;
  if (code) {
    el.append(' ', helpLink(code));
    el.title = errorTitle(code);
  } else {
    el.removeAttribute('title');
  }
  el.classList.toggle('error', Boolean(code));
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

export function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (value !== null && value !== undefined) node.setAttribute(key, value);
  }
  for (const child of [].concat(children)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child);
  }
  return node;
}

export function ago(timestamp) {
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${seconds % 60}s`;
}

export function vibrate(pattern) {
  try {
    // Browsers ignore vibrate() before the first tap on the page (and Chrome
    // logs a warning each time), so don't bother until then.
    if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return;
    navigator.vibrate?.(pattern);
  } catch {
    // Not supported; the visual confirmation is what matters.
  }
}

// Anything that escapes the page's own error handling still reaches the
// person with a code, at most once every few seconds.
let lastPageError = 0;
function reportPageError(detail) {
  const now = Date.now();
  if (now - lastPageError < 5000) return;
  lastPageError = now;
  const text = String(detail?.message ?? detail ?? '').slice(0, 120);
  showError(codedError('page_error', `${ERRORS.page_error.message}${text ? ` ${text}` : ''}`));
}
if (typeof window !== 'undefined') {
  window.addEventListener('error', (event) => reportPageError(event.error ?? event.message));
  window.addEventListener('unhandledrejection', (event) => reportPageError(event.reason));
}
