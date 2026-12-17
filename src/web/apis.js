// Clients for sites that publish their music through an open API. Used two ways:
// as search engines (LEVEL 1) and as site plugins that read a found page precisely (LEVEL 3).
// Every file says whether downloading is allowed (`download`) or only listening (`stream`), and why.
import { fetchJSON, canReadAnySite } from "./fetcher.js";
import { primaryArtist } from "../agent/match.js";
import { licenceLabel } from "./analyze.js";

const hms = (v) => (typeof v === "string" && v.includes(":") ? v.split(":").reduce((a, b) => a * 60 + +b, 0) : +v || 0);
const ext = (s) => ((s || "").split("?")[0].match(/\.(mp3|ogg|oga|opus|flac|wav|m4a|aac)$/i)?.[1] || "").toLowerCase();
export const kindOf = (fmt) => (/flac/i.test(fmt) ? "flac" : /ogg|oga|opus|vorbis/i.test(fmt) ? "ogg" : /wav/i.test(fmt) ? "wav" : /m4a|aac|lossless|mp4/i.test(fmt) ? "m4a" : "mp3");
const stripTags = (s) => String(s || "").replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/\s+/g, " ").trim();
const short = (u) => String(u || "").replace(/^https?:\/\/(www\.)?/, "");

/* ---------- Jamendo ---------- */
const jamendoKey = () => window.EMBER_CONFIG?.jamendoClientId || "";
function jamendoTrack(t) {
  const dl = t.audiodownload_allowed ? t.audiodownload : "";
  return {
    source: "Jamendo", title: t.name, artist: t.artist_name, album: t.album_name || "", duration: +t.duration || 0, format: "MP3", kind: "mp3",
    cover: t.image || t.album_image || "", page: t.shareurl || `https://www.jamendo.com/track/${t.id}`, licence: short(t.license_ccurl),
    download: dl, stream: t.audio || "", why: dl ? "автор разрешил скачивание (" + (licenceLabel(t.license_ccurl) || "Creative Commons") + ")" : "автор запретил скачивание на Jamendo"
  };
}
async function jamendo(params, signal) {
  const q = new URLSearchParams({ client_id: jamendoKey(), format: "json", audioformat: "mp32", imagesize: "300", include: "licenses musicinfo", ...params });
  const j = await fetchJSON("https://api.jamendo.com/v3.0/tracks/?" + q, { signal, gap: 300 });
  if (j.headers?.status !== "success") throw new Error(j.headers?.error_message || "ошибка Jamendo");
  return (j.results || []).map(jamendoTrack);
}
export const jamendoApi = {
  ok: () => !!jamendoKey(),
  async search(q, signal) {
    const a = await jamendo({ limit: "10", name: q.title, artist_name: primaryArtist(q.artist) }, signal).catch(() => []);
    return a.length ? a : jamendo({ limit: "10", search: primaryArtist(q.artist) + " " + q.title }, signal);
  },
  byId: (id, signal) => jamendo({ id }, signal)
};

