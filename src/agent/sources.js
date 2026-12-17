// Where the agent looks for files. Every source reports, per found file, whether its author or licence
// allows downloading (`download`) and whether it may only be listened to online (`stream`).
// Gated files (pay / follow to unlock), DRM services and sites without a clear licence are never touched.
import { getJSON } from "../net.js";
import { isNative } from "../platform.js";
import * as J from "../jamendo.js";
import { primaryArtist } from "./match.js";

const hms = (v) => (typeof v === "string" && v.includes(":") ? v.split(":").reduce((a, b) => a * 60 + +b, 0) : +v || 0);
const ext = (s) => ((s || "").split("?")[0].match(/\.(mp3|ogg|oga|opus|flac|wav|m4a|aac)$/i)?.[1] || "").toLowerCase();
const kindOf = (fmt) => (/flac/i.test(fmt) ? "flac" : /ogg|oga|opus|vorbis/i.test(fmt) ? "ogg" : /wav/i.test(fmt) ? "wav" : /m4a|aac|lossless|mp4/i.test(fmt) ? "m4a" : "mp3");
const stripTags = (s) => String(s || "").replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/\s+/g, " ").trim();

/* ---------- Jamendo: Creative Commons, the author chooses whether downloads are allowed ---------- */
const jamendo = {
  id: "jamendo", name: "Jamendo",
  unavailable: () => (J.hasKey() ? "" : "не задан ключ Jamendo в config.js"),
  async find(q) {
    const res = await J.searchExact(q.title, primaryArtist(q.artist));
    return res.map((t) => ({
      source: "Jamendo", sourceId: t.jamendoId, title: t.title, artist: t.artist, album: t.album, duration: t.duration,
      format: "MP3", kind: "mp3", cover: t.coverUrl, page: t.page, licence: t.license.replace(/^https?:\/\/(www\.)?/, ""),
      download: t.download || "", stream: t.stream || "",
      why: t.download ? "автор разрешил скачивание (Creative Commons)" : "автор запретил скачивание на Jamendo"
    }));
  }
};

