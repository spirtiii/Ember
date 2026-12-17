// Music Matching: how close a found file is to the song the user asked for.
// Compares artist, title, album, duration and ISRC; spelling, letter case, ё/е and Cyrillic/Latin
// transliteration do not count as differences; remix / cover / live / remake are told apart from the original.
import { toLatin } from "../web/variants.js";

// Lowercase, drop "feat." parts and remaster/version suffixes, keep only letters and digits.
export const norm = (s) => (s || "").toLowerCase().replace(/ё/g, "е")
  .replace(/\((feat|ft|with|prod)[^)]*\)|\[(feat|ft|prod)[^\]]*\]|\s(feat|ft)\.?\s.*$/g, "")
  .replace(/\s-\s.*(remaster|version|edit|mix).*$/g, "").replace(/\((.*?(remaster|version|edit|radio).*?)\)/g, "")
  .replace(/[^\p{L}\p{N}]+/gu, "");

export const primaryArtist = (a) => (a || "").split(/[;,&/]| x | feat\.? | ft\.? | and | и /i)[0].trim();

// One key per song: the same title + main artist is the same song, whatever source it came from.
export const jobKey = (title, artist) => norm(title) + "|" + norm(primaryArtist(artist));

function bigrams(s) { const m = new Map(); for (let i = 0; i < s.length - 1; i++) { const b = s.slice(i, i + 2); m.set(b, (m.get(b) || 0) + 1); } return m; }

// 0..1 text similarity (Dice coefficient over letter pairs, with a bonus for containment).
export function sim(a, b) {
  a = norm(a); b = norm(b);
  if (!a || !b) return 0;
  if (a === b) return 1;
  // "Письмо" vs "Pismo": compare the Latin spelling too
  const la = norm(toLatin(a)), lb = norm(toLatin(b));
  if ((la !== a || lb !== b) && la && lb) return Math.max(simRaw(a, b), simRaw(la, lb) * 0.95);
  return simRaw(a, b);
}
function simRaw(a, b) {
  if (a === b) return 1;
  if (a.length > 2 && b.length > 2 && (a.includes(b) || b.includes(a))) return 0.7 + 0.3 * Math.min(a.length, b.length) / Math.max(a.length, b.length);
  if (a.length < 2 || b.length < 2) return 0;
  const A = bigrams(a), B = bigrams(b);
  let hit = 0;
  for (const [k, n] of A) hit += Math.min(n, B.get(k) || 0);
  return (2 * hit) / (a.length - 1 + b.length - 1);
}

// Words that mean "a different recording" when the wanted title does not contain them.
const VERSIONS = [
  ["remix", /(^|[^\p{L}])(remix|rmx|ремикс|bootleg|mashup|rework)([^\p{L}]|$)/iu], ["cover", /(^|[^\p{L}])(cover|кавер|tribute|караоке|karaoke)([^\p{L}]|$)/iu],
  ["live", /([(\[]|\s[-–—]\s)[^)\]]*\b(live|unplugged)\b|\blive (at|in|from|on)\b|концерт|лайв/iu], ["remake", /(^|[^\p{L}])(remake|ремейк|re-?recorded|перезапис\p{L}*)([^\p{L}]|$)/iu],
  ["instrumental", /(^|[^\p{L}])(instrumental|минус|инструментал)([^\p{L}]|$)/iu], ["acoustic", /([(\[]|\s[-–—]\s)[^)\]]*\bacoustic\b|акустическ/iu],
  ["sped up", /(^|[^\p{L}])(sped ?up|slowed|nightcore|8d|reverb)([^\p{L}]|$)/iu]
];
export const VERSION_RU = { original: "оригинал", remix: "ремикс", cover: "кавер", live: "live", remake: "ремейк", instrumental: "инструментал", acoustic: "акустика", "sped up": "ускоренная / замедленная" };
// "original" unless the title says otherwise
export const versionOf = (title) => (VERSIONS.find(([, re]) => re.test(title || "")) || ["original"])[0];

export function score(want, c) {
  const wTitle = want.title || "", wArtist = primaryArtist(want.artist);
  let title = sim(wTitle, c.title);
  let artist = Math.max(sim(wArtist, c.artist), sim(wArtist, primaryArtist(c.artist)));
  // many uploads are named "Artist - Title": accept that form
  const both = norm(c.title);
  if (norm(wArtist) && both.includes(norm(wArtist)) && both.includes(norm(wTitle))) { title = Math.max(title, 0.95); artist = Math.max(artist, 0.9); }
  const wantV = versionOf(wTitle), gotV = versionOf(c.title);
  const variant = gotV !== wantV && gotV !== "original";
  if (variant) title *= 0.7;
  // ISRC identifies one recording: equal codes settle it
  const isrc = want.isrc && c.isrc ? (want.isrc.toUpperCase() === c.isrc.toUpperCase()) : null;
  if (isrc) { title = Math.max(title, 1); artist = Math.max(artist, 1); }
  let dur = null, dDiff = null;
  if (want.duration && c.duration) {
    dDiff = Math.abs(want.duration - c.duration);
    dur = dDiff <= 3 ? 1 : dDiff <= Math.max(6, want.duration * 0.03) ? 0.8 : dDiff <= 15 ? 0.4 : 0;
  }
  const album = want.album && c.album ? sim(want.album, c.album) : null;   // reported, not required: singles and compilations differ
  const total = isrc ? 1 : title * 0.45 + artist * 0.35 + (dur == null ? 0.1 : dur * 0.2);
  const titleOk = title >= 0.8, artistOk = artist >= 0.75, durOk = isrc || dur == null || dur >= 0.4;
  return { isrc, version: gotV, title, artist, album, dur, dDiff, variant, titleOk, artistOk, durOk, ok: titleOk && artistOk && durOk, total };
}
