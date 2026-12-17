// LEVEL 1 — Search Engine Discovery.
// Each engine is a module: { id, name, kind: "web" | "music", unavailable() -> reason | "", search(query, want, signal) }
// and returns { results: [{ url, title, snippet }], files: [candidates] }. Every request is real and cached for 6 hours.
import { fetchPage, fetchJSON, cacheGet, cachePut, canReadAnySite } from "./fetcher.js";
import { webSettings } from "./settings.js";
import { jamendoApi, audiusApi, archiveApi, commonsApi, ccmixterApi, openverseApi } from "./apis.js";
import { primaryArtist } from "../agent/match.js";

const ENGINE_TTL = 6 * 3600e3;
const text = (el) => (el?.textContent || "").replace(/\s+/g, " ").trim();
const NO_CORS = "в браузере без прокси недоступен (сервис не разрешает запросы с сайтов): работает в Android-приложении или через свой прокси";

/* ---------- query variants ---------- */
export function buildQueries(want) {
  const a = primaryArtist(want.artist), t = want.title;
  const q = [`"${a}" "${t}"`, `${a} ${t} mp3 download`];
  if (webSettings().wide) q.push(`${a} ${t} creative commons`, `${a} ${t} free download`);
  return q;
}

/* ---------- web search engines ---------- */
const duckduckgo = {
  id: "ddg", name: "DuckDuckGo", kind: "web",
  unavailable: () => (canReadAnySite() ? "" : NO_CORS),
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
    const key = webSettings().marginaliaKey || "public";
    const d = await fetchJSON(`https://api.marginalia.nu/${encodeURIComponent(key)}/search/${encodeURIComponent(q)}?count=20`, { signal, gap: 2000 });
    return { results: (d.results || []).map((r) => ({ url: r.url, title: r.title || "", snippet: r.description || "" })) };
  }
};

const google = {
  id: "google", name: "Google Programmable Search", kind: "web",
  unavailable: () => (webSettings().googleKey && webSettings().googleCx ? "" : "нужен ключ API и ID поисковой системы (Настройки → Веб-агент)"),
  async search(q, want, signal) {
    const s = webSettings();
    const d = await fetchJSON("https://www.googleapis.com/customsearch/v1?" + new URLSearchParams({ key: s.googleKey, cx: s.googleCx, q, num: "10" }), { signal });
    return { results: (d.items || []).map((r) => ({ url: r.link, title: r.title || "", snippet: r.snippet || "" })) };
  }
};

const brave = {
  id: "brave", name: "Brave Search API", kind: "web",
  unavailable: () => (!webSettings().braveKey ? "нужен ключ API (Настройки → Веб-агент)" : canReadAnySite() ? "" : NO_CORS),
  async search(q, want, signal) {
    const d = await fetchJSON("https://api.search.brave.com/res/v1/web/search?" + new URLSearchParams({ q, count: "20" }), { signal, gap: 1100, headers: { "X-Subscription-Token": webSettings().braveKey } });
    return { results: (d.web?.results || []).map((r) => ({ url: r.url, title: r.title || "", snippet: (r.description || "").replace(/<[^>]+>/g, "") })) };
  }
};

const mojeek = {
  id: "mojeek", name: "Mojeek API", kind: "web",
  unavailable: () => (webSettings().mojeekKey ? "" : "нужен ключ API (Настройки → Веб-агент)"),
  async search(q, want, signal) {
    const d = await fetchJSON("https://www.mojeek.com/search?" + new URLSearchParams({ q, fmt: "json", t: "20", api_key: webSettings().mojeekKey }), { signal, gap: 1500 });
    return { results: (d.response?.results || []).map((r) => ({ url: r.url, title: r.title || "", snippet: r.desc || "" })) };
  }
};

/* ---------- open music archives with search APIs ---------- */
const music = (id, name, api, fn, extra = {}) => ({ id, name, kind: "music", once: true, unavailable: () => (api.ok() ? "" : api.why || "нужен ключ API"), search: fn, ...extra });
const openverse = music("openverse", "Openverse (свободные записи со всего интернета)", openverseApi, async (q, want, signal) => ({ files: await openverseApi.search(want, signal, webSettings().openverseToken) }));
const jamendo = music("jamendo", "Jamendo", jamendoApi, async (q, want, signal) => ({ files: await jamendoApi.search(want, signal) }));
const audius = music("audius", "Audius", audiusApi, async (q, want, signal) => ({ files: await audiusApi.search(want, signal) }));
// Archive returns item pages: they go into the URL queue and are read by the archive.org site plugin.
const archive = music("archive", "Internet Archive", archiveApi, async (q, want, signal) => ({
  results: (await archiveApi.searchIds(want, signal)).map((id) => ({ url: "https://archive.org/details/" + id, title: id, snippet: "запись в Internet Archive" }))
}));
const commons = music("commons", "Wikimedia Commons", commonsApi, async (q, want, signal) => ({ files: await commonsApi.search(want, signal) }));
const ccmixter = music("ccmixter", "ccMixter", ccmixterApi, async (q, want, signal) => ({ files: await ccmixterApi.search(want, signal) }));

export const ENGINES = [duckduckgo, google, brave, mojeek, marginalia, ddgInstant, openverse, archive, jamendo, audius, commons, ccmixter];

// Runs one engine for one query, with cache. Returns { results, files, cached }.
export async function runEngine(e, q, want, signal) {
  const k = "eng:" + e.id + ":" + (e.once ? `${primaryArtist(want.artist)}|${want.title}` : q).toLowerCase();
  const c = await cacheGet(k, ENGINE_TTL);
  if (c) return { ...c, cached: true };
  const r = await e.search(q, want, signal);
  const out = { results: (r.results || []).slice(0, 30), files: (r.files || []).slice(0, 30) };
  cachePut(k, out);
  return out;
}
