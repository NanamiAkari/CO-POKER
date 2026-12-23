const test = require('node:test');
const assert = require('node:assert/strict');
const MatchPointMusic = require('../public/match-point-music');

function fakeAudio() {
  const handlers = {};
  return {
    src: '',
    preload: '',
    loop: true,
    volume: 1,
    currentTime: 0,
    muted: false,
    paused: true,
    playCalls: 0,
    pauseCalls: 0,
    loadCalls: 0,
    play() { this.playCalls += 1; this.paused = false; return Promise.resolve(); },
    pause() { this.pauseCalls += 1; this.paused = true; },
    load() { this.loadCalls += 1; },
    addEventListener(name, handler) { (handlers[name] ||= []).push(handler); },
    emit(name) { for (const handler of handlers[name] || []) handler(); }
  };
}

function setup(options = {}) {
  const audio = fakeAudio();
  const music = MatchPointMusic.create({
    createAudio: () => audio,
    fadeInMs: 0,
    fadeOutMs: 0,
    ...options
  });
  return { audio, music };
}

test('matchPointCue separates tied, win-point and loss-point scores', () => {
  assert.equal(MatchPointMusic.matchPointCue({ seriesLength: 3, successCount: 2, failureCount: 2, phase: 'SETTLEMENT' }), 'tie');
  assert.equal(MatchPointMusic.matchPointCue({ seriesLength: 3, successCount: 2, failureCount: 1, phase: 'SETTLEMENT' }), 'win');
  assert.equal(MatchPointMusic.matchPointCue({ seriesLength: 3, successCount: 1, failureCount: 2, phase: 'SETTLEMENT' }), 'lose');
  assert.equal(MatchPointMusic.matchPointCue({ seriesLength: 5, successCount: 4, failureCount: 4, phase: 'SETTLEMENT' }), 'tie');
  assert.equal(MatchPointMusic.matchPointCue({ seriesLength: 5, successCount: 4, failureCount: 2, phase: 'SETTLEMENT' }), 'win');
  assert.equal(MatchPointMusic.matchPointCue({ seriesLength: 5, successCount: 2, failureCount: 4, phase: 'SETTLEMENT' }), 'lose');
  assert.equal(MatchPointMusic.matchPointCue({ seriesLength: 3, successCount: 1, failureCount: 1, phase: 'SETTLEMENT' }), null);
  assert.equal(MatchPointMusic.matchPointCue({ seriesLength: 3, successCount: 3, failureCount: 2, phase: 'GAME_OVER' }), null);
  assert.equal(MatchPointMusic.matchPointCue({ seriesLength: 0, successCount: 0, failureCount: 0, phase: 'SETTLEMENT' }), null);
  assert.equal(MatchPointMusic.matchPointCue({}), null);
});

test('play creates one local audio element with single-track loop and fades it up to the configured volume', () => {
  const { audio, music } = setup({ volume: () => 0.8, gain: 0.5 });
  assert.equal(music.play(), true);
  assert.equal(audio.src, MatchPointMusic.DEFAULT_SRC);
  assert.equal(audio.preload, 'auto');
  assert.equal(audio.loop, true);
  assert.equal(audio.playCalls, 1);
  assert.equal(audio.volume, 0.4);
  assert.equal(music.playing, true);
});

test('play is idempotent so repeated snapshots do not restart the track', () => {
  const { audio, music } = setup();
  assert.equal(music.play(), true);
  assert.equal(music.play(), true);
  assert.equal(audio.playCalls, 1);
});

test('unlock leaves an already playing cue untouched', () => {
  const { audio, music } = setup();
  music.play();
  assert.equal(music.unlock(), true);
  assert.equal(audio.pauseCalls, 0);
  assert.equal(music.playing, true);
});

