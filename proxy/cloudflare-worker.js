// Ember Web Agent proxy — deploy it on YOUR OWN Cloudflare account (free plan is enough).
// Why: a website may only read other sites that allow it (CORS). The Android app does not need this.
// The proxy only forwards GET requests from the agent. It does not change what the agent may do:
// robots.txt, pauses between requests and licence checks are done by the agent itself.
//
// Deploy: Cloudflare dashboard → Workers & Pages → Create → Worker → paste this file → Deploy.
// Optional: Settings → Variables → add secret TOKEN, and enter the same token in Ember → Settings → Web Agent.
// Optional: ALLOW_ORIGIN variable (e.g. https://spirtiii.github.io) to accept requests only from your site.

const UA = "Mozilla/5.0 (compatible; EmberWebAgent/3.1; +https://github.com/spirtiii/Ember)";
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

export default {
  async fetch(req, env) {
    const h = cors(env, req);
    if (req.method === "OPTIONS") return new Response(null, { headers: h });
    if (req.method !== "GET") return deny(h, 405, "only GET");
    const self = new URL(req.url);
    const token = req.headers.get("X-Ember-Token") || self.searchParams.get("token") || "";
    if (env.TOKEN && token !== env.TOKEN) return deny(h, 401, "wrong token");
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
