// Ember Web Agent proxy — deploy it on YOUR OWN Cloudflare account (free plan is enough).
// Why: a website may only read other sites that allow it (CORS). The Android app does not need this.
// The proxy only forwards GET requests from the agent. It does not change what the agent may do:
// robots.txt, pauses between requests and licence checks are done by the agent itself.
//
// It is also Ember's server-side search layer: GET /search?q=... asks web search APIs with keys kept
// here as secrets (never in the app), caches answers for 6 hours and returns one merged list.
//   BRAVE_API_KEY            — Brave Search API (free plan: https://api-dashboard.search.brave.com)
//   GOOGLE_API_KEY + GOOGLE_CX — Google Programmable Search Engine (100 free queries a day)
//   DuckDuckGo HTML is always tried too (its robots.txt allows it); it may answer with a captcha.
// GET /caps tells the app which engines are configured.
//
// Deploy: Cloudflare dashboard → Workers & Pages → Create → Worker → paste this file → Deploy.
// Optional: Settings → Variables → add secret TOKEN, and enter the same token in Ember → Settings → Web Agent.
// Optional: ALLOW_ORIGIN variable (e.g. https://spirtiii.github.io) to accept requests only from your site.

const UA = "Mozilla/5.0 (compatible; EmberWebAgent/3.2; +https://github.com/spirtiii/Ember)";
const MAX = 50 * 1024 * 1024;   // audio files up to 50 MB
const PASS = ["content-type", "content-length", "content-range", "accept-ranges", "last-modified", "etag"];

function cors(env, req) {
  const origin = req.headers.get("Origin") || "*";
  const allow = env.ALLOW_ORIGIN ? (env.ALLOW_ORIGIN.split(",").map((s) => s.trim()).includes(origin) ? origin : "null") : "*";
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "X-Ember-Token, X-Ember-Headers, X-Ember-Accept, Range",
    "Access-Control-Expose-Headers": "X-Upstream-Status, X-Final-Url, X-Ember-Proxy, Content-Length, Content-Range, Content-Type",
    "Access-Control-Max-Age": "86400", "Vary": "Origin"
  };
}
const deny = (h, status, msg) => new Response(msg, { status, headers: { ...h, "X-Ember-Proxy": "denied", "Content-Type": "text/plain; charset=utf-8" } });

// Private and local addresses are never fetched.
function privateHost(host) {
  host = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".localhost")) return true;
  if (/^(10|127|0)\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)) return true;
  if (host.includes(":") && (/^(::1?|fc|fd|fe80)/.test(host))) return true;
  return false;
}

/* ---------- server-side search ---------- */
const json = (h, d, status = 200) => new Response(JSON.stringify(d), { status, headers: { ...h, "Content-Type": "application/json; charset=utf-8", "X-Ember-Proxy": "ok" } });
const SEARCH_TTL = 6 * 3600;
let lastCall = {};
async function spaced(id, ms) { const w = (lastCall[id] || 0) + ms - Date.now(); if (w > 0) await new Promise((r) => setTimeout(r, w)); lastCall[id] = Date.now(); }
const strip = (s) => String(s || "").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/\s+/g, " ").trim();

const ENGINES = {
  brave: { name: "Brave Search", on: (env) => !!env.BRAVE_API_KEY, async run(q, env) {
    await spaced("brave", 1100);
    const r = await fetch("https://api.search.brave.com/res/v1/web/search?" + new URLSearchParams({ q, count: "20" }), { headers: { "X-Subscription-Token": env.BRAVE_API_KEY, Accept: "application/json" } });
    if (!r.ok) throw new Error("Brave ответил " + r.status);
    const d = await r.json();
    return (d.web?.results || []).map((x) => ({ url: x.url, title: strip(x.title), snippet: strip(x.description) }));
  } },
  google: { name: "Google Programmable Search", on: (env) => !!(env.GOOGLE_API_KEY && env.GOOGLE_CX), async run(q, env) {
    const r = await fetch("https://www.googleapis.com/customsearch/v1?" + new URLSearchParams({ key: env.GOOGLE_API_KEY, cx: env.GOOGLE_CX, q, num: "10" }));
    if (!r.ok) throw new Error("Google ответил " + r.status);
    const d = await r.json();
    return (d.items || []).map((x) => ({ url: x.link, title: x.title || "", snippet: x.snippet || "" }));
  } },
  ddg: { name: "DuckDuckGo", on: () => true, async run(q) {
    await spaced("ddg", 3000);
    const r = await fetch("https://html.duckduckgo.com/html/?" + new URLSearchParams({ q, kl: "wt-wt" }), { headers: { "User-Agent": UA, Accept: "text/html" } });
    const html = await r.text();
    if (r.status === 202 || /anomaly-modal/.test(html)) throw new Error("DuckDuckGo попросил капчу: пропускаю");
    if (!r.ok) throw new Error("DuckDuckGo ответил " + r.status);
    const out = [];
    for (const m of html.matchAll(/<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:class="result__snippet"[^>]*>([\s\S]*?)<\/a>)?/g)) {
      let url = m[1].replace(/&amp;/g, "&");
      try { const u = new URL(url, "https://duckduckgo.com"); url = u.searchParams.get("uddg") || u.href; } catch { continue; }
      if (/^https?:/.test(url) && !/duckduckgo\.com\/y\.js/.test(url)) out.push({ url, title: strip(m[2]), snippet: strip(m[3]) });
    }
    return out;
  } }
};

