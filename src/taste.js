// Taste agent: learns from what you actually listen to (finished = like, skipped early = dislike)
// and builds a "similar" radio when a playlist ends.
import { db } from "./db.js";
import * as J from "./jamendo.js";

// genre words (iTunes / file tags / Jamendo) -> Jamendo tag
const MAP = [
  [/hip.?hop|rap|trap|drill|грайм|рэп|хип/i, "hiphop"], [/r&b|rnb|soul|funk/i, "rnb"], [/metal|метал/i, "metal"],
  [/punk|панк/i, "punk"], [/rock|рок|grunge/i, "rock"], [/indie|alternative|альтерн|инди/i, "indie"],
  [/house|techno|trance|edm|dance|club|танц/i, "dance"], [/electr|synth|электр|dubstep|drum|bass/i, "electronic"],
  [/lo.?fi|chill|lounge|downtempo/i, "lounge"], [/ambient|эмбиент/i, "ambient"], [/jazz|джаз|blues|блюз/i, "jazz"],
  [/classic|классик|orchestr|piano|score|soundtrack/i, "classical"], [/reggae|dub\b/i, "reggae"], [/folk|acoustic|country|singer/i, "folk"],
  [/latin|reggaeton/i, "latin"], [/pop|поп|k-pop|эстрад/i, "pop"]
];
export const TAG_NAMES = { hiphop: "Хип-хоп", rnb: "R&B", metal: "Метал", punk: "Панк", rock: "Рок", indie: "Инди", dance: "Танцевальная", electronic: "Электроника",
  lounge: "Чилл", ambient: "Эмбиент", jazz: "Джаз", classical: "Классика", reggae: "Регги", folk: "Фолк", latin: "Латино", pop: "Поп" };

const toTags = (t) => {
  const out = new Set();
  for (const g of [t.genre, ...(t.tags || [])].filter(Boolean)) {
    const hit = MAP.find(([re]) => re.test(g));
    if (hit) out.add(hit[1]); else if (TAG_NAMES[g]) out.add(g);
  }
  return [...out];
};
const artistKey = (a) => (a || "").toLowerCase().split(/[;,&]| x | feat/i)[0].trim();

let taste = { tags: {}, artists: {}, plays: 0, skips: 0 };
export async function loadTaste() { taste = (await db.get("kv", "taste").catch(() => null)) || taste; }
const save = () => db.put("kv", taste, "taste").catch(() => {});
export const getTaste = () => taste;
export function autoplayOn() { try { return localStorage.getItem("ember.autoplay") !== "0"; } catch { return true; } }
export function setAutoplay(v) { try { localStorage.setItem("ember.autoplay", v ? "1" : "0"); } catch {} }

// Called when a track stops being the current one.
export function record(t, listened, duration) {
  if (!t || listened < 5) return;
  const share = duration ? listened / duration : 0;
  const w = share >= 0.6 ? 1 : listened < 30 && share < 0.25 ? -0.6 : 0.3;
  if (w > 0) taste.plays++; else taste.skips++;
  for (const g of toTags(t)) taste.tags[g] = Math.max(-5, (taste.tags[g] || 0) + w);
  const a = artistKey(t.artist);
  if (a && a !== "неизвестный исполнитель") taste.artists[a] = { n: Math.max(-5, (taste.artists[a]?.n || 0) + w), name: t.artist.split(/[;,&]| x | feat/i)[0].trim() };
  // slowly forget old habits
  for (const k in taste.tags) taste.tags[k] *= 0.995;
  save();
}

export function topTags(n = 3) { return Object.entries(taste.tags).filter(([, v]) => v > 0.2).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k]) => k); }
export function topArtists(n = 5) { return Object.values(taste.artists).filter((a) => a.n > 0.2).sort((a, b) => b.n - a.n).slice(0, n).map((a) => a.name); }

// Similar songs: favourite artists / genres from your library first, then free Jamendo tracks in your genres.
export async function radio({ library, exclude = [], count = 10 }) {
  const ex = new Set(exclude), tags = topTags(3), arts = new Set(Object.entries(taste.artists).filter(([, a]) => a.n > 0.2).map(([k]) => k));
  const scoreLocal = (t) => (arts.has(artistKey(t.artist)) ? 2 : 0) + toTags(t).reduce((s, g) => s + Math.max(0, taste.tags[g] || 0), 0) * 0.5 + Math.random();
  const local = library.filter((t) => !ex.has(t.id) && t.playable).map((t) => [scoreLocal(t), t]).filter(([s]) => s > 1).sort((a, b) => b[0] - a[0]).map(([, t]) => t);
  let online = [];
  if (navigator.onLine && J.hasKey()) {
    const res = await J.byTags(tags.length ? tags : ["pop", "electronic", "indie"]).catch(() => []);
    online = res.filter((t) => !ex.has(t.id) && (taste.artists[artistKey(t.artist)]?.n ?? 0) > -1).sort(() => Math.random() - 0.5);
  }
  // mix: mostly new music, some of your own
  const out = [];
  while (out.length < count && (local.length || online.length)) {
    if (online.length) out.push(online.shift());
    if (online.length && out.length < count) out.push(online.shift());
    if (local.length && out.length < count) out.push(local.shift());
  }
  return out.map((t) => ({ ...t, radio: true }));
}
