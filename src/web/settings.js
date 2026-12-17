// Web Agent settings (stored on this device only).
const KEY = "ember.web";
const DEFAULTS = {
  maxPages: 30,          // pages opened per search
  maxSeconds: 150,       // time budget per search
  stopEarly: true,       // stop navigating once an exact, allowed file is found
  wide: false,           // 3 query variants instead of 2
  proxy: "",             // own proxy (proxy/cloudflare-worker.js) so the website can read any page
  proxyToken: "",
  braveKey: "", googleKey: "", googleCx: "", mojeekKey: "", openverseToken: "",
  marginaliaKey: "public"
};
let cur = null;
export function webSettings() {
  if (!cur) { try { cur = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || "{}") }; } catch { cur = { ...DEFAULTS }; } }
  return cur;
}
export function setWebSettings(patch) {
  cur = { ...webSettings(), ...patch };
  try { localStorage.setItem(KEY, JSON.stringify(cur)); } catch {}
  return cur;
}
