// Web Agent network layer: request queue, per-site rate limits, robots.txt, cache.
// Every request here is a real HTTP request; nothing is simulated.
// How pages are read:
//   native  - Android app, native HTTP client (any site, our own User-Agent)
//   proxy   - website + the user's own proxy (proxy/cloudflare-worker.js)
//   direct  - website without a proxy: only sites that allow cross-origin reading (CORS)
import { CapacitorHttp } from "@capacitor/core";
import { isNative } from "../platform.js";
import { db } from "../db.js";
import { parseRobots, isAllowed, crawlDelay } from "./robots.js";
import { webSettings } from "./settings.js";

export const UA = "Mozilla/5.0 (compatible; EmberWebAgent/3.2; +https://github.com/spirtiii/Ember)";
export const transport = () => (isNative ? "native" : webSettings().proxy ? "proxy" : "direct");
export const canReadAnySite = () => transport() !== "direct";
const abortErr = () => Object.assign(new Error("Отменено"), { name: "AbortError" });
const sleep = (ms, signal) => new Promise((res, rej) => {
  const t = setTimeout(res, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); rej(abortErr()); }, { once: true });
});

/* ---------- cache (IndexedDB store "web") ---------- */
const mem = new Map();
export async function cacheGet(k, ttl) {
  let e = mem.get(k);
  if (!e) { e = await db.get("web", k).catch(() => null); if (e) mem.set(k, e); }
  return e && Date.now() - e.t < ttl ? e.v : null;
}
export function cachePut(k, v) { const e = { k, t: Date.now(), v }; mem.set(k, e); db.put("web", e).catch(() => {}); }
export async function cacheStats() { const all = await db.all("web").catch(() => []); return { n: all.length, bytes: all.reduce((s, e) => s + JSON.stringify(e.v || "").length, 0) }; }
export async function cacheClear() { mem.clear(); await db.clear("web").catch(() => {}); }
export async function cachePrune(maxAge = 7 * 864e5) {
  const all = await db.all("web").catch(() => []);
  for (const e of all) if (Date.now() - e.t > maxAge) await db.del("web", e.k).catch(() => {});
}

/* ---------- request queue: per-host spacing + global concurrency ---------- */
const MAX_ACTIVE = 3;
const hostNext = new Map();
let active = 0;
const waiters = [];
export const queueState = () => ({ active, waiting: waiters.length });
async function acquire(host, gapMs, signal) {
  while (active >= MAX_ACTIVE) await new Promise((r) => waiters.push(r));
  active++;
  const now = Date.now(), at = Math.max(now, hostNext.get(host) || 0);
  hostNext.set(host, at + gapMs);
  try { if (at > now) await sleep(at - now, signal); } catch (e) { release(); throw e; }
}
function release() { active--; waiters.shift()?.(); }

/* ---------- transport ---------- */
const hdr = (h, k) => { if (!h) return ""; if (typeof h.get === "function") return h.get(k) || ""; for (const x in h) if (x.toLowerCase() === k) return String(h[x]); return ""; };
const MAX_TEXT = 4e6;

async function rawGet(url, { signal, timeout = 20000, headers = {}, accept = "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.5" } = {}) {
  if (signal?.aborted) throw abortErr();
  const mode = transport();
  if (mode === "native") {
    const r = await CapacitorHttp.get({ url, headers: { "User-Agent": UA, Accept: accept, ...headers }, responseType: "text", connectTimeout: timeout, readTimeout: timeout });
    if (signal?.aborted) throw abortErr();
    return { status: r.status, url: r.url || url, type: hdr(r.headers, "content-type"), text: typeof r.data === "string" ? r.data : JSON.stringify(r.data ?? "") };
  }
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), timeout);
  const onAbort = () => ctl.abort();
  signal?.addEventListener("abort", onAbort);
  try {
    let r;
    if (mode === "proxy") {
      const s = webSettings();
      r = await fetch(s.proxy.replace(/\/+$/, "") + "/?url=" + encodeURIComponent(url), {
        signal: ctl.signal, headers: { ...(s.proxyToken ? { "X-Ember-Token": s.proxyToken } : {}), ...(Object.keys(headers).length ? { "X-Ember-Headers": JSON.stringify(headers) } : {}), "X-Ember-Accept": accept }
      });
      if (r.headers.get("X-Ember-Proxy") === "denied") throw Object.assign(new Error(r.status === 401 ? "прокси отклонил запрос: проверь токен в настройках" : "прокси отклонил адрес"), { code: "proxy" });
      const len = +r.headers.get("content-length") || 0;
      if (len > MAX_TEXT) throw Object.assign(new Error("страница больше 4 МБ"), { code: "big" });
      return { status: +r.headers.get("X-Upstream-Status") || r.status, url: r.headers.get("X-Final-Url") || url, type: r.headers.get("content-type") || "", text: await r.text() };
    }
    r = await fetch(url, { signal: ctl.signal, credentials: "omit", referrerPolicy: "no-referrer", headers });
    const len = +r.headers.get("content-length") || 0;
    if (len > MAX_TEXT) throw Object.assign(new Error("страница больше 4 МБ"), { code: "big" });
    return { status: r.status, url: r.url || url, type: r.headers.get("content-type") || "", text: await r.text() };
  } catch (e) {
    if (signal?.aborted) throw abortErr();
    if (typeof e.code === "string") throw e;   // our own errors (DOMException has a numeric code)
    if (e.name === "AbortError") throw Object.assign(new Error("сайт не ответил за " + timeout / 1000 + " с"), { code: "timeout" });
    if (mode === "direct") throw Object.assign(new Error("сайт не разрешает чтение из браузера (CORS)"), { code: "cors" });
    throw Object.assign(new Error("прокси недоступен"), { code: "proxy" });
  } finally { clearTimeout(t); signal?.removeEventListener("abort", onAbort); }
}

