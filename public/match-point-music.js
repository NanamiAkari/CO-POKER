/*
 * Match-point music.
 *
 * Three project tracks cover the three deciding-hand scores of a series:
 * a tied match point (both sides one win from the target), a hand that can
 * win the series, and a hand that can lose it. Each create() call owns one
 * track so the table can switch cues without restarting the wrong element.
 * The cues respect the global sound switch, fade in and out so they never cut
 * across table cues, and are strictly cosmetic: a blocked or missing audio
 * file cannot affect play.
 */
(() => {
  'use strict';

  const DEFAULT_SRC = '/assets/bgm/match-point.mp3?v=20261218-levels';
  const DEFAULT_GAIN = 0.5;
  const FADE_IN_MS = 1200;
  const FADE_OUT_MS = 600;
  const FADE_STEP_MS = 50;

  function read(value, fallback) {
    if (typeof value === 'function') {
      try { return value(); } catch (_) { return fallback; }
    }
    // Vue refs expose value on their prototype; hasOwnProperty misses it.
    if (value && typeof value === 'object' && 'value' in value) return value.value;
    return value === undefined ? fallback : value;
  }

  function clamp01(value) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.min(1, Math.max(0, number)) : 0;
  }

  // A series is at match point when either side is one win from the target.
  // A tie at that score is its own cue: with a series length of 3 (first to
  // three, best of five) that is 2-2, while 2-1 is a win point and 1-2 is a
  // loss point. The three states are mutually exclusive so a tied hand never
  // plays the win or loss track.
  function matchPointCue({ seriesLength, successCount, failureCount, phase } = {}) {
    const target = Number(seriesLength);
    if (!Number.isInteger(target) || target < 1) return null;
    if (phase === 'GAME_OVER') return null;
    const wins = Number(successCount), losses = Number(failureCount);
    const atWinPoint = wins === target - 1;
    const atLossPoint = losses === target - 1;
    if (atWinPoint && atLossPoint) return 'tie';
    if (atWinPoint) return 'win';
    if (atLossPoint) return 'lose';
    return null;
  }

  function create(options = {}) {
    const src = typeof options.src === 'string' && options.src ? options.src : DEFAULT_SRC;
    const createAudio = typeof options.createAudio === 'function'
      ? options.createAudio
      : typeof Audio === 'function' ? () => new Audio() : null;
    const setTimer = typeof options.setInterval === 'function' ? options.setInterval : setInterval;
    const clearTimer = typeof options.clearInterval === 'function' ? options.clearInterval : clearInterval;
    const now = typeof options.now === 'function' ? options.now : Date.now;
    const fadeInMs = Number.isFinite(options.fadeInMs) ? Math.max(0, options.fadeInMs) : FADE_IN_MS;
    const fadeOutMs = Number.isFinite(options.fadeOutMs) ? Math.max(0, options.fadeOutMs) : FADE_OUT_MS;
    const gain = Number.isFinite(options.gain) ? clamp01(options.gain) : DEFAULT_GAIN;
    let audio = null;
    let fadeTimer = null;
    let wanted = false;
    let pendingPlay = false;
    let preloaded = false;
    let unlocked = false;
    let unlocking = false;
    let unlockToken = 0;
    let playToken = 0;

    const enabled = () => read(options.enabled, true) !== false;
    const targetVolume = () => clamp01(read(options.volume, 1)) * gain;

    function cancelUnlock() {
      unlockToken += 1;
      unlocking = false;
    }

    function element() {
      if (audio || !createAudio) return audio;
      try { audio = createAudio(); } catch (_) { audio = null; }
      if (!audio) return null;
      try {
        audio.src = src;
        audio.preload = 'auto';
        audio.loop = true;
        audio.muted = false;
        audio.volume = 0;
        if (typeof audio.addEventListener === 'function') {
          audio.addEventListener('ended', () => {
            if (!wanted || !enabled()) { wanted = false; cancelFade(); return; }
            try {
              audio.currentTime = 0;
              const result = audio.play();
              if (result && typeof result.catch === 'function') result.catch(() => { wanted = false; cancelFade(); });
            } catch (_) { wanted = false; cancelFade(); }
          });
          audio.addEventListener('error', () => { wanted = false; cancelFade(); });
        }
      } catch (_) { /* A broken element must only silence the music. */ }
      return audio;
    }

    function cancelFade() {
      if (fadeTimer == null) return;
      clearTimer(fadeTimer);
      fadeTimer = null;
    }

    function fadeTo(target, duration, done) {
      cancelFade();
      if (!audio) return;
      const to = clamp01(target);
      if (!duration) {
        try { audio.volume = to; } catch (_) { /* iOS can expose a read-only volume */ }
        if (done) done();
        return;
      }
      const from = clamp01(audio.volume);
      const started = now();
      fadeTimer = setTimer(() => {
        const progress = Math.min(1, (now() - started) / duration);
        try { audio.volume = from + (to - from) * progress; } catch (_) { /* ignore */ }
        if (progress >= 1) { cancelFade(); if (done) done(); }
      }, FADE_STEP_MS);
    }

    // Starts the track once. Repeated calls while it is already wanted are
    // no-ops so every extra snapshot cannot restart the song. If autoplay is
    // blocked, remember the request so a later user gesture can unlock it.
    function play() {
      if (!enabled()) return false;
      const node = element();
      if (!node) return false;
      if (wanted) return true;
      cancelFade();
      cancelUnlock();
      wanted = true;
      pendingPlay = false;
      const token = ++playToken;
      // Some mobile browsers ignore writes to volume but honor muted.
      try { node.muted = targetVolume() === 0; } catch (_) { /* ignore */ }
      try { node.currentTime = 0; } catch (_) { /* not seekable before metadata */ }
      try { node.volume = 0; } catch (_) { /* ignore */ }
      try {
        const result = node.play();
        if (result && typeof result.then === 'function') {
          result.then(() => {
            if (token === playToken) unlocked = true;
          }, () => {
            if (token !== playToken) return;
            const requested = wanted;
            wanted = false;
            unlocked = false;
            pendingPlay = requested;
            cancelFade();
          });
        } else {
          unlocked = true;
        }
      } catch (_) {
        wanted = false;
        unlocked = false;
        pendingPlay = true;
        return false;
      }
      fadeTo(targetVolume(), fadeInMs);
      return true;
    }

    // Browsers require a user gesture before allowing audible media. Prime
    // the element muted from that gesture, then replay a cue that was blocked
    // during a websocket callback. Guard re-entrancy (a single click fires both
    // pointerup and click) so overlapping calls cannot snapshot muted=true and
    // leave the element permanently silenced.
    function unlock() {
      if (!enabled()) return false;
      const node = element();
      if (!node || typeof node.play !== 'function') return false;
      if (wanted && node.paused === false) return true;
      if (!wanted && fadeTimer != null) return true;
      if (unlocking) return true;
      if (wanted) { wanted = false; pendingPlay = true; }
      if (unlocked) {
        if (pendingPlay) { pendingPlay = false; return play(); }
        return true;
      }
      unlocking = true;
      const token = ++unlockToken;
      const previousVolume = node.volume;
      const restore = () => {
        try { node.muted = false; node.volume = previousVolume; } catch (_) { /* ignore */ }
      };
      try {
        node.muted = true;
        node.volume = 0;
        const result = node.play();
        const finish = () => {
          if (token !== unlockToken) return;
          unlocking = false;
          unlocked = true;
          try { node.pause(); node.currentTime = 0; } catch (_) { /* ignore */ }
          restore();
          if (pendingPlay) { pendingPlay = false; play(); }
        };
        const fail = () => {
          if (token !== unlockToken) return;
          unlocking = false;
          restore();
          if (wanted || pendingPlay) pendingPlay = true;
        };
        if (result && typeof result.then === 'function') result.then(finish, fail);
        else finish();
        return true;
      } catch (_) {
        if (token === unlockToken) unlocking = false;
        restore();
        return false;
      }
    }

    function stop() {
      const wasUnlocking = unlocking;
      cancelUnlock();
      playToken += 1;
      pendingPlay = false;
      if (!audio) { wanted = false; return; }
      if (wasUnlocking && !wanted) {
        try { audio.pause(); audio.currentTime = 0; } catch (_) { /* ignore */ }
        try { audio.muted = false; } catch (_) { /* ignore */ }
        return;
      }
      if (audio.paused) {
        cancelFade();
        wanted = false;
        try { audio.currentTime = 0; audio.muted = false; } catch (_) { /* ignore */ }
        return;
      }
      wanted = false;
      const node = audio;
      fadeTo(0, fadeOutMs, () => { try { node.pause(); node.currentTime = 0; } catch (_) { /* ignore */ } });
    }

    function reset() {
      cancelUnlock();
      playToken += 1;
      wanted = false;
      pendingPlay = false;
      cancelFade();
      if (!audio) return;
      try { audio.pause(); } catch (_) { /* ignore */ }
      try { audio.currentTime = 0; } catch (_) { /* ignore */ }
      try { audio.muted = false; } catch (_) { /* ignore */ }
      try { audio.volume = 0; } catch (_) { /* ignore */ }
    }

    // Warm the next score-specific track without disturbing active playback.
    function preload() {
      if (!enabled()) return false;
      if (wanted || preloaded) return true;
      const node = element();
      if (!node) return false;
      preloaded = true;
      try { node.load(); } catch (_) { /* ignore */ }
      return true;
    }

    function refreshVolume() {
      if (!audio || !wanted) return;
      const level = targetVolume();
      try { audio.muted = level === 0; } catch (_) { /* ignore */ }
      fadeTo(level, 0);
    }

    return {
      play,
      unlock,
      stop,
      reset,
      preload,
      refreshVolume,
      get playing() { return Boolean(audio && wanted && audio.paused === false); },
      get element() { return audio; }
    };
  }

  const api = { create, matchPointCue, DEFAULT_SRC };
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (typeof window === 'object') window.MatchPointMusic = api;
})();
