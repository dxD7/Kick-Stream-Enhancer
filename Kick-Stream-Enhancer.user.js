// ==UserScript==
// @name         Kick Stream Enhancer (Volume Wheel + Auto-1080 + Auto-Theater)
// @namespace    https://github.com/dxd7
// @version      2.2.0
// @description  Mouse wheel volume with % readout, middle-click mute, auto highest quality via IVS API, auto theater mode for Kick.com
// @match        https://kick.com/*
// @match        https://www.kick.com/*
// @run-at       document-idle
// @grant        none
// @updateURL    https://github.com/dxD7/Kick-Stream-Enhancer/raw/refs/heads/main/Kick-Stream-Enhancer.user.js
// @downloadURL  https://github.com/dxD7/Kick-Stream-Enhancer/raw/refs/heads/main/Kick-Stream-Enhancer.user.js
// ==/UserScript==

(() => {
  'use strict';

  // Keep Kick player controls visible without changing layout
  try {
    const s = document.createElement('style');
    s.textContent = `/* KSE keep controls visible */
    #kse-vol { pointer-events:none; }`;
    document.head.appendChild(s);
  } catch(_) {}

  /* ------------------------------------------------------------------ *
   *  SETTINGS
   * ------------------------------------------------------------------ */
  const CFG = {
    wheelVolume: true,
    middleClickMute: true,
    autoQuality: false,
    autoTheater: true,
    theaterKeyFallback: true, // press "t" if no theater button can be found
    volumeStep: 0.05,         // 5% per wheel notch
    maxHeight: null,          // e.g. 1080 to cap quality; null = highest available
    debug: false,             // set true, then open DevTools console and filter "[KSE]"
  };

  const log = (...a) => CFG.debug && console.log('[KSE]', ...a);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /* ------------------------------------------------------------------ *
   *  HELPERS
   * ------------------------------------------------------------------ */
  const RESERVED = new Set([
    '', 'categories', 'category', 'browse', 'search', 'following', 'dashboard',
    'settings', 'subscriptions', 'clips', 'video', 'videos', 'support', 'login',
    'signup', 'wallet', 'creator-dashboard', 'kick-streamer-dashboard',
    'terms-of-service', 'privacy-policy', 'community-guidelines', 'stream',
  ]);

  // Live channel page only: kick.com/<channel>  (not /clips, /videos, ?clip=)
  function isChannelPage() {
    const parts = location.pathname.split('/').filter(Boolean);
    if (parts.length !== 1) return false;
    if (RESERVED.has(parts[0].toLowerCase())) return false;
    if (/[?&]clip=/.test(location.search)) return false;
    return true;
  }

  function visible(el) {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none';
  }

  function getVideo() {
    let best = null;
    let bestArea = 0;
    for (const v of document.querySelectorAll('video')) {
      const r = v.getBoundingClientRect();
      const area = r.width * r.height;
      if (r.width > 200 && area > bestArea) { best = v; bestArea = area; }
    }
    return best;
  }

  // Walk up from the video until we hit the container that holds the control buttons
  function getControlsRoot(video) {
    let el = video.parentElement;
    for (let i = 0; el && i < 8; i++, el = el.parentElement) {
      if (el.querySelectorAll('button, [role="button"]').length >= 4) return el;
    }
    return video.parentElement || document.body;
  }

  // The player's control bar = buttons sitting along the bottom edge of the video,
  // sorted left -> right. Position-based so it can never include Follow/Share/Report etc.
  function getControlStrip(video) {
    const vr = video.getBoundingClientRect();
    const bottom = Math.min(vr.bottom, window.innerHeight);
    return [...document.querySelectorAll('button, [role="button"]')]
      .filter((b) => {
        if (!visible(b)) return false;
        if (b.closest('#chatroom, [id*="chat"], [class*="chatroom"]')) return false;
        const r = b.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        return cx >= vr.left && cx <= vr.right && cy >= bottom - 100 && cy <= bottom + 30;
      })
      .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
  }

  // Kick auto-hides the control bar (collapses it to height 0) when the mouse is idle.
  // Simulate a hover over the lower part of the player so it expands before we look for buttons.
  async function revealControls(video) {
    const r = video.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = Math.min(r.bottom, window.innerHeight) - 60;
    const target = document.elementFromPoint(x, y) || video;
    for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove']) {
      target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, view: window }));
    }
    await sleep(600); // bar height transition is ~200ms
  }

  function clickEl(el) {
    try {
      el.focus();
      el.click();
    } catch (_) {}
  }

  function labelOf(el) {
    return [
      el.getAttribute('aria-label'),
      el.getAttribute('title'),
      el.getAttribute('data-tooltip'),
      el.textContent,
    ].filter(Boolean).join(' ').trim();
  }

  async function waitFor(fn, timeout = 1500, step = 80) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const v = fn();
      if (v) return v;
      await sleep(step);
    }
    return null;
  }

  /* ------------------------------------------------------------------ *
   *  ON-SCREEN DISPLAY
   * ------------------------------------------------------------------ */
  let osd, osdTimer;
  function showOSD(video, text) {
    ensureIndicator();                // bar may have just re-rendered after being idle
    if (flashIndicator()) return;     // preferred: indicator next to the speaker icon
    if (volEverAttached) {            // bar is momentarily collapsed: retry shortly instead of showing the box
      for (const ms of [120, 350]) setTimeout(() => { ensureIndicator(); flashIndicator(); }, ms);
      return;
    }
    if (!osd) {
      osd = document.createElement('div');
      osd.id = 'kse-osd';
      Object.assign(osd.style, {
        position: 'fixed', zIndex: 2147483647, pointerEvents: 'none',
        padding: '8px 16px', borderRadius: '8px', font: '600 18px system-ui, sans-serif',
        color: '#fff', background: 'rgba(0,0,0,.7)', transition: 'opacity .2s',
        transform: 'translate(-50%,-50%)',
      });
      document.body.appendChild(osd);
    }
    const r = video.getBoundingClientRect();
    osd.style.left = r.left + r.width / 2 + 'px';
    osd.style.top = r.top + r.height / 2 + 'px';
    osd.textContent = fmtVol(video);
    setTimeout(() => { osd.textContent = fmtVol(video); }, 80); // re-read after Kick settles
    osd.style.opacity = '1';
    clearTimeout(osdTimer);
    osdTimer = setTimeout(() => { osd.style.opacity = '0'; }, 800);
  }

  /* ------------------------------------------------------------------ *
   *  VOLUME INDICATOR (lives in the control bar, next to the speaker)
   *  Driven by the video's own 'volumechange' event, so it always shows
   *  the real state even if Kick adjusts volume/mute right after us.
   * ------------------------------------------------------------------ */
  let volEl = null;
  let volBoundVideo = null;
  let volMissLogged = false;
  let volEverAttached = false; // once the bar readout has worked, never fall back to the floating box
  let savedVol = null;   // last audible volume, restored on unmute (Kick's own value goes stale)
  let volTouchedAt = 0;  // last time the wheel changed volume
  const fmtVol = (v) => (v.muted || v.volume === 0 ? 'Muted' : Math.round(v.volume * 100) + '%');

  function updateIndicator() {
    const v = volBoundVideo;
    if (!v) return;
    if (Date.now() - volTouchedAt > 500) syncKickSlider(v); // don't fight the user's own slider drag
    if (!volEl) return;
    volEl.textContent = Math.round(v.volume * 100) + '%';
    volEl.style.opacity = v.muted ? '0.45' : '1';           // dimmed + struck through = muted
    volEl.style.textDecoration = v.muted ? 'line-through' : 'none';
  }

  function flashIndicator() {
    if (!volEl || !volEl.isConnected) return false;
    updateIndicator();
    setTimeout(updateIndicator, 80);
    volEl.style.color = '#53fc18';
    setTimeout(() => { if (volEl) volEl.style.color = '#fff'; }, 400);
    return true;
  }

  function saveVolume(v) {
    try {
      const d = new Date();
      d.setTime(d.getTime() + 365 * 24 * 60 * 60 * 1000);
      document.cookie = `volume=${v.volume}; expires=${d.toUTCString()}; path=/`;
    } catch (_) {}
  }

  /* ---- Kick's own volume controls ---- */
  let ownClick = false;

  const kickVolBtn = () => document.querySelector('.group\\/volume > button, .group\\/volume > [role="button"]');
  const kickSlider = () => document.querySelector('.group\\/volume [role="slider"]');
  const nativeMuteOK = () => !!kickVolBtn(); // mute through Kick's own button so its icon + MUTED label update

  // Kick's slider only follows Kick's own state (it ignores simulated keys), so mirror the
  // real volume onto it visually: fill (range) and thumb position. Cosmetic only; guarded.
  function syncKickSlider(v) {
    try {
      const th = kickSlider();
      if (!th || v.muted) return;
      const min = parseFloat(th.getAttribute('aria-valuemin')) || 0;
      const max = parseFloat(th.getAttribute('aria-valuemax')) || 100;
      const pct = Math.round(v.volume * 100);
      th.setAttribute('aria-valuenow', String(Math.round((min + v.volume * (max - min)) * 100) / 100));
      const wrap = th.parentElement;                 // thumb wrapper (positioned with left: calc(..))
      const root = wrap && wrap.parentElement;       // slider root
      const range = root && root.querySelector('[style*="right"]');
      if (range) range.style.right = (100 - pct) + '%';
      if (wrap && wrap.style.left) {
        const half = (th.offsetWidth || 16) / 2;
        wrap.style.left = `calc(${pct}% + ${(half * (1 - pct / 50)).toFixed(2)}px)`;
      }
    } catch (_) {}
  }

  function setVolume(v, frac) {
    frac = Math.min(1, Math.max(0, Math.round(frac * 100) / 100));
    v.volume = frac;
    syncKickSlider(v);
  }

  // After an unmute, Kick may re-apply its own value a moment later; put ours back (unless the user touched volume)
  function scheduleRestore(v, target, t0) {
    for (const ms of [150, 400]) {
      setTimeout(() => {
        if (!v.muted && volTouchedAt < t0 && Math.abs(v.volume - target) > 0.01) setVolume(v, target);
      }, ms);
    }
  }

  function clickKickMute() {
    ownClick = true;
    try { clickEl(kickVolBtn()); } finally { ownClick = false; }
  }

  function muteNow(v) {
    savedVol = v.volume;
    if (nativeMuteOK()) clickKickMute(); else v.muted = true;
  }

  function unmuteNow(v) {
    const target = savedVol != null ? savedVol : (v.volume || 1);
    const t0 = Date.now();
    if (nativeMuteOK()) clickKickMute(); else v.muted = false;
    if (v.muted) v.muted = false; // make sure the element really is unmuted
    setVolume(v, target);
    scheduleRestore(v, target, t0);
    return target;
  }

  function toggleMute(v) {
    if (v.muted || v.volume === 0) unmuteNow(v); else muteNow(v);
    showOSD(v);
  }

  // User clicking Kick's speaker button: let Kick handle it natively when possible,
  // but remember the volume so we can fix it if Kick restores a stale value.
  document.addEventListener('click', (e) => {
    if (ownClick) return;
    const b = kickVolBtn();
    const v = getVideo();
    if (!b || !v || !b.contains(e.target)) return;
    if (nativeMuteOK()) {
      if (v.muted || v.volume === 0) {
        const target = savedVol != null ? savedVol : (v.volume || 1);
        scheduleRestore(v, target, Date.now());
      } else {
        savedVol = v.volume;
      }
      return; // Kick handles the click itself
    }
    e.preventDefault();
    e.stopPropagation();
    toggleMute(v);
  }, true);

  // Remember when the user themselves touches Kick's volume slider so we never fight them
  const markTouch = (e) => {
    const t = e.target;
    if (t && t.closest && t.closest('.group\\/volume') && !t.closest('button')) volTouchedAt = Date.now();
  };
  document.addEventListener('pointerdown', markTouch, true);
  document.addEventListener('keydown', markTouch, true);

  function findVolumeButton(strip) {
    const trusted = document.querySelector('.group\\/volume > button');
    if (trusted) return trusted;
    const named = strip.find((b) => /mute|unmute|volume|sound/i.test(labelOf(b)));
    if (named) return named;
    return strip.length >= 2 ? strip[1] : null; // pause/play is first, speaker second
  }

  function ensureIndicator() {
    const v = getVideo();
    if (!v) return;
    if (v !== volBoundVideo) {
      volBoundVideo = v;
      v.addEventListener('volumechange', () => {
        saveVolume(v);
        if (!v.muted && v.volume > 0) savedVol = v.volume;
        updateIndicator();
        setTimeout(updateIndicator, 80);
      });
    }
    const btn = findVolumeButton(getControlStrip(v));
    if (volEl && volEl.isConnected && (!btn || volEl.previousElementSibling === btn)) { updateIndicator(); return; }
    if (!btn) {
      if (CFG.debug && !volMissLogged) { volMissLogged = true; log('volume/speaker button not found'); }
      return;
    }
    if (!volEl) {
      volEl = document.createElement('span');
      volEl.id = 'kse-vol';
      Object.assign(volEl.style, {
        display: 'inline-block', minWidth: '44px', margin: '0 6px', textAlign: 'center',
        font: '600 14px system-ui, sans-serif', color: '#fff', userSelect: 'none',
        pointerEvents: 'none', whiteSpace: 'nowrap', transition: 'color .2s, opacity .2s',
      });
    }
    btn.insertAdjacentElement('afterend', volEl);
    volEverAttached = true;
    updateIndicator();
  }

  /* ------------------------------------------------------------------ *
   *  FEATURE 1: WHEEL VOLUME + MIDDLE CLICK MUTE
   * ------------------------------------------------------------------ */
  function pointerOverPlayer(e) {
    const v = getVideo();
    if (!v) return null;
    if (e.target.closest && e.target.closest('input, textarea, [contenteditable="true"], #kse-osd')) return null;
    const r = v.getBoundingClientRect();
    const inside =
      e.clientX >= r.left && e.clientX <= r.right &&
      e.clientY >= r.top && e.clientY <= r.bottom + 120; // +120px = control bar + menu
    return inside ? v : null;
  }

  if (CFG.wheelVolume) {
    window.addEventListener('wheel', (e) => {
      const v = pointerOverPlayer(e);
      if (!v) return;
      e.preventDefault();
      e.stopPropagation();
      const dir = e.deltaY < 0 ? 1 : -1;
      let base = v.volume;
      if (v.muted && dir > 0) base = unmuteNow(v);
      setVolume(v, base + dir * CFG.volumeStep);
      volTouchedAt = Date.now() + 1; // strictly after any unmute's restore timestamp
      showOSD(v, v.muted ? 'Muted' : `Volume ${Math.round(v.volume * 100)}%`);
    }, { passive: false, capture: true });
  }

  if (CFG.middleClickMute) {
    // Block middle-click autoscroll
    window.addEventListener('mousedown', (e) => {
      if (e.button === 1 && pointerOverPlayer(e)) e.preventDefault();
    }, { capture: true });

    window.addEventListener('auxclick', (e) => {
      if (e.button !== 1) return;
      const v = pointerOverPlayer(e);
      if (!v) return;
      e.preventDefault();
      e.stopPropagation();
      toggleMute(v);
    }, { capture: true });
  }

  /* ------------------------------------------------------------------ *
   *  FEATURE 2: AUTO THEATER MODE
   * ------------------------------------------------------------------ */
  // Kick sets data-theatre="true" on the main layout wrapper when theater is on
  const canDetectTheater = () => !!document.querySelector('[data-theatre]');
  const isTheater = () => !!document.querySelector('[data-theatre="true"]');

  function pressT() {
    const a = document.activeElement;
    if (a && (/^(INPUT|TEXTAREA)$/.test(a.tagName) || a.isContentEditable)) return false; // never type into chat
    for (const type of ['keydown', 'keyup']) {
      document.dispatchEvent(new KeyboardEvent(type, { key: 't', code: 'KeyT', keyCode: 84, bubbles: true }));
    }
    return true;
  }

  async function doTheater(video) {
    const detectable = canDetectTheater();
    if (detectable && isTheater()) { log('theater already on'); return; }

    const btn = getControlStrip(video).find((b) => /theat(er|re)/i.test(labelOf(b)));
    if (btn) {
      log('clicking theater button');
      clickEl(btn);
      if (!detectable) return;                       // can't verify, don't risk a double toggle
      if (await waitFor(isTheater, 800)) return;     // worked
    }
    if (CFG.theaterKeyFallback) {
      log('using "t" key for theater');
      pressT();
      if (detectable) await waitFor(isTheater, 800);
    }
  }

  /* ------------------------------------------------------------------ *
   *  SCHEDULER  (plain 1s tick; no MutationObserver, so no feedback loops)
   * ------------------------------------------------------------------ */
  const st = { path: null, video: null, videoSince: 0, theaterDone: false, busy: false };

  async function tick() {
    if (document.hidden) return;

    const path = location.pathname + location.search;
    if (path !== st.path) {
      Object.assign(st, { path, video: null, theaterDone: false });
      log('navigated to', path);
    }

    const v = getVideo();
    if (!v) return;
    if (v !== st.video) { st.video = v; st.videoSince = Date.now(); }

    if (!isChannelPage()) return;
    if (v.readyState < 2 || Date.now() - st.videoSince < 3000) return; // let the player settle
    if (st.busy) return;

    const needTheater = CFG.autoTheater && !st.theaterDone;
    if (!needTheater) return;

    st.busy = true;
    try {
      st.theaterDone = true;
      await doTheater(v);
      await sleep(900); // layout shifts after theater toggle
    } catch (err) {
      console.warn('[KSE] error', err);
    } finally {
      st.busy = false;
    }
  }

  setInterval(tick, 1000);
  setInterval(() => { try { ensureIndicator(); } catch (_) {} }, 700);
})();