/* ---------- Audius: open music platform, the artist switches downloads on or off per track ---------- */
let audiusHost = "";
async function audius(path, params, signal) {
  if (!audiusHost) {
    const d = await getJSON("https://api.audius.co", { signal });
    const hosts = (d.data || []).filter((h) => /^https:\/\//.test(h));
    audiusHost = hosts[(Math.random() * hosts.length) | 0] || "https://api.audius.co";
  }
  return getJSON(`${audiusHost}/v1/${path}?` + new URLSearchParams({ app_name: "EMBER", ...params }), { signal });
}
const audiusSource = {
  id: "audius", name: "Audius",
  unavailable: () => "",
  async find(q, { signal }) {
    const d = await audius("tracks/search", { query: `${primaryArtist(q.artist)} ${q.title}`, limit: "10" }, signal);
    return (d.data || []).map((t) => {
      const gatedDl = !!(t.download_conditions || t.is_download_gated);
      const canDl = !!t.is_downloadable && !gatedDl;
      const canStream = t.is_streamable !== false && !t.is_stream_gated && !t.stream_conditions && !t.is_delete;
      const f = ext(t.orig_filename) || "mp3";
      return {
        source: "Audius", sourceId: t.id, title: t.title, artist: t.user?.name || "", album: "", duration: +t.duration || 0,
        format: canDl && t.is_original_available ? f.toUpperCase() : "MP3", kind: canDl && t.is_original_available ? kindOf(f) : "mp3",
        cover: t.artwork?.["480x480"] || t.artwork?.["1000x1000"] || "", page: t.permalink ? "https://audius.co" + t.permalink : "",
        licence: t.license || "разрешение артиста на Audius",
        download: canDl ? `${audiusHost}/v1/tracks/${t.id}/download?app_name=EMBER` : "",
        stream: canStream ? `${audiusHost}/v1/tracks/${t.id}/stream?app_name=EMBER` : "",
        why: canDl ? "артист открыл бесплатное скачивание на Audius"
          : gatedDl ? "скачивание закрыто условием артиста (покупка или подписка)" : "артист не разрешил скачивание"
      };
    });
  }
};

/* ---------- Internet Archive: only items with a Creative Commons or public domain licence ---------- */
const archive = {
  id: "archive", name: "Internet Archive",
  unavailable: () => "",
  async find(q, { signal }) {
    const quote = (s) => '"' + s.replace(/["\\]/g, " ") + '"';
    const query = `mediatype:(audio) AND (licenseurl:*creativecommons.org* OR licenseurl:*publicdomain*) AND creator:(${quote(primaryArtist(q.artist))}) AND (title:(${quote(q.title)}) OR ${quote(q.title)})`;
    const s = await getJSON("https://archive.org/advancedsearch.php?" + new URLSearchParams({ q: query, "fl[]": "identifier", rows: "5", output: "json" }), { signal });
    const out = [];
    for (const { identifier: id } of s.response?.docs || []) {
      const m = await getJSON("https://archive.org/metadata/" + encodeURIComponent(id), { signal }).catch(() => null);
      if (!m?.files) continue;
      const lic = String([].concat(m.metadata?.licenseurl || "")[0]);
      const free = /creativecommons\.org|publicdomain/i.test(lic);
      const creator = [].concat(m.metadata?.creator || "")[0];
      const rank = { "VBR MP3": 1, "MP3": 2, "128Kbps MP3": 3, "Ogg Vorbis": 4, "Flac": 5, "24bit Flac": 6, "WAVE": 7 };
      for (const f of m.files) {
        if (!rank[f.format]) continue;
        const url = `https://archive.org/download/${encodeURIComponent(id)}/${f.name.split("/").map(encodeURIComponent).join("/")}`;
        out.push({
          source: "Internet Archive", sourceId: id + "/" + f.name,
          title: f.title || f.name.replace(/\.[^.]+$/, "").replace(/^\d+[\s._-]+/, ""), artist: f.creator || f.artist || creator || "",
          album: f.album || [].concat(m.metadata?.title || "")[0], duration: hms(f.length), size: +f.size || 0,
          format: f.format.replace("VBR ", ""), kind: kindOf(f.format), rank: rank[f.format],
          cover: `https://archive.org/services/img/${encodeURIComponent(id)}`, page: "https://archive.org/details/" + id,
          licence: lic.replace(/^https?:\/\/(www\.)?/, ""), download: free ? url : "", stream: free ? url : "",
          why: free ? "свободная лицензия " + lic.replace(/^https?:\/\/(www\.)?/, "") : "нет свободной лицензии"
        });
      }
    }
    return out;
  }
};

/* ---------- Wikimedia Commons: every file there has a free licence ---------- */
const commons = {
  id: "commons", name: "Wikimedia Commons",
  unavailable: () => "",
  async find(q, { signal }) {
    const d = await getJSON("https://commons.wikimedia.org/w/api.php?" + new URLSearchParams({
      action: "query", format: "json", origin: "*", generator: "search", gsrnamespace: "6", gsrlimit: "8",
      gsrsearch: `${q.title} ${primaryArtist(q.artist)} filetype:audio`, prop: "videoinfo", viprop: "url|size|mime|extmetadata|metadata|derivatives"
    }), { signal });
    const out = [];
    for (const p of Object.values(d.query?.pages || {})) {
      const v = p.videoinfo?.[0]; if (!v || !/^audio\/|application\/ogg/.test(v.mime || "")) continue;
      const em = v.extmetadata || {}, md = Object.fromEntries((v.metadata || []).map((x) => [x.name, x.value]));
      const mp3 = (v.derivatives || []).find((x) => /audio\/mpeg/.test(x.type || "") || /\.mp3$/.test(x.src || ""));
      const native = /mpeg|mp3/.test(v.mime) ? v.url : "";
      // Safari cannot play Ogg: prefer an MP3 copy when Commons has one
      const url = native || mp3?.src || v.url;
      const fmt = url === v.url ? (ext(v.url) || "ogg").toUpperCase() : "MP3";
      out.push({
        source: "Wikimedia Commons", sourceId: p.title, title: stripTags(em.ObjectName?.value) || p.title.replace(/^File:/, "").replace(/\.[^.]+$/, ""),
        artist: stripTags(em.Artist?.value), album: "", duration: +md.length || +md.playtime_seconds || 0, size: url === v.url ? +v.size || 0 : 0,
        format: fmt, kind: kindOf(fmt), cover: "", page: v.descriptionurl || "", licence: stripTags(em.LicenseShortName?.value) || "свободная лицензия",
        download: url, stream: url, why: "свободная лицензия " + (stripTags(em.LicenseShortName?.value) || "Wikimedia Commons")
      });
    }
    return out;
  }
};

/* ---------- ccMixter: Creative Commons remixes; its server does not allow browser requests ---------- */
const ccmixter = {
  id: "ccmixter", name: "ccMixter",
  unavailable: () => (isNative ? "" : "сервер ccMixter не разрешает запросы из браузера, источник работает в Android-приложении"),
  async find(q, { signal }) {
    const d = await getJSON("https://ccmixter.org/api/query?" + new URLSearchParams({ f: "json", search: primaryArtist(q.artist) + " " + q.title, search_type: "all", limit: "8" }), { signal });
    const out = [];
    for (const u of Array.isArray(d) ? d : []) {
      const lic = String(u.license_url || ""), free = /creativecommons\.org/i.test(lic);
      for (const f of u.files || []) {
        const e = (f.file_format_info?.["default-ext"] || ext(f.file_name) || "").toLowerCase();
        if (!/mp3|ogg|flac/.test(e)) continue;
        out.push({
          source: "ccMixter", sourceId: String(u.upload_id) + "/" + f.file_name, title: u.upload_name, artist: u.user_real_name || u.user_name, album: "",
          duration: hms(f.file_format_info?.ps), format: e.toUpperCase(), kind: kindOf(e), size: +f.file_rawsize || 0, cover: "",
          page: u.file_page_url || "", licence: lic.replace(/^https?:\/\/(www\.)?/, ""),
          download: free && f.download_url ? f.download_url : "", stream: free && f.download_url ? f.download_url : "",
          why: free ? "лицензия " + lic.replace(/^https?:\/\/(www\.)?/, "") : "нет свободной лицензии"
        });
      }
    }
    return out;
  }
};

export const SOURCES = [jamendo, audiusSource, archive, commons, ccmixter];

// Places where the user can listen to (or buy) a song the agent could not download.
export function listenLinks(song) {
  const q = encodeURIComponent(`${primaryArtist(song.artist)} ${song.title}`);
  return [
    song.buy && { label: "Apple Music", url: song.buy },
    { label: "YouTube Music", url: "https://music.youtube.com/search?q=" + q },
    { label: "Bandcamp", url: "https://bandcamp.com/search?item_type=t&q=" + q },
    { label: "SoundCloud", url: "https://soundcloud.com/search/sounds?q=" + q }
  ].filter(Boolean);
}