test('stop fades out, pauses and rewinds to 0 so playing again later starts from the beginning', () => {
  const { audio, music } = setup();
  music.play();
  audio.currentTime = 42;
  music.stop();
  assert.equal(audio.pauseCalls, 1);
  assert.equal(audio.volume, 0);
  assert.equal(audio.currentTime, 0);
  assert.equal(music.playing, false);
  assert.equal(music.play(), true);
  assert.equal(audio.currentTime, 0);
  assert.equal(audio.playCalls, 2);
  music.reset();
  assert.equal(audio.currentTime, 0);
  assert.equal(music.playing, false);
});

test('a track that reaches its end loops from the beginning while active, and blocked audio degrades cleanly', async () => {
  const { audio, music } = setup();
  music.play();
  audio.currentTime = 180;
  audio.paused = true;
  audio.emit('ended');
  assert.equal(audio.currentTime, 0);
  assert.equal(audio.playCalls, 2);
  assert.equal(music.playing, true);
  audio.emit('error');
  assert.equal(music.playing, false);

  const blocked = MatchPointMusic.create({
    createAudio: () => { const node = fakeAudio(); node.play = () => { throw new Error('blocked'); }; return node; },
    fadeInMs: 0,
    fadeOutMs: 0
  });
  assert.equal(blocked.play(), false);
  assert.equal(blocked.playing, false);
});

test('preload warms the element without starting playback and is idempotent', () => {
  const { audio, music } = setup();
  assert.equal(music.preload(), true);
  assert.equal(music.preload(), true);
  assert.equal(audio.loadCalls, 1);
  assert.equal(audio.playCalls, 0);
});

test('disabled sound never creates an audio element', () => {
  let created = 0;
  const music = MatchPointMusic.create({
    enabled: () => false,
    createAudio: () => { created += 1; return fakeAudio(); }
  });
  assert.equal(music.play(), false);
  assert.equal(music.preload(), false);
  assert.equal(created, 0);
});

test('unlock retries a cue rejected by autoplay policy', async () => {
  const audio = fakeAudio();
  audio.play = function play() {
    this.playCalls += 1;
    if (!this.muted && !this.unlocked) return Promise.reject(new Error('autoplay blocked'));
    if (this.muted) this.unlocked = true;
    this.paused = false;
    return Promise.resolve();
  };
  const music = MatchPointMusic.create({
    createAudio: () => audio,
    fadeInMs: 0,
    fadeOutMs: 0
  });
  assert.equal(music.play(), true, 'the browser rejection is asynchronous');
  await Promise.resolve();
  assert.equal(music.playing, false);
  assert.equal(music.unlock(), true);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(audio.playCalls, 3, 'unlock primes the element and retries the pending cue');
  assert.equal(music.playing, true);
});

test('volume stays inside a single element and follows preference changes', () => {
  let level = 1;
  const { audio, music } = setup({ volume: () => level });
  music.play();
  level = 0.2;
  music.refreshVolume();
  assert.equal(audio.volume, 0.2 * 0.5);
});

test('overlapping unlock calls from pointerup and click never leave the audio muted', async () => {
  const resolvers = [];
  const audio = fakeAudio();
  audio.play = function play() {
    this.playCalls += 1;
    this.paused = false;
    return new Promise(resolve => resolvers.push(resolve));
  };
  const music = MatchPointMusic.create({
    createAudio: () => audio,
    fadeInMs: 0,
    fadeOutMs: 0
  });
  music.preload();
  assert.equal(audio.muted, false);
  // A single click dispatches pointerup followed immediately by click before
  // the browser resolves the first play() promise.
  assert.equal(music.unlock(), true);
  assert.equal(music.unlock(), true);
  assert.equal(audio.playCalls, 1, 'second unlock while priming in flight is a no-op');
  resolvers.shift()();
  await Promise.resolve();
  assert.equal(audio.muted, false, 'element must be unmuted once priming finishes');
  assert.equal(audio.paused, true);
  music.reset();
  assert.equal(music.play(), true);
  assert.equal(audio.muted, false);
  assert.equal(music.playing, true);
});

