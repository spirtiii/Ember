// Network helpers. On Android requests go through the native HTTP client (no browser CORS limits);
// on the website some catalogs only work through JSONP.
import { CapacitorHttp } from "@capacitor/core";
import { isNative } from "./platform.js";

const abortErr = () => Object.assign(new Error("Отменено"), { name: "AbortError" });

export async function getJSON(url, { timeout = 15000, signal } = {}) {
  if (!navigator.onLine) throw new Error("Нет интернета");
  if (signal?.aborted) throw abortErr();
  if (isNative) {
    const r = await CapacitorHttp.get({ url, connectTimeout: timeout, readTimeout: timeout, responseType: "json" });
    if (signal?.aborted) throw abortErr();
    if (r.status >= 400) throw new Error("HTTP " + r.status);
    return typeof r.data === "string" ? JSON.parse(r.data) : r.data;
  }
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeout);
  const onAbort = () => ctl.abort();
  signal?.addEventListener("abort", onAbort);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return await r.json();
  } catch (e) {
    if (signal?.aborted) throw abortErr();
    throw new Error(e.name === "AbortError" ? "Сервер долго не отвечает" : e.message === "Failed to fetch" || e.message === "Load failed" ? "Сервер недоступен" : e.message);
  } finally { clearTimeout(t); signal?.removeEventListener("abort", onAbort); }
}

let jp = 0;
export function getJSONP(url, { param = "callback", timeout = 15000 } = {}) {
  if (!navigator.onLine) return Promise.reject(new Error("Нет интернета"));
  return new Promise((res, rej) => {
    const name = "__ember_jsonp" + ++jp, s = document.createElement("script");
    const done = () => { delete window[name]; s.remove(); clearTimeout(t); };
    const t = setTimeout(() => { done(); rej(new Error("Сервер долго не отвечает")); }, timeout);
    window[name] = (d) => { done(); res(d); };
    s.onerror = () => { done(); rej(new Error("Сервер недоступен")); };
    s.src = url + (url.includes("?") ? "&" : "?") + param + "=" + name;
    document.head.appendChild(s);
  });
}

/* ---------- audio file checks ---------- */
export const MIME = { mp3: "audio/mpeg", aac: "audio/aac", ogg: "audio/ogg", flac: "audio/flac", wav: "audio/wav", m4a: "audio/mp4" };

// What kind of audio file starts with these bytes (null if it is not audio, e.g. an HTML error page).
export function sniff(b) {
  if (!b || b.length < 12) return null;
  const s = (o, n) => String.fromCharCode(...b.subarray(o, o + n));
  if (s(0, 3) === "ID3") return "mp3";
  if (s(0, 4) === "OggS") return "ogg";
  if (s(0, 4) === "fLaC") return "flac";
  if (s(0, 4) === "RIFF" && s(8, 4) === "WAVE") return "wav";
  if (s(4, 4) === "ftyp") return "m4a";
  if (b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return "aac";
  if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0) return "mp3";
  return null;
}

const b64bytes = (s) => { const bin = atob(s); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; };
const hdr = (h, k) => { if (!h) return ""; for (const x in h) if (x.toLowerCase() === k) return String(h[x]); return ""; };

// Asks the server for the first bytes of the file: is it there, is it really audio, how big is it.
export async function probe(url, { signal, timeout = 20000 } = {}) {
  if (!navigator.onLine) throw new Error("Нет интернета");
  if (isNative) {
    const r = await CapacitorHttp.request({ url, method: "GET", headers: { Range: "bytes=0-63" }, responseType: "arraybuffer", connectTimeout: timeout, readTimeout: timeout });
    if (signal?.aborted) throw abortErr();
    if (r.status >= 400) return { ok: false, status: r.status };
    const range = hdr(r.headers, "content-range").match(/\/(\d+)$/);
    const size = range ? +range[1] : r.status === 200 ? +hdr(r.headers, "content-length") || 0 : 0;
    let bytes = null;
    try { bytes = typeof r.data === "string" ? b64bytes(r.data) : new Uint8Array(r.data); } catch {}
    const kind = sniff(bytes);
    return { ok: !!kind, status: r.status, size, kind, mime: hdr(r.headers, "content-type").split(";")[0] };
  }
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeout);
  const onAbort = () => ctl.abort();
  signal?.addEventListener("abort", onAbort);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    if (!r.ok) { ctl.abort(); return { ok: false, status: r.status }; }
    const size = +r.headers.get("content-length") || 0;
    const reader = r.body.getReader(), parts = [];
    let got = 0;
    while (got < 64) { const { done, value } = await reader.read(); if (done) break; parts.push(value); got += value.length; }
    reader.cancel().catch(() => {}); ctl.abort();
    const head = new Uint8Array(got); let o = 0; for (const p of parts) { head.set(p, o); o += p.length; }
    const kind = sniff(head);
    return { ok: !!kind, status: r.status, size, kind, mime: (r.headers.get("content-type") || "").split(";")[0] };
  } catch (e) {
    if (signal?.aborted) throw abortErr();
    throw new Error(e.name === "AbortError" ? "Сервер долго не отвечает" : e.message === "Failed to fetch" || e.message === "Load failed" ? "Браузер не может открыть этот файл (сервер не разрешает CORS)" : e.message);
  } finally { clearTimeout(t); signal?.removeEventListener("abort", onAbort); }
}

// Picture as a Blob (for covers kept on the device).
export async function getImage(url) {
  if (typeof url !== "string" || !url || url.startsWith("data:") || url.startsWith("blob:")) return null;
  try {
    if (isNative) {
      const r = await CapacitorHttp.get({ url, responseType: "blob", connectTimeout: 15000, readTimeout: 15000 });
      if (r.status >= 400 || typeof r.data !== "string") return null;
      const type = hdr(r.headers, "content-type").split(";")[0] || "image/jpeg";
      if (!type.startsWith("image/")) return null;
      return new Blob([b64bytes(r.data)], { type });
    }
    const r = await fetch(url);
    if (!r.ok) return null;
    const b = await r.blob();
    return b.type.startsWith("image/") && b.size < 4e6 ? b : null;
  } catch { return null; }
}
