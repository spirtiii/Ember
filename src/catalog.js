// Song catalog for search: the free iTunes Search API (no key). Gives real metadata for any popular song:
// cover, album, duration, a 30-second preview and a link to buy the track.
import { getJSON, getJSONP } from "./net.js";
import { isNative } from "./platform.js";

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

export function searchSongs(term, limit = 40) {
  return itunes("search", { term, media: "music", entity: "song", limit, country: country() });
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