/* ---------- robots.txt ---------- */
const ROBOTS_TTL = 24 * 3600e3;
// { groups } | { allowAll } | { unreachable, code, reason }
export async function getRobots(origin, signal) {
  const k = "robots:" + origin;
  const c = await cacheGet(k, ROBOTS_TTL);
  if (c) return { ...c, cached: true };
  let res;
  try {
    await acquire(new URL(origin).host, 1000, signal);
    let r;
    try { r = await rawGet(origin + "/robots.txt", { signal, timeout: 12000, accept: "text/plain,*/*" }); } finally { release(); }
    if (r.status >= 200 && r.status < 300) res = { groups: parseRobots(/<html/i.test(r.text.slice(0, 300)) ? "" : r.text) };
    else if (r.status >= 400 && r.status < 500) res = { allowAll: true };       // no robots.txt: everything allowed
    else res = { unreachable: true, code: "http", reason: "robots.txt ответил " + r.status };  // RFC 9309: treat as "disallow all"
  } catch (e) {
    if (e.name === "AbortError") throw e;
    res = { unreachable: true, code: e.code || "net", reason: e.code === "cors" ? "сайт не разрешает чтение из браузера (CORS)" : "robots.txt недоступен: " + e.message };
  }
  if (!res.unreachable || res.code === "http") cachePut(k, res);
  return res;
}

/* ---------- pages ---------- */
// Opens a web page if robots.txt allows it, waiting its turn for the site.
// Returns { status, url, type, text, delay } or { skip: code, reason }.
export async function fetchPage(url, { signal, gap = 1500 } = {}) {
  const u = new URL(url);
  const rb = await getRobots(u.origin, signal);
  if (rb.unreachable) return { skip: rb.code === "cors" ? "cors" : "robots", reason: rb.code === "cors" ? rb.reason : rb.reason + " → по правилам robots.txt страницу не открываю" };
  let delay = gap;
  if (rb.groups) {
    const a = isAllowed(rb.groups, u.pathname + u.search);
    if (!a.allowed) return { skip: "robots", reason: "запрещено в robots.txt (" + a.rule + ")" };
    delay = Math.max(delay, crawlDelay(rb.groups) * 1000);
  }
  await acquire(u.host, delay, signal);
  try {
    const r = await rawGet(url, { signal });
    return { ...r, delay };
  } catch (e) {
    if (e.name === "AbortError") throw e;
    return { skip: e.code || "net", reason: e.message };
  } finally { release(); }
}

// Search / data APIs (documented for programmatic use): same queue and spacing, no robots.txt.
export async function fetchApi(url, { signal, headers = {}, gap = 1000, timeout = 20000, accept = "application/json" } = {}) {
  const host = new URL(url).host;
  await acquire(host, gap, signal);
  try { return await rawGet(url, { signal, headers, timeout, accept }); } finally { release(); }
}
// Address that lets the website download a file through the user's own proxy (web version only).
export function viaProxy(url) {
  const s = webSettings();
  if (transport() !== "proxy") return url;
  return s.proxy.replace(/\/+$/, "") + "/?url=" + encodeURIComponent(url) + (s.proxyToken ? "&token=" + encodeURIComponent(s.proxyToken) : "");
}
export async function fetchJSON(url, opts = {}) {
  const r = await fetchApi(url, opts);
  if (r.status === 429) throw Object.assign(new Error("сервис ограничил частоту запросов (429)"), { code: "429" });
  if (r.status >= 400) throw Object.assign(new Error("HTTP " + r.status), { code: "http" });
  if (!String(r.text || "").trim()) throw Object.assign(new Error("сервис вернул пустой ответ"), { code: "empty" });
  try { return JSON.parse(r.text); } catch { throw Object.assign(new Error("ответ не в формате JSON"), { code: "format" }); }
}
