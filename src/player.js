// Playback engine: queue, shuffle, repeat, lock-screen controls.
import { isNative, NativeMedia, AudioFocus, fileUrl } from "./platform.js";

const audio = new Audio();
audio.preload = "auto";
const listeners = new Set();
let objUrl = null;

export const state = {
  queue: [],        // track objects
  order: [],        // indexes into queue (shuffled or not)
  pos: -1,          // position in order
  shuffle: false,
  repeat: "off",    // off | all | one
  playing: false,
  get track() { return this.queue[this.order[this.pos]] || null; }
};

let queueEndHook = null;
export function setQueueEndHook(fn) { queueEndHook = fn; }
export function on(fn) { listeners.add(fn); return () => listeners.delete(fn); }
const emit = (what) => listeners.forEach((f) => f(what));
export const el = audio;

function buildOrder(startIdx) {
  const idx = state.queue.map((_, i) => i);
  if (state.shuffle) {
    const rest = idx.filter((i) => i !== startIdx);
    for (let i = rest.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; [rest[i], rest[j]] = [rest[j], rest[i]]; }
    state.order = [startIdx, ...rest];
    state.pos = 0;
  } else { state.order = idx; state.pos = startIdx; }
}

export let resolveSrc = async (t) => t.stream; // replaced by app (needs db access)
export function setResolver(fn) { resolveSrc = fn; }

async function load(autoplay = true) {
  const t = state.track;
  if (!t) return;
  if (objUrl) { URL.revokeObjectURL(objUrl); objUrl = null; }
  let src = await resolveSrc(t);
  if (src instanceof Blob) src = objUrl = URL.createObjectURL(src);
  else if (src && src.startsWith("file:")) src = await fileUrl(src.slice(5));
  if (!src) { emit("error"); return next(); }
  audio.src = src;
  emit("track");
  updateMeta(t);
  if (autoplay) play();
}

export async function playList(tracks, startIdx = 0) {
  state.queue = tracks.slice();
  buildOrder(startIdx);
  await load(true);
}

export function playNext(t) {
  if (!state.track) return playList([t], 0);
  state.queue.push(t);
  state.order.splice(state.pos + 1, 0, state.queue.length - 1);
  emit("queue");
}

/* ---------- audio focus ---------- */
// Android: another app or a call takes the sound -> pause (and resume after a short interruption);
// a notification sound -> play quieter; headphones unplugged -> pause.
// iPhone / Safari: mark the page as music playback (plays with the silent switch on, stops other audio).
let userVol = 1, resumeOnGain = false, ducked = false;
try { if (navigator.audioSession) navigator.audioSession.type = "playback"; } catch {}
if (AudioFocus) {
  AudioFocus.addListener("focus", ({ state: f }) => {
    if (f === "loss") { resumeOnGain = false; if (!audio.paused) pause(); }
    else if (f === "lossTransient") { if (!audio.paused) { resumeOnGain = true; audio.pause(); } }
    else if (f === "duck") { ducked = true; audio.volume = userVol * 0.25; }
    else if (f === "gain") {
      if (ducked) { ducked = false; audio.volume = userVol; }
      if (resumeOnGain) { resumeOnGain = false; audio.play().catch(() => {}); }
    }
  });
  AudioFocus.addListener("noisy", () => { resumeOnGain = false; if (!audio.paused) pause(); });
}
export function setVolume(v) { userVol = Math.max(0, Math.min(1, v)); audio.volume = ducked ? userVol * 0.25 : userVol; }

export async function play() {
  if (AudioFocus) {
    try { const r = await AudioFocus.request(); if (r && r.granted === false) { emit("focus"); return; } } catch {}
  }
  resumeOnGain = false;
  audio.play().catch(() => {});
}
export function pause() {
  audio.pause();
  resumeOnGain = false;
  AudioFocus?.abandon().catch(() => {});
}
export function toggle() { audio.paused ? play() : pause(); }
export function seek(sec) { if (isFinite(sec)) audio.currentTime = Math.max(0, sec); }