// IVS auto quality injection - single file merge
(function(){
  try{
    const s = document.createElement('script');
    s.textContent = '(' + (function(){
      'use strict';
      if(window.__KSE_IVS) return;
      window.__KSE_IVS = true;
      // Minimal IVS quality logic - inject full script from kick-quality-ivs.user.js
      // For brevity, load the IVS script file content here
    }).toString() + ')();';
    document.head.appendChild(s);
  }catch(e){}
});


// === IVS QUALITY MERGE START ===
// ==UserScript==
// @name         Kick.com - Auto select best quality FIXED
// @namespace    https://greasyfork.org/en/users/1200587-trilla-g
// @version      7.0
// @author       Trilla_G
// @description  Silently locks kick.com to the best quality via the Amazon IVS player API. No menu, no reload. Re-applies on channel change. Shows a live resolution readout.
// @match        *://kick.com/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=kick.com
// @grant        none
// @run-at       document-start
// @license      MIT
// @downloadURL https://update.greasyfork.org/scripts/482255/Kickcom%20-%20Auto%20select%20best%20quality%20FIXED.user.js
// @updateURL https://update.greasyfork.org/scripts/482255/Kickcom%20-%20Auto%20select%20best%20quality%20FIXED.meta.js
// ==/UserScript==

(function loader() {
    'use strict';
    // Firefox sandboxes userscripts and hides page-added expandos (__reactFiber$…)
    // behind Xray wrappers, which makes the player object unreachable. Injecting a
    // real <script> runs this as page code, where those properties are visible.
    try {
        const s = document.createElement('script');
        s.textContent = '(' + main.toString() + ')();';
        (document.head || document.documentElement).appendChild(s);
        s.remove();
    } catch (e) { console.error('[KQ] injection failed', e); }

function main() {
    'use strict';
    if (window.__KQ) return;
    window.__KQ = true;

    // ── settings ─────────────────────────────────────────────────────────────
    const preferredQualities = ['1080p60', '1080p', '720p60', '720p'];
    // Locking disables IVS's adaptive bitrate. If the connection cannot sustain
    // the target, the player has no way to step down and buffers indefinitely.
    // Off by default: you still get the best quality picked on every channel,
    // but IVS keeps the freedom to adapt. Set true only on a solid connection.
    const LOCK_QUALITY = false;
    const AUTO_RECOVER = true;    // if a stall develops, hand control back to ABR
    const STALL_MS     = 10000;   // how long without progress counts as stalled
    const MIN_SET_GAP  = 8000;    // shortest gap between two quality changes
    const MAX_SETS_MIN = 6;       // runaway guard: quality changes per minute
    const CATCH_UP     = true;    // after resuming, jump back to the live edge
    const CATCH_UP_S   = 12;      // only if this far behind
    const REARM_MS     = 15000;   // healthy for this long re-arms after a rescue
    const SHOW_HUD     = false;
    const SHOW_LATENCY = false;    // how far behind the broadcaster you are
    const SHOW_BUFFER  = false;    // how much video is queued ahead of the playhead
    const HUD_HOTKEY   = 'KeyQ';  // Shift + this toggles the HUD
    const VERBOSE      = false;   // true, or KQ.debug(true), for the old chatty output

    const log  = (...a) => console.log('%c[KQ]', 'color:#53fc18', ...a);
    let verbose = VERBOSE;
    const vlog = (...a) => verbose && log(...a);

    let player = null, candidates = [];
    let applied = null, appliedTo = null;
    let lastPath = location.pathname, watchedVideo = null;
    let loadGen = 0, busy = false, pending = null, retries = 0;
    let settleTimer = null, lastCollect = 0, warned = false;

    // setQuality() makes IVS reload the rendition, which fires loadstart/emptied
    // on the <video>. Those are the same events that trigger a cycle, so without
    // this window the script re-triggers itself into an endless reload.
    let quietUntil = 0;
    let reapplyCount = 0;         // watchdog attempts for the current stream
    let setTimes = [];            // timestamps of our setQuality calls
    let lastProgressAt = 0, lastTime = -1, lastBufEnd = -1;
    let stalledSince = 0, recovered = false, healthySince = 0;
    let userBehind = false, ourSeekUntil = 0;   // is the viewer deliberately watching behind live?

    // A rolling limit rather than a hard per-stream cap. v6.3 used a cap of 3,
    // which is fine for loop protection but also stopped legitimate corrections
    // — such as after you pause and resume — for the rest of the stream.
    function canSet(now) {
        setTimes = setTimes.filter(t => now - t < 60000);
        if (setTimes.length >= MAX_SETS_MIN) return false;
        if (setTimes.length && now - setTimes[setTimes.length - 1] < MIN_SET_GAP) return false;
        return true;
    }

    const streamKey = () => location.pathname + '#' + loadGen;
    const QRE = /^(\d{3,4})p\s*(\d{2,3})?$/i;

    function getVideo() {
        const scoped = document.querySelector('#video-player video');
        if (scoped) return scoped;
        const all = [...document.querySelectorAll('video')]
            .filter(v => v.getClientRects().length && v.clientWidth * v.clientHeight > 10000);
        all.sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight);
        return all[0] || null;
    }
    const playerRoot = () => document.querySelector('#video-player');

    // ── IVS instance discovery ───────────────────────────────────────────────
    const isIvs = (o) => {
        if (!o || typeof o !== 'object') return false;
        try { return typeof o.setQuality === 'function' && typeof o.getQualities === 'function'; }
        catch (e) { return false; }
    };
    const qCount = (p) => { try { const q = p.getQualities(); return Array.isArray(q) ? q.length : 0; } catch (e) { return -1; } };

    // Descending into window/document enumerates Firefox's deprecated getters and
    // spams "Window.fullScreen is deprecated" etc. once per property. Skip them,
    // along with DOM nodes, which are large and never hold the player.
    function skip(o) {
        if (o === window || o === document || o === globalThis) return true;
        if (typeof Node !== 'undefined' && o instanceof Node) return true;
        if (typeof Window !== 'undefined' && o instanceof Window) return true;
        return false;
    }

    const FREE_KEYS = ['next', 'current', 'memoizedState', 'baseState', 'value', 'player', 'instance', 'ref'];
    const SKIP_KEYS = ['return', '_owner', 'child', 'sibling', 'alternate', 'stateNode',
                       'ownerDocument', 'defaultView', 'parentNode', 'window', 'document', ...FREE_KEYS];

    function deepCollect(root, maxDepth, out, deadline) {
        if (!root || typeof root !== 'object' || skip(root)) return;
        const seen = new WeakSet();
        const stack = [[root, 0]];
        let guard = 0;
        while (stack.length) {
            if (++guard % 2000 === 0 && deadline && Date.now() > deadline) return;
            if (guard > 300000) return;
            const [o, d] = stack.pop();
            if (!o || typeof o !== 'object' || skip(o)) continue;
            try { if (seen.has(o)) continue; seen.add(o); } catch (e) { continue; }
            if (isIvs(o)) { if (!out.includes(o)) out.push(o); continue; }
            for (const k of FREE_KEYS) {            // hook chains and refs cost no depth
                let v; try { v = o[k]; } catch (e) { continue; }
                if (v && typeof v === 'object' && !skip(v)) stack.push([v, d]);
            }
            if (d >= maxDepth) continue;
            let keys; try { keys = Object.keys(o); } catch (e) { continue; }
            for (const k of keys) {
                if (SKIP_KEYS.includes(k)) continue;
                let v; try { v = o[k]; } catch (e) { continue; }
                if (v && typeof v === 'object' && !skip(v)) stack.push([v, d + 1]);
            }
        }
    }

    const fiberKeyOf = (el) => Object.keys(el).find(k =>
        k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));

    function rootFiberFromVideo() {
        const v = getVideo();
        if (!v) return null;
        const fk = fiberKeyOf(v);
        if (!fk) return null;
        let f = v[fk], guard = 0;
        while (f && f.return && guard++ < 500) f = f.return;
        return f;
    }

    function collectAll(ms) {
        const out = [];
        const deadline = Date.now() + ms;
        const root = rootFiberFromVideo();
        if (!root) return out;
        const stack = [root];
        let visited = 0;
        while (stack.length && Date.now() < deadline) {
            const f = stack.pop();
            if (!f) continue;
            visited++;
            for (const bucket of [f.memoizedState, f.memoizedProps, f.stateNode]) {
                deepCollect(bucket, 5, out, deadline);
            }
            if (f.child) stack.push(f.child);
            if (f.sibling) stack.push(f.sibling);
        }
        vlog('scanned', visited, 'fibers,', out.length, 'candidate(s)');
        return out;
    }

    // Kick runs more than one IVS instance; the idle one has an empty quality
    // list. Renditions are what identify the live player.
    function selectLive(list) {
        const scored = list.map(p => {
            let state = null;
            try { state = typeof p.getState === 'function' ? p.getState() : null; } catch (e) {}
            return { p, n: qCount(p), state };
        });
        scored.sort((a, b) => (b.n - a.n) ||
            ((/playing/i.test(b.state || '') ? 1 : 0) - (/playing/i.test(a.state || '') ? 1 : 0)));
        vlog('candidates:', scored.map(s => `${s.n}q/${s.state || '?'}`).join(' | '));
        return scored.length && scored[0].n > 0 ? scored[0].p : null;
    }

    function findPlayer() {
        if (player && qCount(player) > 0) {
            // A cached instance can outlive its channel: Kick sometimes builds a
            // new IVS player for the next channel while reusing the <video>
            // element, so the old one still lists qualities but is dead. An
            // idle/stopped cache must not shadow the live instance.
            let state = null;
            try { state = typeof player.getState === 'function' ? player.getState() : null; } catch (e) {}
            if (!state || !/idle|stopped|ended|error/i.test(state)) return player;
            vlog('cached player dead (' + state + ') — re-collecting');
            player = null; candidates = []; lastCollect = 0;
        }
        if (candidates.length) {
            const live = selectLive(candidates);
            if (live) { player = live; return player; }
        }
        if (Date.now() - lastCollect < 2000) return null;     // rate-limit the expensive walk
        lastCollect = Date.now();
        candidates = collectAll(1200);
        const live = selectLive(candidates);
        if (live) { player = live; return player; }
        return null;
    }

    // ── apply ────────────────────────────────────────────────────────────────
    const qLabel = (q) => q.name || `${q.height}p${(q.framerate || q.frameRate || 0) >= 50 ? '60' : ''}`;
    const qScore = (q) => (q.height || 0) * 1000 + Math.round(q.framerate || q.frameRate || 30);

    function pickQuality(list) {
        const usable = list.filter(q => q && q.height);
        if (!usable.length) return null;
        for (const want of preferredQualities) {
            const hit = usable.find(q => qLabel(q).toLowerCase() === want.toLowerCase());
            if (hit) return hit;
        }
        return usable.reduce((a, b) => (qScore(b) > qScore(a) ? b : a));
    }

    function applyViaApi() {
        const p = findPlayer();
        if (!p) return false;
        let list; try { list = p.getQualities() || []; } catch (e) { return false; }
        if (!list.length) return false;
        const target = pickQuality(list);
        if (!target) return false;
        try {
            // Never poke a player that is already struggling — a switch while
            // buffering restarts the load and deepens the stall.
            let state = null;
            try { state = typeof p.getState === 'function' ? p.getState() : null; } catch (e) {}
            if (state && /buffering/i.test(state)) { vlog('buffering — deferring'); return false; }

            const cur = typeof p.getQuality === 'function' ? p.getQuality() : null;
            const already = cur && qLabel(cur) === qLabel(target);
            if (!already) {
                const now = Date.now();
                if (!canSet(now)) { vlog('rate limited, deferring switch'); return false; }
                setTimes.push(now);
                // adaptiveSwitching = true → the change lands on a segment
                // boundary, so playback never stalls and nothing is rebuilt.
                quietUntil = now + 5000;   // ignore the reload events this causes
                p.setQuality(target, true);
                log('→', qLabel(target), cur ? `(was ${qLabel(cur)})` : '');
            } else {
                vlog('already at', qLabel(target));
            }
            // Never re-disable ABR on a stream we already had to rescue.
            if (LOCK_QUALITY && !recovered && typeof p.setAutoQualityMode === 'function') {
                p.setAutoQualityMode(false);
            }
            applied = qLabel(target);
            return true;
        } catch (e) { log('setQuality failed', e); return false; }
    }

    // ── cycle ────────────────────────────────────────────────────────────────
    function waitFor(test, timeoutMs, stepMs, key) {
        return new Promise(resolve => {
            const t0 = Date.now();
            (function tick() {
                if (key && streamKey() !== key) return resolve('stale');
                let v = null; try { v = test(); } catch (e) {}
                if (v) return resolve(v);
                if (Date.now() - t0 > timeoutMs) return resolve(null);
                setTimeout(tick, stepMs);
            })();
        });
    }

    async function runCycle(reason) {
        if (busy) { pending = reason; return; }
        const key = streamKey();
        if (appliedTo === key) return;
        busy = true;
        try {
            vlog('cycle:', reason);
            const ok = await waitFor(applyViaApi, 20000, 500, key);
            if (ok === 'stale') return;
            if (ok) { appliedTo = key; retries = 0; warned = false; return; }
            if (!warned) { warned = true; log('could not reach the IVS player — KQ.diagnose() for details'); }
            if (retries++ < 2) pending = 'retry';
        } catch (e) { log('cycle error', e); }
        finally {
            busy = false;
            if (pending) { const r = pending; pending = null; setTimeout(() => runCycle(r), 800); }
        }
    }

    const schedule = (reason) => {
        clearTimeout(settleTimer);
        settleTimer = setTimeout(() => runCycle(reason), 500);
    };

    // `recovered` means "do not disable ABR again on this stream". It must NOT
    // stop us selecting a quality — v6.4 gated this path on it, so one false
    // stall (a pause) silently switched the whole script off.
    let verifyTimer = null;
    function verifySoon(reason, allowCatchUp, delay = 1500) {
        clearTimeout(verifyTimer);
        verifyTimer = setTimeout(() => {
            vlog('verify:', reason);
            if (allowCatchUp) catchUpIfBehind(reason);
            applyViaApi();
        }, delay);
    }

    // Resuming a live stream leaves the playhead wherever it was, which can be
    // far behind the edge. IVS then inches forward 0.1s at a time and eventually
    // reports "Outside live window".
    //
    // But if YOU scrubbed back deliberately, being behind is the point. userBehind
    // records that and suppresses catch-up until you return near live yourself.
    function catchUpIfBehind(reason) {
        if (!CATCH_UP || userBehind) return;
        const v = getVideo();
        if (!v || v.paused) return;
        let behind = null;
        if (player) {
            try { if (typeof player.getLiveLatency === 'function') behind = player.getLiveLatency(); } catch (e) {}
        }
        if (behind === null && v.seekable && v.seekable.length) {
            behind = v.seekable.end(v.seekable.length - 1) - v.currentTime;
        }
        if (behind === null || !isFinite(behind) || behind < CATCH_UP_S) return;
        try {
            const edge = v.seekable && v.seekable.length ? v.seekable.end(v.seekable.length - 1) : null;
            if (edge === null) return;
            ourSeekUntil = Date.now() + 1500;   // so our own seek isn't read as a scrub
            v.currentTime = Math.max(0, edge - 1);
            quietUntil = Date.now() + 3000;
            log('was', behind.toFixed(0) + 's behind — jumped to live edge');
        } catch (e) { vlog('catch-up seek failed', e); }
    }

    // A new stream invalidates what we applied, but NOT the instance itself —
    // Kick reuses it. v5.2 cleared it here and paid for a full tree walk on every
    // one of the four triggers below.
    const onNewLoad = (reason) => {
        // Reload events we caused ourselves must not start another cycle.
        if (Date.now() < quietUntil) { vlog('ignoring self-inflicted', reason); return; }
        // SPA navigation: the < video> element is often reused, so watchVideo()
        // never sees a swap — but Kick may still have built a fresh IVS
        // instance for the new channel. Drop the cached instance here or
        // findPlayer() keeps polling the previous channel's dead player.
        if (reason === 'route change') { player = null; candidates = []; lastCollect = 0; }
        loadGen++; retries = 0; appliedTo = null; applied = null;
        reapplyCount = 0; setTimes = []; recovered = false; warned = false;
        stalledSince = 0; lastTime = -1; lastBufEnd = -1; lastProgressAt = Date.now(); healthySince = 0;
        userBehind = false; ourSeekUntil = 0;   // a genuinely new stream starts at live
        latSmooth = null; bufSmooth = null;   // stale readings would ease in slowly otherwise
        schedule(reason);
    };

    function watchVideo() {
        const v = getVideo();
        if (!v || v === watchedVideo) return;
        watchedVideo = v;
        player = null; candidates = []; lastCollect = 0;   // element swap: instances may be new
        v.addEventListener('emptied', () => onNewLoad('emptied'));
        v.addEventListener('loadstart', () => onNewLoad('loadstart'));
        v.addEventListener('loadedmetadata', () => schedule('loadedmetadata'));
        // Resuming from pause makes IVS seek to the live edge and re-evaluate
        // bandwidth from scratch, which commonly lands on a lower rendition.
        // These fire when nothing else does.
        v.addEventListener('play', () => verifySoon('play', true));
        v.addEventListener('playing', () => verifySoon('playing', true));

        // A seek we did not perform is the user scrubbing. Never drag them back
        // to live after that — re-check quality only.
        v.addEventListener('seeking', () => {
            if (Date.now() < ourSeekUntil) return;
            const edge = (v.seekable && v.seekable.length) ? v.seekable.end(v.seekable.length - 1) : null;
            if (edge === null) return;
            const behind = edge - v.currentTime;
            if (behind > CATCH_UP_S) {
                if (!userBehind) log('scrubbed back — staying where you put it');
                userBehind = true;
            } else {
                userBehind = false;   // they came back to live under their own steam
            }
        });
        v.addEventListener('seeked', () => verifySoon('seeked', false));
        onNewLoad('new video');
    }

    const oPush = history.pushState, oRep = history.replaceState;
    history.pushState = function () { const r = oPush.apply(this, arguments); queueMicrotask(checkPath); return r; };
    history.replaceState = function () { const r = oRep.apply(this, arguments); queueMicrotask(checkPath); return r; };
    window.addEventListener('popstate', checkPath);
    function checkPath() {
        if (location.pathname === lastPath) return;
        lastPath = location.pathname;
        onNewLoad('route change');
    }

    // ── HUD ──────────────────────────────────────────────────────────────────
    const style = document.createElement('style');
    style.textContent = `
      #kq-hud{position:fixed;z-index:2147483647;display:flex;align-items:center;gap:7px;
        padding:4px 9px;border-radius:5px;background:rgba(11,11,11,.78);
        border:1px solid rgba(255,255,255,.1);font:600 11px/1.35 Inter,system-ui,sans-serif;
        color:#e9e9e9;letter-spacing:.02em;opacity:.55;transition:opacity .18s ease;
        user-select:none;white-space:nowrap;pointer-events:auto}
      #kq-hud:hover{opacity:1}
      #kq-hud .kq-dot{width:6px;height:6px;border-radius:50%;background:#53fc18;box-shadow:0 0 6px #53fc18a0;flex:none}
      #kq-hud .kq-dot.kq-idle{background:#8a8a8a;box-shadow:none}
      #kq-hud .kq-sub{color:#9a9a9a;font-weight:500}
      #kq-hud .kq-lag{padding:1px 5px;border-radius:3px;background:rgba(83,252,24,.14);
        color:#53fc18;font-weight:600;font-variant-numeric:tabular-nums}
      #kq-hud .kq-lag.kq-warn{background:rgba(224,160,32,.16);color:#e0a020}
      #kq-hud .kq-lag.kq-bad{background:rgba(255,90,70,.16);color:#ff6a55}
      @media (prefers-reduced-motion:reduce){#kq-hud{transition:none}}`;
    const addStyle = () => (document.head || document.documentElement).appendChild(style);
    if (document.head) addStyle(); else document.addEventListener('DOMContentLoaded', addStyle);

    let hudOn = SHOW_HUD;
    try { hudOn = JSON.parse(localStorage.getItem('kq:hud') ?? String(SHOW_HUD)); } catch (e) {}
    let hud = null, lastFrames = 0, lastT = 0, fps = 0;
    let latSmooth = null, bufSmooth = null;

    // Live latency is the gap between what the streamer is doing right now and
    // what you are seeing. IVS reports it directly; the seekable-range fallback
    // covers the moments before the player is ready.
    function readLatency(video) {
        let lat = null;
        if (player) {
            try {
                if (typeof player.getLiveLatency === 'function') {
                    const v = player.getLiveLatency();
                    if (typeof v === 'number' && isFinite(v) && v >= 0) lat = v;
                }
            } catch (e) {}
        }
        if (lat === null && video.seekable && video.seekable.length) {
            const edge = video.seekable.end(video.seekable.length - 1);
            const d = edge - video.currentTime;
            if (isFinite(d) && d >= 0 && d < 600) lat = d;
        }
        return lat;
    }

    function readBuffer(video) {
        let buf = null;
        if (player) {
            try {
                if (typeof player.getBufferDuration === 'function') {
                    const v = player.getBufferDuration();
                    if (typeof v === 'number' && isFinite(v) && v >= 0) buf = v;
                }
            } catch (e) {}
        }
        if (buf === null && video.buffered && video.buffered.length) {
            const end = video.buffered.end(video.buffered.length - 1);
            const d = end - video.currentTime;
            if (isFinite(d) && d >= 0 && d < 600) buf = d;
        }
        return buf;
    }

    // Both numbers jitter frame to frame, so ease them or the HUD is unreadable.
    const ease = (prev, next) => (prev === null ? next : prev + (next - prev) * 0.25);

    function mountHud() {
        if (!hudOn) { if (hud) { hud.remove(); hud = null; } return; }
        if (!document.body) return;
        const host = document.fullscreenElement || document.body;
        if (hud && hud.isConnected && hud.parentElement === host) return;
        if (hud) hud.remove();
        hud = document.createElement('div');
        hud.id = 'kq-hud';
        hud.innerHTML = '<span class="kq-dot"></span><span class="kq-main">—</span>'
                      + '<span class="kq-lag" style="display:none"></span><span class="kq-sub"></span>';
        hud.title = 'Resolution · delay behind the broadcaster · buffer ahead. Shift+Q to hide.';
        host.appendChild(hud);
    }

    function updateHud(video) {
        if (!hud) return;
        const q = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality() : null;
        const now = performance.now();
        if (q && lastT) {
            const df = q.totalVideoFrames - lastFrames, dt = (now - lastT) / 1000;
            if (dt > 0.4 && df >= 0) fps = df / dt;
        }
        if (q) { lastFrames = q.totalVideoFrames; lastT = now; }

        const h = video.videoHeight || 0, w = video.videoWidth || 0;
        hud.querySelector('.kq-main').textContent = h ? `${h}p${fps > 45 ? '60' : ''}` : '—';
        const rawLat = SHOW_LATENCY ? readLatency(video) : null;
        const rawBuf = SHOW_BUFFER ? readBuffer(video) : null;
        if (rawLat !== null) latSmooth = ease(latSmooth, rawLat);
        if (rawBuf !== null) bufSmooth = ease(bufSmooth, rawBuf);

        const bits = [];
        if (w && h) bits.push(`${w}×${h}`);
        if (fps) bits.push(`${fps.toFixed(0)}fps`);
        if (q && q.droppedVideoFrames) bits.push(`${q.droppedVideoFrames} dropped`);
        if (bufSmooth !== null) bits.push(`${bufSmooth.toFixed(1)}s buffer`);
        hud.querySelector('.kq-sub').textContent = bits.join(' · ');

        const lag = hud.querySelector('.kq-lag');
        if (latSmooth === null) {
            lag.style.display = 'none';
        } else {
            lag.style.display = '';
            lag.textContent = latSmooth < 60
                ? `${latSmooth.toFixed(1)}s behind`
                : `${Math.floor(latSmooth / 60)}m${Math.round(latSmooth % 60)}s behind`;
            lag.classList.toggle('kq-warn', latSmooth >= 8);
            lag.classList.toggle('kq-bad', latSmooth >= 20);
        }

        hud.querySelector('.kq-dot').classList.toggle('kq-idle', !applied);

        const r = video.getBoundingClientRect();
        if (r.width < 40) { hud.style.display = 'none'; return; }
        hud.style.display = 'flex';
        hud.style.top = Math.max(4, r.top + 10) + 'px';
        hud.style.left = Math.max(4, r.left + 10) + 'px';
    }

    window.addEventListener('keydown', (e) => {
        if (!e.shiftKey || e.code !== HUD_HOTKEY) return;
        const t = e.target;
        if (t && (t.isContentEditable || /input|textarea/i.test(t.tagName))) return;
        hudOn = !hudOn;
        try { localStorage.setItem('kq:hud', JSON.stringify(hudOn)); } catch (err) {}
        if (!hudOn && hud) { hud.remove(); hud = null; } else mountHud();
    }, true);
    document.addEventListener('fullscreenchange', () => { if (hud) { hud.remove(); hud = null; } mountHud(); });

    // ── heartbeat + watchdog ─────────────────────────────────────────────────
    let belowSince = 0, lastDriftCheck = 0, lastFallbackTry = 0;
    setInterval(() => {
        checkPath();
        watchVideo();
        const v = getVideo();
        if (!v) return;
        mountHud();
        updateHud(v);

        // Safety net for SPA navigations where no event fired (reused < video>
        // element, no loadstart): if we have no live player, keep discovering
        // instead of waiting for a refresh. A previous cycle may have marked
        // this key applied against a stale instance, so reset that too.
        if (!player && Date.now() - lastFallbackTry >= 3000) {
            lastFallbackTry = Date.now();
            if (findPlayer()) { appliedTo = null; runCycle('heartbeat-discovery'); }
        }

        const now = Date.now();

        // Progress means the playhead moved OR the buffer grew. Checking both
        // avoids the false negatives in v6.2, which required the element to be
        // unpaused with readyState < 3 — conditions Kick's spinner rarely meets.
        const bufEnd = (v.buffered && v.buffered.length) ? v.buffered.end(v.buffered.length - 1) : -1;
        const moved = Math.abs(v.currentTime - lastTime) > 0.05 || bufEnd > lastBufEnd + 0.05;
        if (moved || v.readyState === 0) { lastProgressAt = now; }
        lastTime = v.currentTime;
        lastBufEnd = bufEnd;

        let pstate = null;
        if (player) { try { pstate = typeof player.getState === 'function' ? player.getState() : null; } catch (e) {} }
        const buffering = pstate ? /buffering/i.test(pstate) : false;

        // A paused video is not a stalled video. v6.4 missed this, so pausing
        // triggered a false "rescue" that disabled quality correction entirely.
        if (v.paused) {
            lastProgressAt = now;
            stalledSince = 0;
            healthySince = 0;
        } else {
            const stuck = now - lastProgressAt > STALL_MS;
            if (stuck) { if (!stalledSince) stalledSince = now; healthySince = 0; }
            else {
                stalledSince = 0;
                if (!healthySince) healthySince = now;
            }
        }

        // Rescue: give quality control back so IVS can pick something playable.
        if (AUTO_RECOVER && !recovered && stalledSince && now - stalledSince > 2000) {
            recovered = true;
            stalledSince = 0;
            belowSince = 0;
            if (player && typeof player.setAutoQualityMode === 'function') {
                try { player.setAutoQualityMode(true); } catch (e) {}
            }
            lastDriftCheck = Date.now();
            log('no progress for', Math.round((now - lastProgressAt) / 1000) + 's — releasing quality lock so playback can recover');
            lastProgressAt = now;
        }

        // Re-arm once playback has been healthy for a while, so a single bad
        // patch does not disable the lock for the rest of the session.
        if (recovered && healthySince && now - healthySince > REARM_MS) {
            recovered = false;
            healthySince = 0;
            vlog('playback healthy again — re-armed');
        }

        // Drift check: compare what the player is actually on against the target.
        // This is what catches pause/resume, ABR downgrades, and Kick resetting
        // the stream — none of which fire a load event.
        if (player && !v.paused && v.readyState >= 3 && !buffering && now >= quietUntil) {
            if (now - lastDriftCheck > 2000) {
                lastDriftCheck = now;
                let list = null, cur = null;
                try { list = player.getQualities() || []; } catch (e) {}
                try { cur = typeof player.getQuality === 'function' ? player.getQuality() : null; } catch (e) {}
                if (list && list.length) {
                    const target = pickQuality(list);
                    if (target && cur && qLabel(cur) !== qLabel(target)) {
                        applyViaApi();     // rate limiter decides whether it actually fires
                    } else if (target) {
                        applied = qLabel(target);
                    }
                }
            }
        }

        if (LOCK_QUALITY && !recovered && player && applied
            && v.videoHeight && v.readyState >= 3 && !buffering
            && now >= quietUntil && reapplyCount < 2) {
            const want = parseInt(applied, 10);
            if (want && v.videoHeight < want) {
                if (!belowSince) belowSince = now;
                else if (now - belowSince > 10000) {
                    belowSince = 0;
                    reapplyCount++;
                    vlog('watchdog re-apply', reapplyCount);
                    applyViaApi();
                }
            } else belowSince = 0;
        }
    }, 250);

    // ── console API ──────────────────────────────────────────────────────────
    window.KQ = {
        qualities: () => { const p = findPlayer(); try { return p ? p.getQualities().map(qLabel) : 'no live player'; } catch (e) { return 'error'; } },
        current: () => { const p = findPlayer(); try { return p && p.getQuality ? qLabel(p.getQuality()) : null; } catch (e) { return null; } },
        set: (name) => {
            const p = findPlayer(); if (!p) return 'no player';
            const q = p.getQualities().find(x => qLabel(x).toLowerCase() === String(name).toLowerCase());
            if (!q) return 'not offered';
            p.setQuality(q, true); applied = qLabel(q); return 'ok';
        },
        auto: () => { const p = findPlayer(); if (p && p.setAutoQualityMode) { p.setAutoQualityMode(true); applied = null; recovered = true; return 'ABR re-enabled'; } return 'no player'; },
        unlock: () => { recovered = true; const p = findPlayer(); if (p && p.setAutoQualityMode) { try { p.setAutoQualityMode(true); } catch (e) {} } return 'lock released for this stream'; },
        latency: () => { const v = getVideo(); return v ? { behind: readLatency(v), buffer: readBuffer(v) } : null; },
        catchUp: () => {   // jump to the live edge, giving up buffer for lower delay
            const v = getVideo();
            if (!v || !v.seekable || !v.seekable.length) return 'not seekable';
            try {
                userBehind = false;
                ourSeekUntil = Date.now() + 1500;
                v.currentTime = v.seekable.end(v.seekable.length - 1) - 0.5;
                return 'jumped to live edge';
            } catch (e) { return 'seek failed'; }
        },
        stayBehind: () => { userBehind = true; return 'catch-up disabled until you seek back to live'; },
        force: () => { loadGen++; appliedTo = null; busy = false; pending = null; runCycle('manual'); },
        recollect: () => { player = null; candidates = []; lastCollect = 0; return findPlayer() ? 'found' : 'none'; },
        debug: (on = true) => { verbose = on; return 'verbose ' + (on ? 'on' : 'off'); },
        diagnose: () => ({
            videoFound: !!getVideo(),
            playerRootFound: !!playerRoot(),
            candidateCount: candidates.length,
            candidateDetail: candidates.map(p => {
                let state = null; try { state = typeof p.getState === 'function' ? p.getState() : null; } catch (e) {}
                return { qualities: qCount(p), state };
            }),
            selected: !!player,
            selectedQualities: player ? qCount(player) : 0,
            applied,
            lockEnabled: LOCK_QUALITY,
            recovered,
            reapplyCount,
            setsLastMinute: setTimes.filter(t => Date.now() - t < 60000).length,
            playerState: (() => { try { return player && player.getState ? player.getState() : null; } catch (e) { return null; } })(),
            msSinceProgress: lastProgressAt ? Date.now() - lastProgressAt : null,
            paused: (() => { const v = getVideo(); return v ? v.paused : null; })(),
            behindS: (() => { const v = getVideo(); return v ? readLatency(v) : null; })(),
            userBehind,
        }),
    };

    watchVideo();
    schedule('startup');
    log('ready v6.6 — silent IVS mode, self-correcting. KQ.diagnose() for state.');
}
})();
// === IVS QUALITY MERGE END ===
