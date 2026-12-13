// Native (Android, Capacitor) vs web (site / iPhone home screen).
import { Capacitor, registerPlugin } from "@capacitor/core";
import { Filesystem, Directory } from "@capacitor/filesystem";

export const isNative = Capacitor.isNativePlatform();
export const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

// Lock-screen controls + keep playing in background on Android.
export const NativeMedia = isNative ? registerPlugin("MediaSession") : null;

// Saves a remote audio file. Native: real file in app storage (no CORS limits). Web: Blob for IndexedDB.
export async function downloadAudio(url, name, onProgress) {
  if (isNative) {
    const path = "music/" + name;
    let h;
    try { h = await Filesystem.addListener("progress", (p) => onProgress?.(p.bytes / (p.contentLength || 1))); } catch {}
    try {
      await Filesystem.downloadFile({ url, path, directory: Directory.Data, recursive: true, progress: true });
    } finally { h?.remove?.(); }
    let size = 0;
    try { size = (await Filesystem.stat({ path, directory: Directory.Data })).size || 0; } catch {}
    return { file: path, size };
  }
  const r = await fetch(url);
  if (!r.ok) throw new Error("HTTP " + r.status);
  const total = +r.headers.get("content-length") || 0;
  if (!r.body || !total) return { audio: await r.blob() };
  const reader = r.body.getReader(), parts = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); got += value.length; onProgress?.(got / total);
  }
  return { audio: new Blob(parts, { type: r.headers.get("content-type") || "audio/mpeg" }) };
}

export async function fileUrl(path) {
  const { uri } = await Filesystem.getUri({ path, directory: Directory.Data });
  return Capacitor.convertFileSrc(uri);
}

export async function deleteFile(path) {
  try { await Filesystem.deleteFile({ path, directory: Directory.Data }); } catch {}
}
