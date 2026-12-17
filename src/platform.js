// Native (Android, Capacitor) vs web (site / iPhone home screen).
import { Capacitor, registerPlugin } from "@capacitor/core";
import { Filesystem, Directory } from "@capacitor/filesystem";
import { sniff, MIME } from "./net.js";

export const isNative = Capacitor.isNativePlatform();
export const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

// Lock-screen controls + keep playing in background on Android.
export const NativeMedia = isNative ? registerPlugin("MediaSession") : null;
// Audio focus + "headphones unplugged" (our own plugin, android-native/AudioFocusPlugin.java).
export const AudioFocus = isNative && Capacitor.isPluginAvailable("AudioFocus") ? registerPlugin("AudioFocus") : null;

const abortErr = () => Object.assign(new Error("Отменено"), { name: "AbortError" });

// Saves a remote audio file on the device.
// Native: a real file in app storage (no CORS limits). Web: a Blob that goes into IndexedDB.
// Throws if the server sends something that is not audio (an error page, for example).
export async function downloadAudio(url, name, { onProgress, signal, kind } = {}) {
  if (signal?.aborted) throw abortErr();
  if (isNative) {
    const path = "music/" + name;
    // the native downloader does not create folders itself
    try { await Filesystem.mkdir({ path: "music", directory: Directory.Data, recursive: true }); } catch {}
    let h;
    try {
      h = await Filesystem.addListener("progress", (p) => { if (!p.url || p.url === url) onProgress?.(p.bytes, p.contentLength || 0); });
    } catch {}
    try {
      await Filesystem.downloadFile({ url, path, directory: Directory.Data, recursive: true, progress: true });
    } finally { h?.remove?.(); }
    if (signal?.aborted) { await deleteFile(path); throw abortErr(); }
    let size = 0;
    try { size = (await Filesystem.stat({ path, directory: Directory.Data })).size || 0; } catch {}
    if (size < 16384) { await deleteFile(path); throw new Error("сервер вернул не аудиофайл"); }
    return { file: path, size };
  }
  const r = await fetch(url, { signal });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const total = +r.headers.get("content-length") || 0;
  const reader = r.body.getReader(), parts = [];
  let got = 0, found = null;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); got += value.length;
    if (!found && got >= 64) {
      const head = new Uint8Array(64); let o = 0;
      for (const p of parts) { head.set(p.subarray(0, 64 - o), o); o += Math.min(p.length, 64 - o); if (o >= 64) break; }
      found = sniff(head);
      if (!found) { reader.cancel().catch(() => {}); throw new Error("сервер вернул не аудиофайл"); }
    }
    onProgress?.(got, total);
  }
  if (!found) throw new Error("файл пустой");
  // servers often send a wrong Content-Type (Jamendo says text/html): use the real one
  const audio = new Blob(parts, { type: MIME[found] || MIME[kind] || "audio/mpeg" });
  return { audio, size: audio.size, kind: found };
}

export async function fileUrl(path) {
  const { uri } = await Filesystem.getUri({ path, directory: Directory.Data });
  return Capacitor.convertFileSrc(uri);
}

export async function deleteFile(path) {
  try { await Filesystem.deleteFile({ path, directory: Directory.Data }); } catch {}
}

export async function fileExists(path) {
  try { return ((await Filesystem.stat({ path, directory: Directory.Data })).size || 0) > 0; } catch { return false; }
}

// Real length of a saved file (also proves the device can decode it). 0 if it cannot be read.
export function audioDuration(src) {
  return new Promise((res) => {
    const a = new Audio(), u = src instanceof Blob ? URL.createObjectURL(src) : src;
    let fin = false;
    const done = (v) => { if (fin) return; fin = true; if (src instanceof Blob) URL.revokeObjectURL(u); a.removeAttribute("src"); res(v); };
    a.preload = "metadata";
    a.onloadedmetadata = () => done(isFinite(a.duration) ? a.duration : 0);
    a.onerror = () => done(0);
    setTimeout(() => done(0), 10000);
    a.src = u;
  });
}

export function blobToDataURL(b) {
  return new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => res(""); r.readAsDataURL(b); });
}