export async function next(manual = true) {
  if (!state.order.length) return;
  if (!manual && state.repeat === "one") { audio.currentTime = 0; return play(); }
  if (state.pos < state.order.length - 1) state.pos++;
  else if (state.repeat === "all") state.pos = 0;
  else {
    // end of the queue: ask the taste agent for similar songs
    const more = queueEndHook ? await queueEndHook(state.queue.map((t) => t.id)).catch(() => []) : [];
    if (!more.length) { if (manual) { state.pos = 0; await load(true); } else pause(); return; }
    for (const t of more) { state.queue.push(t); state.order.push(state.queue.length - 1); }
    state.pos++;
    emit("queue");
  }
  await load(true);
}

export async function prev() {
  if (audio.currentTime > 4 || state.pos <= 0) { audio.currentTime = 0; return; }
  state.pos--;
  await load(true);
}

export async function jump(orderPos) { state.pos = orderPos; await load(true); }

export function setShuffle(v) {
  const cur = state.order[state.pos];
  state.shuffle = v;
  if (cur != null) buildOrder(cur);
  emit("queue");
}
export function cycleRepeat() {
  state.repeat = { off: "all", all: "one", one: "off" }[state.repeat];
  emit("mode");
}

// Remove a track everywhere it is queued (e.g. deleted from library).
export function forget(id) {
  const cur = state.track;
  state.queue.forEach((t, i) => { if (t.id === id) state.order = state.order.filter((o) => o !== i); });
  if (cur?.id === id) { pause(); audio.removeAttribute("src"); state.pos = Math.min(state.pos, state.order.length - 1); emit("track"); }
}

audio.addEventListener("ended", () => next(false));
audio.addEventListener("play", () => { state.playing = true; emit("state"); setNativeState(); });
audio.addEventListener("pause", () => { state.playing = false; emit("state"); setNativeState(); });
audio.addEventListener("timeupdate", () => { emit("time"); });
audio.addEventListener("loadedmetadata", () => { emit("time"); setPos(); });
audio.addEventListener("error", () => { if (audio.src) emit("error"); });

/* ---------- lock screen / notification ---------- */
let coverForMeta = "";
export function setCoverForMeta(url) { coverForMeta = url; }

const ms = () => (isNative ? NativeMedia : navigator.mediaSession);

function updateMeta(t) {
  const s = ms(); if (!s) return;
  const artwork = coverForMeta ? [{ src: coverForMeta, sizes: "512x512", type: "image/jpeg" }] : [];
  try {
    if (isNative) s.setMetadata({ title: t.title, artist: t.artist, album: t.album || "", artwork });
    else s.metadata = new MediaMetadata({ title: t.title, artist: t.artist, album: t.album || "", artwork });
  } catch {}
}
export function refreshMeta() { if (state.track) updateMeta(state.track); }

function setNativeState() {
  const st = state.playing ? "playing" : "paused";
  try { isNative ? NativeMedia?.setPlaybackState({ playbackState: st }) : (navigator.mediaSession && (navigator.mediaSession.playbackState = st)); } catch {}
  setPos();
}
function setPos() {
  if (!isFinite(audio.duration) || !audio.duration) return;
  const p = { duration: audio.duration, position: Math.min(audio.currentTime, audio.duration), playbackRate: 1 };
  try { isNative ? NativeMedia?.setPositionState(p) : navigator.mediaSession?.setPositionState?.(p); } catch {}
}

(function wireActions() {
  const h = {
    play: () => play(), pause: () => pause(), nexttrack: () => next(), previoustrack: () => prev(),
    seekto: (d) => seek(d.seekTime), seekforward: () => seek(audio.currentTime + 10), seekbackward: () => seek(audio.currentTime - 10)
  };
  for (const [action, fn] of Object.entries(h)) {
    try {
      if (isNative) NativeMedia?.setActionHandler({ action }, fn);
      else navigator.mediaSession?.setActionHandler(action, fn);
    } catch {}
  }
})();
