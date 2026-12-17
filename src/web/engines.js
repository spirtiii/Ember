// LEVEL 1 — Search Engine Discovery.
// Each engine is a module: { id, name, kind: "web" | "music", unavailable() -> reason | "", search(query, want, signal) }
// and returns { results: [{ url, title, snippet }], files: [candidates] }. Every request is real and cached for 6 hours.
import { fetchPage, fetchJSON, cacheGet, cachePut, canReadAnySite, transport } from "./fetcher.js";
import { webSettings } from "./settings.js";
import { jamendoApi, audiusApi, archiveApi, commonsApi, ccmixterApi, openverseApi } from "./apis.js";
import { primaryArtist } from "../agent/match.js";

const ENGINE_TTL = 6 * 3600e3;
const text = (el) => (el?.textContent || "").replace(/\s+/g, " ").trim();
const NO_CORS = "в браузере без прокси недоступен (сервис не разрешает запросы с сайтов): работает в Android-приложении или через свой прокси";

/* ---------- web search engines ---------- */
const duckduckgo = {
  id: "ddg", name: "DuckDuckGo", kind: "web",
  // on Android it asks DuckDuckGo from the phone; through the proxy the server-side search does it instead
  unavailable: () => (transport() === "proxy" ? "выполняется сервером поиска Ember" : canReadAnySite() ? "" : NO_CORS),
  async search(q, want, signal) {
    // html.duckduckgo.com allows robots in its robots.txt; fetchPage checks it and keeps 1.5 s+ between requests.
    const r = await fetchPage("https://html.duckduckgo.com/html/?" + new URLSearchParams({ q, kl: "wt-wt" }), { signal, gap: 3000 });
    if (r.skip) throw Object.assign(new Error(r.reason), { code: r.skip });
    if (r.status >= 400) throw new Error("DuckDuckGo ответил " + r.status);
    const doc = new DOMParser().parseFromString(r.text, "text/html");
    if (r.status === 202 || doc.querySelector("[class*=anomaly-modal], #challenge-form") || /anomaly|captcha/i.test(doc.title))
      throw Object.assign(new Error("DuckDuckGo попросил подтвердить, что запрос делает человек: пропускаю"), { code: "wall" });
    const results = [];
    for (const res of doc.querySelectorAll(".result")) {
      if (res.classList.contains("result--ad")) continue;
      const a = res.querySelector("a.result__a"); if (!a) continue;
      let url = a.getAttribute("href") || "";
      try { const u = new URL(url, "https://duckduckgo.com"); url = u.searchParams.get("uddg") || u.href; } catch { continue; }
      if (!/^https?:/.test(url)) continue;
      results.push({ url, title: text(a), snippet: text(res.querySelector(".result__snippet")) });
    }
    return { results };
  }
};

