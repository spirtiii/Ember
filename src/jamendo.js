// Jamendo: free, Creative Commons music with an open API (non-commercial use).
const API = "https://api.jamendo.com/v3.0";

export function hasKey() { return !!window.EMBER_CONFIG?.jamendoClientId; }

async function call(path, params) {
  const q = new URLSearchParams({ client_id: window.EMBER_CONFIG.jamendoClientId, format: "json", ...params });
  const r = await fetch(`${API}/${path}/?${q}`);
  if (!r.ok) throw new Error("Jamendo " + r.status);
  const j = await r.json();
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
    page: t.shareurl || ""
  };
}

export async function search(text, opts = {}) {
  const params = { limit: opts.limit || 30, audioformat: "mp32", imagesize: 300, include: "licenses", order: "relevance" };
  if (text) params.search = text; else params.order = "popularity_week";
  if (opts.tag) params.fuzzytags = opts.tag;
  return (await call("tracks", params)).map(toTrack);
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
