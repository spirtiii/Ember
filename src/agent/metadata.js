// Canonical song data before the file search, from real catalogs:
//  iTunes + Deezer (title, artist, album, duration, ISRC, cover, catalog pages)
//  MusicBrainz (duration by ISRC, the artist's official pages: site, Bandcamp, SoundCloud, streaming services, socials)
// The duration and ISRC are what let the agent tell the original recording from a remix, cover or live version.
import { searchSongs } from "../catalog.js";
import { fetchJSON, cacheGet, cachePut } from "../web/fetcher.js";
import { score, primaryArtist, norm } from "./match.js";

const MB = "https://musicbrainz.org/ws/2/";
// MusicBrainz allows ~1 request a second and answers 503 when busy: wait and try again (up to 3 times)
async function mb(path, params, signal) {
  for (let i = 0; ; i++) {
    try { return await fetchJSON(MB + path + "?" + new URLSearchParams({ fmt: "json", ...params }), { signal, gap: 1100, timeout: 15000 }); }
    catch (e) {
      if (signal?.aborted || i >= 2 || !/503|429|не ответил|недоступ/.test(e.message + (e.code || ""))) throw e;
      await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
    }
  }
}

// MusicBrainz relation type -> what it means for the agent
const REL = {
  "official homepage": "Официальный сайт", bandcamp: "Bandcamp", soundcloud: "SoundCloud", youtube: "YouTube", "youtube music": "YouTube Music",
  "free streaming": "", streaming: "", "purchase for download": "", "download for free": "Бесплатная загрузка", "social network": "", "free download": "Бесплатная загрузка"
};
const SVC = [[/spotify/, "Spotify"], [/music\.apple|itunes/, "Apple Music"], [/yandex/, "Яндекс Музыка"], [/deezer/, "Deezer"], [/zvuk/, "Звук"], [/tidal/, "TIDAL"],
  [/qobuz/, "Qobuz"], [/vk\.(com|ru)/, "VK"], [/t\.me/, "Telegram"], [/instagram/, "Instagram"], [/tiktok/, "TikTok"], [/genius/, "Genius"], [/bandcamp/, "Bandcamp"],
  [/soundcloud/, "SoundCloud"], [/youtube/, "YouTube"], [/audiomack/, "Audiomack"]];
export const serviceName = (url) => (SVC.find(([re]) => re.test(url)) || [])[1] || url.replace(/^https?:\/\/(www\.)?/, "").split("/")[0];

// Returns the fields it could confirm, where they came from, and what each catalog answered.
export async function lookup(song, { signal } = {}) {
  const out = { from: [], log: [], links: [] };
  const addLink = (type, url, why) => { if (url && !out.links.some((l) => l.url === url)) out.links.push({ type, url, label: REL[type] || serviceName(url), why }); };
  try {
    const res = await searchSongs(`${primaryArtist(song.artist)} ${song.title}`, 15);
    const ranked = res.map((s) => ({ s, m: score(song, { ...s, duration: song.duration ? s.duration : 0 }) })).filter((x) => x.m.titleOk && x.m.artistOk && !x.m.variant)
      .sort((a, b) => b.m.total - a.m.total);
    out.log.push(`Каталоги: найдено ${res.length}, совпало ${ranked.length}`);
    for (const { s } of ranked.slice(0, 3)) {
      for (const k of ["duration", "album", "cover", "buy", "genre", "year", "isrc", "deezer"]) if (!out[k] && s[k]) out[k] = s[k];
      for (const src of s.sources || []) if (!out.from.includes(src)) out.from.push(src);
    }
    if (out.buy) addLink("streaming", out.buy, "страница песни в каталоге iTunes");
    if (out.deezer) addLink("streaming", out.deezer, "страница песни в каталоге Deezer");
  } catch (e) { out.log.push("Каталоги: " + e.message); }
  if (signal?.aborted) return out;
  // MusicBrainz: recording by ISRC (exact), else by title + artist; then the artist's official links
  try {
    let rec = null;
    if (out.isrc) {
      const d = await mb("isrc/" + encodeURIComponent(out.isrc), { inc: "artist-credits+releases" }, signal);
      rec = (d.recordings || [])[0] || null;
      if (rec) out.log.push(`MusicBrainz: запись найдена по ISRC ${out.isrc}`);
    }
    if (!rec) {
      const q = `recording:"${song.title.replace(/"/g, "")}" AND artist:"${primaryArtist(song.artist).replace(/"/g, "")}"`;
      const d = await mb("recording", { query: q, limit: "5" }, signal);
      rec = (d.recordings || []).find((x) => +x.score >= 90 && norm(x["artist-credit"]?.[0]?.name) === norm(primaryArtist(song.artist))) || null;
      out.log.push(rec ? "MusicBrainz: запись найдена по названию и исполнителю" : "MusicBrainz: записи нет");
    }
    if (rec) {
      if (!out.duration && rec.length) out.duration = rec.length / 1000;
      out.album ||= rec.releases?.[0]?.title || "";
      if (!out.isrc && rec.isrcs?.[0]) out.isrc = rec.isrcs[0];
      out.mbRecording = rec.id;
      if (!out.from.includes("MusicBrainz")) out.from.push("MusicBrainz");
    }
    const artistId = rec?.["artist-credit"]?.[0]?.artist?.id
      || ((await mb("artist", { query: `artist:"${primaryArtist(song.artist).replace(/"/g, "")}"`, limit: "3" }, signal)).artists || [])
        .find((a) => +a.score >= 95 && norm(a.name) === norm(primaryArtist(song.artist)))?.id;
    if (artistId) {
      const ck = "mbartist:" + artistId;
      const a = (await cacheGet(ck, 24 * 3600e3)) || await mb("artist/" + artistId, { inc: "url-rels" }, signal);
      cachePut(ck, { relations: a.relations || [] });
      for (const r of a.relations || []) addLink(r.type, r.url?.resource, "официальная ссылка артиста в MusicBrainz (" + r.type + ")");
      out.log.push(`MusicBrainz: ссылок артиста ${(a.relations || []).length}`);
      if (!out.from.includes("MusicBrainz")) out.from.push("MusicBrainz");
    }
  } catch (e) { if (signal?.aborted) return out; out.log.push("MusicBrainz: " + e.message); }
  return out;
}
