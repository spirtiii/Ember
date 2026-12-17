// Song catalogs for search, both free and without a key:
//  - iTunes Search API: cover, album, duration, 30-second preview, link to buy
//  - Deezer API: a second, independent catalog (many Russian-language and independent releases that iTunes
//    search misses) with ISRC codes; on the website it is read through JSONP, which Deezer supports.
// Results are merged into one list without duplicates. Every search is logged for Search Diagnostics.
import { getJSON, getJSONP } from "./net.js";
import { isNative } from "./platform.js";
import { norm, primaryArtist } from "./agent/match.js";

const country = () => (localStorage.getItem("ember.country") || "US").toUpperCase();

function toSong(r) {
  return {
    catalogId: "it:" + r.trackId,
    title: r.trackName,
    artist: r.artistName,
    album: r.collectionName || "",
    duration: r.trackTimeMillis ? r.trackTimeMillis / 1000 : 0,
    cover: (r.artworkUrl100 || "").replace(/\/\d+x\d+bb\./, "/600x600bb."),
    coverSmall: (r.artworkUrl100 || "").replace(/\/\d+x\d+bb\./, "/120x120bb."),
    preview: r.previewUrl || "",
    buy: r.trackViewUrl || "",
    year: (r.releaseDate || "").slice(0, 4),
    genre: r.primaryGenreName || "",
    explicit: r.trackExplicitness === "explicit"
  };
}

async function itunes(path, params) {
  const url = `https://itunes.apple.com/${path}?` + new URLSearchParams(params);
  const d = isNative ? await getJSON(url) : await getJSONP(url);
  return (d.results || []).filter((r) => r.wrapperType === "track" && r.kind === "song").map(toSong);
}

function fromDeezer(r) {
  return {
    catalogId: "dz:" + r.id, title: r.title, artist: r.artist?.name || "", album: r.album?.title || "", duration: +r.duration || 0,
    cover: r.album?.cover_xl || r.album?.cover_big || "", coverSmall: r.album?.cover_medium || "", preview: r.preview || "", buy: "",
    deezer: r.link || "", isrc: r.isrc || "", year: "", genre: "", explicit: !!r.explicit_lyrics
  };
}
async function deezer(path, params) {
  const url = `https://api.deezer.com/${path}?` + new URLSearchParams({ ...params, output: isNative ? "json" : "jsonp" });
  const d = isNative ? await getJSON(url) : await getJSONP(url);
  if (d?.error) throw new Error("Deezer: " + (d.error.message || d.error.type || "ошибка"));
  return d;
}
export async function deezerSearch(term, limit = 25) { return ((await deezer("search", { q: term, limit })).data || []).filter((r) => r.type === "track" || r.title).map(fromDeezer); }

// The last catalog searches, with what each catalog answered (Search Diagnostics).
export const catalogLog = [];
const songKey = (s) => norm(s.title) + "|" + norm(primaryArtist(s.artist));

export async function searchSongs(term, limit = 40) {
  const t0 = Date.now(), timed = (p) => { const s = Date.now(); return p.then((v) => ({ v, ms: Date.now() - s }), (e) => ({ e, ms: Date.now() - s })); };
  const [it, dz] = await Promise.all([
    timed(itunes("search", { term, media: "music", entity: "song", limit, country: country() })),
    timed(deezerSearch(term, Math.min(limit, 25)))
  ]);
  catalogLog.unshift({ q: term, t: t0, sources: [
    { name: "iTunes (" + country() + ")", n: it.v?.length ?? 0, err: it.e?.message || "", ms: it.ms },
    { name: "Deezer", n: dz.v?.length ?? 0, err: dz.e?.message || "", ms: dz.ms }] });
  if (catalogLog.length > 20) catalogLog.length = 20;
  if (it.e && dz.e) throw it.e;
  // merge: same song in both catalogs -> one entry with the fields of both; rank = best rank, found twice ranks higher
  const map = new Map();
  const add = (list, src) => (list || []).forEach((s, i) => {
    const k = songKey(s), cur = map.get(k);
    if (!cur) { map.set(k, { ...s, sources: [src], rank: i }); return; }
    for (const f of ["album", "cover", "coverSmall", "preview", "buy", "deezer", "isrc", "year", "genre"]) if (!cur[f] && s[f]) cur[f] = s[f];
    if (!cur.duration && s.duration) cur.duration = s.duration;
    if (!cur.sources.includes(src)) { cur.sources.push(src); cur.rank = Math.min(cur.rank, i) - 0.5; }
  });
  add(it.v, "iTunes"); add(dz.v, "Deezer");
  const out = [...map.values()].sort((a, b) => a.rank - b.rank);
  catalogLog[0].total = out.length;
  return out.slice(0, limit);
}

// Top songs right now (Apple Music charts feed). Only reachable from the Android app.
export async function topSongs() {
  if (!isNative) return [];
  const d = await getJSON(`https://rss.applemarketingtools.com/api/v2/${country().toLowerCase()}/music/most-played/30/songs.json`);
  const ids = (d.feed?.results || []).map((x) => x.id).join(",");
  if (!ids) return [];
  return itunes("lookup", { id: ids, country: country() });
}

export const COUNTRIES = [["US", "США"], ["DE", "Германия"], ["GB", "Великобритания"], ["KZ", "Казахстан"], ["UA", "Украина"], ["PL", "Польша"], ["FR", "Франция"]];
export function setCountry(c) { localStorage.setItem("ember.country", c); }
export function getCountry() { return country(); }