test('a rejected unlock restores muted=false so later playback stays audible', async () => {
  let rejectPrime;
  const audio = fakeAudio();
  audio.play = function play() {
    this.playCalls += 1;
    if (this.playCalls === 1) return new Promise((_, reject) => { rejectPrime = reject; });
    this.paused = false;
    return Promise.resolve();
  };
  const music = MatchPointMusic.create({
    createAudio: () => audio,
    fadeInMs: 0,
    fadeOutMs: 0
  });
  music.preload();
  assert.equal(music.unlock(), true);
  assert.equal(audio.muted, true);
  rejectPrime(new Error('NotAllowedError'));
  await Promise.resolve();
  assert.equal(audio.muted, false, 'failed unlock must not leave muted stuck true');
  assert.equal(music.play(), true);
  assert.equal(audio.muted, false);
  assert.equal(music.playing, true);
});

test('reset and play supersede an in-flight unlock without pausing or muting the cue', async () => {
  let resolvePrime;
  const audio = fakeAudio();
  audio.play = function play() {
    this.playCalls += 1;
    this.paused = false;
    if (this.playCalls === 1) return new Promise(resolve => { resolvePrime = resolve; });
    return Promise.resolve();
  };
  const music = MatchPointMusic.create({
    createAudio: () => audio,
    fadeInMs: 0,
    fadeOutMs: 0
  });
  music.preload();
  assert.equal(music.unlock(), true);
  // Next hand starts before the unlock prime resolves.
  music.reset();
  assert.equal(music.play(), true);
  assert.equal(audio.muted, false);
  assert.equal(music.playing, true);
  const pausesBefore = audio.pauseCalls;
  // Stale unlock promise resolves afterwards.
  resolvePrime();
  await Promise.resolve();
  assert.equal(audio.pauseCalls, pausesBefore, 'stale unlock must not pause active playback');
  assert.equal(audio.muted, false);
  assert.equal(music.playing, true);
});

test('a stale play rejection from a superseded hand cannot stop the new hand cue', async () => {
  let rejectFirst;
  const audio = fakeAudio();
  audio.play = function play() {
    this.playCalls += 1;
    this.paused = false;
    if (this.playCalls === 1) return new Promise((_, reject) => { rejectFirst = reject; });
    return Promise.resolve();
  };
  const music = MatchPointMusic.create({
    createAudio: () => audio,
    fadeInMs: 0,
    fadeOutMs: 0
  });
  assert.equal(music.play(), true);
  music.reset();
  assert.equal(music.play(), true);
  rejectFirst(new Error('AbortError'));
  await Promise.resolve();
  assert.equal(music.playing, true);
  assert.equal(audio.muted, false);
});

test('zero music volume silences even an element with a read-only volume', () => {
  const audio = fakeAudio();
  Object.defineProperty(audio, 'volume', { get: () => 1, set: () => { throw new Error('read-only'); } });
  let level = 0;
  const music = MatchPointMusic.create({ createAudio: () => audio, volume: () => level, fadeInMs: 0, fadeOutMs: 0 });
  music.play();
  assert.equal(audio.muted, true);
  level = .25;
  music.refreshVolume();
  assert.equal(audio.muted, false);
  level = 0;
  music.refreshVolume();
  assert.equal(audio.muted, true);
  music.stop();
  assert.equal(audio.paused, true);
});

test('a gesture during fade-out never restarts the previous cue', () => {
  let tick, now = 0;
  const { music, audio } = setup({
    setInterval(fn) { tick = fn; return 1; }, clearInterval() { tick = null; },
    now: () => now, fadeOutMs: 600
  });
  music.play();
  music.stop();
  music.unlock();
  assert.equal(audio.playCalls, 1);
  now = 600;
  tick();
  assert.equal(audio.paused, true);
  assert.equal(audio.volume, 0);
  assert.equal(tick, null);
});