async function search(q, env, ctx, h) {
  const cache = caches.default, key = new Request("https://ember-search.cache/?q=" + encodeURIComponent(q.toLowerCase()));
  const hit = await cache.match(key);
  if (hit) { const d = await hit.json(); d.cached = true; return json(h, d); }
  const engines = [], seen = new Set(), results = [];
  await Promise.all(Object.entries(ENGINES).map(async ([id, e]) => {
    const rec = { id, name: e.name, ok: false, n: 0, error: "" };
    engines.push(rec);
    if (!e.on(env)) { rec.error = "ключ не задан на сервере"; return; }
    try {
      const list = await e.run(q, env);
      rec.ok = true; rec.n = list.length;
      list.forEach((x, i) => { const k = x.url.replace(/#.*$/, ""); if (!seen.has(k)) { seen.add(k); results.push({ ...x, engine: e.name, rank: i }); } });
    } catch (err) { rec.error = err.message; }
  }));
  const d = { q, engines, results, t: Date.now() };
  if (engines.some((e) => e.ok)) ctx?.waitUntil?.(cache.put(key, new Response(JSON.stringify(d), { headers: { "Cache-Control": "max-age=" + SEARCH_TTL } })));
  return json(h, d);
}

export default {
  async fetch(req, env, ctx) {
    const h = cors(env, req);
    if (req.method === "OPTIONS") return new Response(null, { headers: h });
    if (req.method !== "GET") return deny(h, 405, "only GET");
    const self = new URL(req.url);
    const token = req.headers.get("X-Ember-Token") || self.searchParams.get("token") || "";
    if (env.TOKEN && token !== env.TOKEN) return deny(h, 401, "wrong token");
    if (self.pathname === "/caps") return json(h, { search: Object.entries(ENGINES).map(([id, e]) => ({ id, name: e.name, on: e.on(env) })) });
    if (self.pathname === "/search") {
      const q = (self.searchParams.get("q") || "").trim().slice(0, 300);
      if (!q) return deny(h, 400, "q= is required");
      return search(q, env, ctx, h);
    }
    let target;
    try { target = new URL(self.searchParams.get("url") || ""); } catch { return deny(h, 400, "url= is required"); }
    if (!/^https?:$/.test(target.protocol) || privateHost(target.hostname)) return deny(h, 400, "only public http(s) addresses");

    const headers = { "User-Agent": UA, "Accept": req.headers.get("X-Ember-Accept") || "*/*" };
    const range = req.headers.get("Range");
    if (range) headers.Range = range;
    try {
      const extra = JSON.parse(req.headers.get("X-Ember-Headers") || "{}");
      for (const [k, v] of Object.entries(extra)) if (/^(authorization|x-subscription-token|accept-language|range)$/i.test(k)) headers[k] = String(v);
    } catch {}

    let r;
    try { r = await fetch(target.href, { headers, redirect: "follow", cf: { cacheTtl: 0 } }); }
    catch (e) { return new Response("upstream unreachable: " + e.message, { status: 502, headers: { ...h, "X-Ember-Proxy": "error" } }); }
    const len = +r.headers.get("content-length") || 0;
    if (len > MAX) return new Response("too large", { status: 413, headers: { ...h, "X-Ember-Proxy": "error", "X-Upstream-Status": String(r.status) } });
    const out = new Headers(h);
    for (const k of PASS) { const v = r.headers.get(k); if (v) out.set(k, v); }
    if (r.headers.get("content-encoding")) out.delete("content-length");   // the body is passed on decompressed
    out.set("X-Upstream-Status", String(r.status));
    out.set("X-Final-Url", r.url || target.href);
    out.set("X-Ember-Proxy", "ok");
    out.set("Cache-Control", "no-store");
    return new Response(r.body, { status: r.status, headers: out });
  }
};
