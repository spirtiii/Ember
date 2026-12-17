// LEVEL 3 — Content Analysis of an ordinary web page.
// Reads what the page itself declares: Open Graph / music meta tags, schema.org JSON-LD
// (MusicRecording, AudioObject), <audio> players, links to audio files, and its licence.
import { norm } from "../agent/match.js";

const AUDIO_EXT = /\.(mp3|ogg|oga|opus|flac|wav|m4a|aac)(\?|#|$)/i;
// An address of an audio file — but not a page named after an artist like "nyan.mp3" (…/artist/nyan.mp3).
export function isAudioUrl(url, want) {
  let seg = "";
  try { const u = new URL(url); seg = decodeURIComponent(u.pathname.split("/").pop() || ""); } catch { return AUDIO_EXT.test(url); }
  if (!AUDIO_EXT.test(seg + "?")) return false;
  const name = (want?.artist || "").toLowerCase().trim();
  if (name && AUDIO_EXT.test(name + "?") && (seg.toLowerCase() === name || norm(seg) === norm(name))) return false;
  return true;
}
const extOf = (u) => (String(u).match(AUDIO_EXT)?.[1] || "").toLowerCase();
const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();

// ISO 8601 duration (PT3M4S) or "3:04" -> seconds
export function parseDur(v) {
  if (v == null || v === "") return 0;
  if (typeof v === "number") return v > 10000 ? v / 1000 : v;
  const s = String(v).trim();
  const iso = s.match(/^P(?:T)?(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?$/i);
  if (iso) return (+iso[1] || 0) * 3600 + (+iso[2] || 0) * 60 + (+iso[3] || 0);
  if (/^\d+(:\d{1,2}){1,2}$/.test(s)) return s.split(":").reduce((a, b) => a * 60 + +b, 0);
  return +s || 0;
}

// Licence words -> short label; only free licences count as permission to download.
export function licenceLabel(url) {
  const u = String(url || "").toLowerCase();
  if (/creativecommons\.org\/publicdomain\/zero/.test(u)) return "CC0";
  if (/creativecommons\.org\/publicdomain\/mark|public[-_ ]?domain/.test(u)) return "общественное достояние";
  const m = u.match(/creativecommons\.org\/licenses\/([a-z-]+)\/?([\d.]+)?/);
  if (m) return "CC " + m[1].toUpperCase() + (m[2] ? " " + m[2] : "");
  return "";
}

const WALL = [
  [/<title>\s*(just a moment|attention required|access denied|ddos-guard|are you a robot|captcha)/i, "сайт закрыт проверкой «я не робот» (Cloudflare или капча): автоматически не открываю"],
  [/cf-browser-verification|challenge-platform|g-recaptcha|h-captcha/i, "страница требует пройти капчу: автоматически не открываю"]
];

export function analyzeHtml(html, pageUrl, want) {
  for (const [re, why] of WALL) if (re.test(html.slice(0, 20000))) return { wall: why };
  const doc = new DOMParser().parseFromString(html, "text/html");
  const abs = (u) => { try { return new URL(u, pageUrl).href; } catch { return ""; } };
  const meta = (name) => clean(doc.querySelector(`meta[property="${name}"],meta[name="${name}"]`)?.getAttribute("content"));
  const out = {
    title: clean(meta("og:title") || doc.title).slice(0, 200), site: meta("og:site_name"), type: meta("og:type"),
    musician: meta("music:musician_description") || meta("music:musician") || meta("og:audio:artist"), files: [], links: [], licence: null
  };

  /* licence: machine-readable first */
  const licLinks = [...doc.querySelectorAll('link[rel~="license"],a[rel~="license"],a[href*="creativecommons.org/licenses"],a[href*="creativecommons.org/publicdomain"]')]
    .map((a) => abs(a.getAttribute("href"))).filter((u) => licenceLabel(u));
  const jsonld = [];
  for (const s of doc.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const walk = (x) => { if (Array.isArray(x)) x.forEach(walk); else if (x && typeof x === "object") { jsonld.push(x); if (x["@graph"]) walk(x["@graph"]); if (x.track) walk(x.track.itemListElement || x.track); if (x.item) walk(x.item); } };
      walk(JSON.parse(s.textContent));
    } catch {}
  }
  const ldLic = jsonld.map((x) => [].concat(x.license || [])[0]).find((u) => licenceLabel(typeof u === "string" ? u : u?.url));
  const licUrl = licLinks[0] || (typeof ldLic === "string" ? ldLic : ldLic?.url) || meta("dc.rights") || "";
  if (licenceLabel(licUrl)) out.licence = { url: licUrl, label: licenceLabel(licUrl), how: licLinks[0] ? "ссылка на лицензию на странице" : "лицензия в разметке schema.org" };
  else if (/(creative commons|cc[- ]by|cc0|public domain|общественн\w+ достояни)/i.test(doc.body?.textContent?.slice(0, 200000) || ""))
    out.licenceText = "на странице упомянута свободная лицензия, но нет ссылки на неё";

  /* audio files */
  const seen = new Set();
  const add = (url, info) => {
    url = abs(url);
    if (!url || !/^https?:/.test(url) || seen.has(url)) return;
    seen.add(url);
    out.files.push({ url, format: (extOf(url) || info.format || "").toUpperCase(), ...info });
  };
  // schema.org
  for (const x of jsonld) {
    const t = [].concat(x["@type"] || []).join(",");
    if (!/MusicRecording|AudioObject|MusicComposition/.test(t)) continue;
    const audio = x.audio && typeof x.audio === "object" ? x.audio : null;
    const url = x.contentUrl || audio?.contentUrl || audio?.url || (t.includes("AudioObject") ? x.url : "");
    const by = [].concat(x.byArtist || x.creator || x.author || [])[0];
    const lic = [].concat(x.license || audio?.license || [])[0];
    const info = { via: "разметка schema.org", title: clean(x.name), artist: clean(typeof by === "string" ? by : by?.name), album: clean(x.inAlbum?.name),
      duration: parseDur(x.duration || audio?.duration), licence: licenceLabel(typeof lic === "string" ? lic : lic?.url) ? { url: typeof lic === "string" ? lic : lic.url, label: licenceLabel(typeof lic === "string" ? lic : lic.url), how: "лицензия у этой записи в schema.org" } : null };
    if (url && (AUDIO_EXT.test(url) || /audio/i.test(x.encodingFormat || audio?.encodingFormat || ""))) add(url, info);
    else if (info.title && !out.recording) out.recording = info;   // the page describes a recording but gives no file
  }
  // Open Graph audio
  for (const k of ["og:audio:secure_url", "og:audio", "og:audio:url", "twitter:player:stream"]) {
    const u = meta(k);
    if (u && (AUDIO_EXT.test(u) || /audio/.test(meta("og:audio:type") + meta("twitter:player:stream:content_type")))) add(u, { via: "метатег " + k, title: meta("og:audio:title") || out.title, artist: meta("og:audio:artist") || out.musician, duration: parseDur(meta("music:duration")) });
  }
  // <audio> players
  for (const a of doc.querySelectorAll("audio[src],audio source[src]")) add(a.getAttribute("src"), { via: "плеер <audio> на странице", title: clean(a.closest("audio")?.getAttribute("title") || a.getAttribute("title")) });
  // links to audio files
  for (const a of doc.querySelectorAll("a[href]")) {
    const h = a.getAttribute("href");
    if (isAudioUrl(abs(h), want)) add(h, { via: a.hasAttribute("download") || /download|скачать|mp3/i.test(a.textContent) ? "ссылка «скачать»" : "ссылка на аудиофайл", text: clean(a.textContent).slice(0, 120) });
  }
  // audio URLs written into the page's scripts / data attributes (common in players)
  const scriptUrls = html.match(/https?:\\?\/\\?\/[^"'\s<>()]+?\.(mp3|ogg|oga|opus|flac|m4a|wav)(\?[^"'\s<>()]*)?(?=["'\s<>)])/gi) || [];
  for (const u of scriptUrls.slice(0, 30).filter((x) => isAudioUrl(x.replace(/\\\//g, "/"), want))) add(u.replace(/\\\//g, "/"), { via: "адрес файла в коде страницы" });
  if (out.files.length > 40) out.files.length = 40;

  // fill the gaps: "Artist - Title.mp3", the link text, or the page title for single-track pages
  for (const f of out.files) {
    if (!f.title) {
      const name = decodeURIComponent(f.url.split("?")[0].split("/").pop() || "").replace(AUDIO_EXT, "").replace(/[_+]/g, " ").replace(/^\d{1,3}[\s.-]+/, "");
      const parts = name.split(/\s+[-–—]\s+/);
      if (parts.length >= 2) { f.artist ||= parts[0]; f.title = parts.slice(1).join(" - "); }
      else f.title = f.text || name;
    }
    if (!f.artist) f.artist = out.musician || out.recording?.artist || "";
    if (out.files.length === 1 && out.type === "music.song") { f.title = f.title || out.title; f.contextTitle = out.title; }
    f.contextTitle ||= out.title;
  }

  /* which song the page is about: schema.org recording, music meta tags, or "Artist - Title" in its title */
  const fromTitle = (t) => {
    const core = String(t || "").split(/\s[|•·]\s|,\s*(chords|lyrics|аккорды|текст|слова|tabs|скачать|слушать|download|listen)/i)[0];
    const m = core.match(/^(.{1,80}?)\s[-–—]\s(.{1,120})$/);
    return m ? { artist: clean(m[1]).replace(/^["«]|["»]$/g, ""), title: clean(m[2]).replace(/^["«]|["»]$/g, "").replace(/\s*\((official|lyrics?|audio|video|клип|текст)[^)]*\)\s*$/i, "") } : null;
  };
  if (out.recording?.title && out.recording.artist) out.detected = { artist: out.recording.artist, title: out.recording.title, how: "schema.org" };
  else if (meta("og:type").startsWith("music.song") && out.musician) out.detected = { artist: out.musician, title: out.title, how: "метатеги music" };
  else { const d = fromTitle(meta("og:title")) || fromTitle(doc.title); if (d) out.detected = { ...d, how: "заголовок страницы" }; }

  /* links worth opening next (depth 1): their text or address mentions the song */
  const tt = norm(want.title), host = new URL(pageUrl).host;
  if (tt.length >= 3) {
    const picked = new Set();
    for (const a of doc.querySelectorAll("a[href]")) {
      const u = abs(a.getAttribute("href"));
      if (!/^https?:/.test(u) || isAudioUrl(u, want) || u.split("#")[0] === pageUrl.split("#")[0] || picked.has(u)) continue;
      let path = u; try { path = decodeURIComponent(u); } catch {}
      const txt = norm(a.textContent) + "|" + norm(path);
      if (!txt.includes(tt)) continue;
      if (new URL(u).host !== host && !/download|track|song|music|audio/i.test(u)) continue;
      picked.add(u);
      out.links.push({ url: u, text: clean(a.textContent).slice(0, 80) });
      if (out.links.length >= 4) break;
    }
  }
  return out;
}
