// Canonical song data before the file search: the duration is what lets the agent tell
// the original recording from a remix or a cover.
import { searchSongs } from "../catalog.js";
import { getJSON } from "../net.js";
import { score, primaryArtist } from "./match.js";

// Returns the fields it could confirm, plus where they came from.
export async function lookup(song, { signal } = {}) {
  const out = { from: [] };
  try {
    const res = await searchSongs(`${primaryArtist(song.artist)} ${song.title}`, 10);
    const best = res.map((s) => ({ s, m: score(song, { ...s, duration: song.duration ? s.duration : 0 }) }))
      .filter((x) => x.m.titleOk && x.m.artistOk).sort((a, b) => b.m.total - a.m.total)[0]?.s;
    if (best) {
      Object.assign(out, { duration: best.duration, album: best.album, cover: best.cover, buy: best.buy, genre: best.genre, year: best.year });
      out.from.push("iTunes");
    }
  } catch {}
  if (signal?.aborted) return out;
  if (!out.duration) {
    try {
      const q = `recording:"${song.title.replace(/"/g, "")}" AND artist:"${primaryArtist(song.artist).replace(/"/g, "")}"`;
      const d = await getJSON("https://musicbrainz.org/ws/2/recording?" + new URLSearchParams({ query: q, fmt: "json", limit: "5" }), { signal, timeout: 10000 });
      const r = (d.recordings || []).find((x) => x.length && +x.score >= 90);
      if (r) { out.duration = r.length / 1000; out.album ||= r.releases?.[0]?.title || ""; out.from.push("MusicBrainz"); }
    } catch {}
  }
  return out;
}
