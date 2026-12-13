// Jamendo: free, Creative Commons music with an open API (non-commercial use).
import { getJSON } from "./net.js";
const API = "https://api.jamendo.com/v3.0";

export function hasKey() { return !!window.EMBER_CONFIG?.jamendoClientId; }

async function call(path, params) {
  const q = new URLSearchParams({ client_id: window.EMBER_CONFIG.jamendoClientId, format: "json", ...params });
  const j = await getJSON(`${API}/${path}/?${q}`);
  if (j.headers?.status !== "success") throw new Error(j.headers?.error_message || "Jamendo error");
  return j.results || [];
}

export function toTrack(t) {
  return {
    id: "jm:" + t.id,
    source: "jamendo",
    jamendoId: String(t.id),
    title: t.name,
    artist: t.artist_name,
    album: t.album_name || "",
    duration: +t.duration || 0,
    coverUrl: t.image || t.album_image || "",
    stream: t.audio,
    download: t.audiodownload_allowed ? t.audiodownload : "",
    license: t.license_ccurl || "",
    page: t.shareurl || "",
    tags: [...(t.musicinfo?.tags?.genres || []), ...(t.musicinfo?.tags?.vartags || []).slice(0, 3)]
  };
}

export async function search(text, opts = {}) {
  const params = { limit: opts.limit || 30, audioformat: "mp32", imagesize: 300, include: "licenses musicinfo", order: "relevance" };
  if (text) params.search = text; else params.order = "popularity_week";
  if (opts.tag) params.fuzzytags = opts.tag;
  return (await call("tracks", params)).map(toTrack);
}

// Candidates for the agent: by name + artist, and a looser text search.
export async function searchExact(title, artist) {
  const base = { limit: 10, audioformat: "mp32", imagesize: 300, include: "licenses musicinfo" };
  const a = await call("tracks", { ...base, name: title, artist_name: artist }).catch(() => []);
  const b = a.length ? [] : await call("tracks", { ...base, search: artist + " " + title });
  return [...a, ...b].map(toTrack);
}

// Best effort lookup for an imported playlist entry. Only accepts a close title + artist match.
export async function findMatch(title, artist) {
  const res = await call("tracks", { limit: 5, audioformat: "mp32", imagesize: 300, name: title, artist_name: artist }).catch(() => []);
  const n = (s) => (s || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  return res.map(toTrack).find((t) => n(t.title) === n(title) && n(t.artist) === n(artist)) || null;
}

export const GENRES = [
  ["", "Популярное"], ["electronic", "Электроника"], ["hiphop", "Хип-хоп"], ["rock", "Рок"], ["pop", "Поп"],
  ["lounge", "Лаунж"], ["ambient", "Эмбиент"], ["jazz", "Джаз"], ["metal", "Метал"], ["classical", "Классика"]
];

// Radio by taste: popular tracks for the given Jamendo tags (any of them).
export async function byTags(tags, limit = 40) {
  return (await call("tracks", { limit, audioformat: "mp32", imagesize: 300, include: "licenses musicinfo", fuzzytags: tags.join("+"), order: "popularity_month" })).map(toTrack);
}
