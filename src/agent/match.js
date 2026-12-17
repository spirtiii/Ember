// Metadata matching: how close a found file is to the song the user asked for.

// Lowercase, drop "feat." parts and remaster/version suffixes, keep only letters and digits.
export const norm = (s) => (s || "").toLowerCase()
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
  if (a.length > 2 && b.length > 2 && (a.includes(b) || b.includes(a))) return 0.7 + 0.3 * Math.min(a.length, b.length) / Math.max(a.length, b.length);
  if (a.length < 2 || b.length < 2) return 0;
  const A = bigrams(a), B = bigrams(b);
  let hit = 0;
  for (const [k, n] of A) hit += Math.min(n, B.get(k) || 0);
  return (2 * hit) / (a.length - 1 + b.length - 1);
}

// Words that mean "a different recording" when the wanted title does not contain them.
const VARIANT = /\b(remix|rmx|cover|karaoke|instrumental|live|acoustic|sped ?up|slowed|nightcore|8d|reverb|bootleg|mashup|tribute|минус|кавер|ремикс)\b/i;

export function score(want, c) {
  const wTitle = want.title || "", wArtist = primaryArtist(want.artist);
  let title = sim(wTitle, c.title);
  let artist = Math.max(sim(wArtist, c.artist), sim(wArtist, primaryArtist(c.artist)));
  // many uploads are named "Artist - Title": accept that form
  const both = norm(c.title);
  if (norm(wArtist) && both.includes(norm(wArtist)) && both.includes(norm(wTitle))) { title = Math.max(title, 0.95); artist = Math.max(artist, 0.9); }
  const variant = VARIANT.test(c.title || "") && !VARIANT.test(wTitle);
  if (variant) title *= 0.7;
  let dur = null, dDiff = null;
  if (want.duration && c.duration) {
    dDiff = Math.abs(want.duration - c.duration);
    dur = dDiff <= 3 ? 1 : dDiff <= Math.max(6, want.duration * 0.03) ? 0.8 : dDiff <= 15 ? 0.4 : 0;
  }
  const album = want.album && c.album ? sim(want.album, c.album) : null;   // reported, not required: singles and compilations differ
  const total = title * 0.45 + artist * 0.35 + (dur == null ? 0.1 : dur * 0.2);
  const titleOk = title >= 0.8, artistOk = artist >= 0.75, durOk = dur == null || dur >= 0.4;
  return { title, artist, album, dur, dDiff, variant, titleOk, artistOk, durOk, ok: titleOk && artistOk && durOk, total };
}