const ddgInstant = {
  id: "ddgia", name: "DuckDuckGo Instant Answer", kind: "web", once: true,
  unavailable: () => "",
  async search(q, want, signal) {
    const d = await fetchJSON("https://api.duckduckgo.com/?" + new URLSearchParams({ q: `${primaryArtist(want.artist)} ${want.title}`, format: "json", no_html: "1", no_redirect: "1", t: "ember" }), { signal });
    const results = [];
    if (d.AbstractURL) results.push({ url: d.AbstractURL, title: d.Heading || "", snippet: d.AbstractText || "" });
    for (const r of d.Results || []) if (r.FirstURL) results.push({ url: r.FirstURL, title: r.Text || "", snippet: "официальный сайт" });
    const walk = (arr) => { for (const x of arr || []) { if (x.Topics) walk(x.Topics); else if (x.FirstURL) results.push({ url: x.FirstURL, title: x.Text || "", snippet: "" }); } };
    walk(d.RelatedTopics);
    return { results: results.filter((r) => !/duckduckgo\.com\/c\//.test(r.url)).slice(0, 10) };
  }
};

const marginalia = {
  id: "marginalia", name: "Marginalia Search", kind: "web",
  unavailable: () => "",
  async search(q, want, signal) {
    const key = "public";   // Marginalia's documented shared key
    const d = await fetchJSON(`https://api.marginalia.nu/${encodeURIComponent(key)}/search/${encodeURIComponent(q)}?count=20`, { signal, gap: 2000 });
    return { results: (d.results || []).map((r) => ({ url: r.url, title: r.title || "", snippet: r.description || "" })) };
  }
};

// Ember's own server-side search layer (proxy/cloudflare-worker.js, /search): web search APIs with keys
// kept on the server, cached there for 6 hours. The app never holds those keys.
const server = {
  id: "server", name: "Сервер поиска Ember (Brave, Google, DuckDuckGo)", kind: "web",
  unavailable: () => (webSettings().proxy ? "" : "не подключён: разверни proxy/cloudflare-worker.js и укажи его адрес в Настройках → Веб-агент"),
  async search(q, want, signal) {
    const s = webSettings();
    let r;
    try { r = await fetch(s.proxy.replace(/\/+$/, "") + "/search?q=" + encodeURIComponent(q), { signal, credentials: "omit", headers: s.proxyToken ? { "X-Ember-Token": s.proxyToken } : {} }); }
    catch (e) { if (signal?.aborted) throw e; throw Object.assign(new Error("сервер поиска недоступен"), { code: "proxy" }); }
    if (r.status === 401) throw Object.assign(new Error("сервер отклонил токен (Настройки → Веб-агент)"), { code: "proxy" });
    if (r.status === 404) throw Object.assign(new Error("на сервере старая версия воркера без /search: обнови proxy/cloudflare-worker.js"), { code: "proxy" });
    if (!r.ok) throw Object.assign(new Error("сервер поиска ответил " + r.status), { code: "http" });
    const d = await r.json();
    const bad = (d.engines || []).filter((e) => !e.ok).map((e) => e.name + ": " + e.error);
    if (!(d.engines || []).some((e) => e.ok)) throw Object.assign(new Error(bad.join("; ") || "ни один поисковик сервера не ответил"), { code: "wall" });
    return { results: (d.results || []).map((x) => ({ url: x.url, title: x.title, snippet: x.snippet, via: x.engine })), note: bad.join("; ") };
  }
};

/* ---------- open music archives with search APIs ---------- */
const music = (id, name, api, fn, extra = {}) => ({ id, name, kind: "music", once: true, unavailable: () => (api.ok() ? "" : api.why || "нужен ключ API"), search: fn, ...extra });
const openverse = music("openverse", "Openverse (свободные записи со всего интернета)", openverseApi, async (q, want, signal) => ({ files: await openverseApi.search(want, signal) }));
const jamendo = music("jamendo", "Jamendo", jamendoApi, async (q, want, signal) => ({ files: await jamendoApi.search(want, signal) }));
const audius = music("audius", "Audius", audiusApi, async (q, want, signal) => ({ files: await audiusApi.search(want, signal) }));
// Archive returns item pages: they go into the URL queue and are read by the archive.org site plugin.
const archive = music("archive", "Internet Archive", archiveApi, async (q, want, signal) => ({
  results: (await archiveApi.searchIds(want, signal)).map((id) => ({ url: "https://archive.org/details/" + id, title: id, snippet: "запись в Internet Archive" }))
}));
const commons = music("commons", "Wikimedia Commons", commonsApi, async (q, want, signal) => ({ files: await commonsApi.search(want, signal) }));
const ccmixter = music("ccmixter", "ccMixter", ccmixterApi, async (q, want, signal) => ({ files: await ccmixterApi.search(want, signal) }));

export const ENGINES = [server, duckduckgo, marginalia, ddgInstant, openverse, archive, jamendo, audius, commons, ccmixter];

// Runs one engine for one query, with cache. Returns { results, files, cached }.
export async function runEngine(e, q, want, signal) {
  const k = "eng:" + e.id + ":" + (e.once ? `${primaryArtist(want.artist)}|${want.title}` : q).toLowerCase();
  const c = await cacheGet(k, ENGINE_TTL);
  if (c) return { ...c, cached: true };
  const r = await e.search(q, want, signal);
  const out = { results: (r.results || []).slice(0, 40), files: (r.files || []).slice(0, 30), note: r.note || "" };
  cachePut(k, out);
  return out;
}