/* ---------- Audius ---------- */
let audiusHost = "";
async function audius(path, params, signal) {
  if (!audiusHost) {
    const d = await fetchJSON("https://api.audius.co", { signal });
    const hosts = (d.data || []).filter((h) => /^https:\/\//.test(h));
    audiusHost = hosts[(Math.random() * hosts.length) | 0] || "https://api.audius.co";
  }
  return fetchJSON(`${audiusHost}/v1/${path}?` + new URLSearchParams({ app_name: "EMBER", ...params }), { signal, gap: 300 });
}
function audiusTrack(t) {
  const gated = !!(t.download_conditions || t.is_download_gated);
  const canDl = !!t.is_downloadable && !gated;
  const canStream = t.is_streamable !== false && !t.is_stream_gated && !t.stream_conditions && !t.is_delete;
  const f = ext(t.orig_filename) || "mp3", orig = canDl && t.is_original_available;
  return {
    source: "Audius", title: t.title, artist: t.user?.name || "", album: "", duration: +t.duration || 0,
    format: orig ? f.toUpperCase() : "MP3", kind: orig ? kindOf(f) : "mp3",
    cover: t.artwork?.["480x480"] || t.artwork?.["1000x1000"] || "", page: t.permalink ? "https://audius.co" + t.permalink : "",
    licence: t.license || "разрешение артиста на Audius",
    download: canDl ? `${audiusHost}/v1/tracks/${t.id}/download?app_name=EMBER` : "",
    stream: canStream ? `${audiusHost}/v1/tracks/${t.id}/stream?app_name=EMBER` : "",
    why: canDl ? "артист открыл бесплатное скачивание на Audius" : gated ? "скачивание закрыто условием артиста (покупка или подписка)" : "артист не разрешил скачивание"
  };
}
export const audiusApi = {
  ok: () => true,
  async search(q, signal) { return ((await audius("tracks/search", { query: `${primaryArtist(q.artist)} ${q.title}`, limit: "10" }, signal)).data || []).map(audiusTrack); },
  async resolve(url, signal) { const d = await audius("resolve", { url }, signal); return d.data && d.data.title ? [audiusTrack(d.data)] : []; }
};

/* ---------- Internet Archive ---------- */
const RANK = { "VBR MP3": 1, "MP3": 2, "128Kbps MP3": 3, "Ogg Vorbis": 4, "Flac": 5, "24bit Flac": 6, "WAVE": 7 };
export const archiveApi = {
  ok: () => true,
  async searchIds(q, signal) {
    const quote = (s) => '"' + s.replace(/["\\]/g, " ") + '"';
    const query = `mediatype:(audio) AND creator:(${quote(primaryArtist(q.artist))}) AND (title:(${quote(q.title)}) OR ${quote(q.title)})`;
    const s = await fetchJSON("https://archive.org/advancedsearch.php?" + new URLSearchParams({ q: query, "fl[]": "identifier", rows: "6", output: "json" }), { signal });
    return (s.response?.docs || []).map((d) => d.identifier);
  },
  async item(id, signal) {
    const m = await fetchJSON("https://archive.org/metadata/" + encodeURIComponent(id), { signal, gap: 300 });
    if (!m?.files) return [];
    const lic = String([].concat(m.metadata?.licenseurl || "")[0]);
    const free = /creativecommons\.org|publicdomain/i.test(lic);
    const creator = [].concat(m.metadata?.creator || "")[0];
    const out = [];
    for (const f of m.files) {
      if (!RANK[f.format]) continue;
      const url = `https://archive.org/download/${encodeURIComponent(id)}/${f.name.split("/").map(encodeURIComponent).join("/")}`;
      out.push({
        source: "Internet Archive", title: f.title || f.name.replace(/\.[^.]+$/, "").replace(/^\d+[\s._-]+/, ""), artist: f.creator || f.artist || creator || "",
        album: f.album || [].concat(m.metadata?.title || "")[0], duration: hms(f.length), size: +f.size || 0, format: f.format.replace("VBR ", ""), kind: kindOf(f.format), rank: RANK[f.format],
        cover: `https://archive.org/services/img/${encodeURIComponent(id)}`, page: "https://archive.org/details/" + id,
        licence: short(lic), download: free ? url : "", stream: free ? url : "",
        why: free ? "свободная лицензия " + (licenceLabel(lic) || short(lic)) : "у записи нет свободной лицензии"
      });
    }
    return out;
  }
};

/* ---------- Wikimedia Commons ---------- */
function commonsPages(d) {
  const out = [];
  for (const p of Object.values(d.query?.pages || {})) {
    const v = p.videoinfo?.[0]; if (!v || !/^audio\/|application\/ogg/.test(v.mime || "")) continue;
    const em = v.extmetadata || {}, md = Object.fromEntries((v.metadata || []).map((x) => [x.name, x.value]));
    const mp3 = (v.derivatives || []).find((x) => /audio\/mpeg/.test(x.type || "") || /\.mp3$/.test(x.src || ""));
    const url = (/mpeg|mp3/.test(v.mime) ? v.url : "") || mp3?.src || v.url;
    const fmt = url === v.url ? (ext(v.url) || "ogg").toUpperCase() : "MP3";
    const lic = stripTags(em.LicenseShortName?.value) || "свободная лицензия";
    out.push({
      source: "Wikimedia Commons", title: stripTags(em.ObjectName?.value) || p.title.replace(/^File:/, "").replace(/\.[^.]+$/, ""), artist: stripTags(em.Artist?.value), album: "",
      duration: +md.length || +md.playtime_seconds || 0, size: url === v.url ? +v.size || 0 : 0, format: fmt, kind: kindOf(fmt), cover: "", page: v.descriptionurl || "",
      licence: lic, download: url, stream: url, why: "свободная лицензия " + lic + " (на Commons допускаются только свободные файлы)"
    });
  }
  return out;
}
const COMMONS = "https://commons.wikimedia.org/w/api.php?";
const commonsProps = { action: "query", format: "json", origin: "*", prop: "videoinfo", viprop: "url|size|mime|extmetadata|metadata|derivatives" };
export const commonsApi = {
  ok: () => true,
  async search(q, signal) {
    return commonsPages(await fetchJSON(COMMONS + new URLSearchParams({ ...commonsProps, generator: "search", gsrnamespace: "6", gsrlimit: "8", gsrsearch: `${q.title} ${primaryArtist(q.artist)} filetype:audio` }), { signal }));
  },
  async file(title, signal) { return commonsPages(await fetchJSON(COMMONS + new URLSearchParams({ ...commonsProps, titles: title }), { signal })); }
};

/* ---------- ccMixter (its server does not allow browser requests: Android or own proxy) ---------- */
function ccUploads(d) {
  const out = [];
  for (const u of Array.isArray(d) ? d : []) {
    const lic = String(u.license_url || ""), free = /creativecommons\.org/i.test(lic);
    for (const f of u.files || []) {
      const e = (f.file_format_info?.["default-ext"] || ext(f.file_name) || "").toLowerCase();
      if (!/mp3|ogg|flac/.test(e)) continue;
      out.push({
        source: "ccMixter", title: u.upload_name, artist: u.user_real_name || u.user_name, album: "", duration: hms(f.file_format_info?.ps),
        format: e.toUpperCase(), kind: kindOf(e), size: +f.file_rawsize || 0, cover: "", page: u.file_page_url || "", licence: short(lic),
        download: free && f.download_url ? f.download_url : "", stream: free && f.download_url ? f.download_url : "",
        why: free ? "лицензия " + (licenceLabel(lic) || short(lic)) : "нет свободной лицензии"
      });
    }
  }
  return out;
}
export const ccmixterApi = {
  ok: () => canReadAnySite(),
  why: "сервер ccMixter не разрешает запросы из браузера: работает в Android-приложении или через свой прокси",
  search: async (q, signal) => ccUploads(await fetchJSON("https://ccmixter.org/api/query?" + new URLSearchParams({ f: "json", search: primaryArtist(q.artist) + " " + q.title, search_type: "all", limit: "8" }), { signal })),
  byId: async (id, signal) => ccUploads(await fetchJSON("https://ccmixter.org/api/query?" + new URLSearchParams({ f: "json", ids: id }), { signal }))
};

/* ---------- Openverse: search engine for openly licensed media from across the web ---------- */
export const openverseApi = {
  ok: () => true,
  async search(q, signal, token) {
    const d = await fetchJSON("https://api.openverse.org/v1/audio/?" + new URLSearchParams({ q: `${q.title} ${primaryArtist(q.artist)}`, page_size: "20" }),
      { signal, headers: token ? { Authorization: "Bearer " + token } : {} });
    return (d.results || []).map((r) => {
      const label = licenceLabel(r.license_url) || ("CC " + String(r.license || "").toUpperCase() + (r.license_version ? " " + r.license_version : ""));
      const fmt = (r.filetype || ext(r.url) || "mp3").toUpperCase();
      return {
        source: "Openverse · " + (r.source || r.provider || "?"), title: r.title || "", artist: r.creator || "", album: "", duration: r.duration ? r.duration / 1000 : 0,
        format: fmt, kind: kindOf(fmt), size: +r.filesize || 0, cover: r.thumbnail || "", page: r.foreign_landing_url || "", licence: short(r.license_url) || label,
        download: r.url || "", stream: r.url || "", why: "свободная лицензия " + label + " (по данным Openverse)"
      };
    });
  }
};
