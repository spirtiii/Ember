// Network helpers. On Android requests go through the native HTTP client (no browser CORS limits);
// on the website some catalogs only work through JSONP.
import { CapacitorHttp } from "@capacitor/core";
import { isNative } from "./platform.js";

export async function getJSON(url, { timeout = 15000 } = {}) {
  if (!navigator.onLine) throw new Error("Нет интернета");
  if (isNative) {
    const r = await CapacitorHttp.get({ url, connectTimeout: timeout, readTimeout: timeout, responseType: "json" });
    if (r.status >= 400) throw new Error("HTTP " + r.status);
    return typeof r.data === "string" ? JSON.parse(r.data) : r.data;
  }
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return await r.json();
  } catch (e) {
    throw new Error(e.name === "AbortError" ? "Сервер долго не отвечает" : e.message === "Failed to fetch" ? "Сервер недоступен" : e.message);
  } finally { clearTimeout(t); }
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
