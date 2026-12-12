// Lyrics come from LRCLIB (free, community-run, no key) at play time, or from a .lrc file the user adds.

export function parseLRC(text) {
  const lines = [];
  let offset = 0;
  for (const raw of text.split(/\r?\n/)) {
    const off = raw.match(/^\[offset:\s*([+-]?\d+)\]/i);
    if (off) { offset = +off[1] / 1000; continue; }
    const stamps = [...raw.matchAll(/\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g)];
    if (!stamps.length) continue;
    const txt = raw.replace(/\[[^\]]*\]/g, "").replace(/<\d+:\d+(?:\.\d+)?>/g, "").trim();
    for (const s of stamps) {
      const frac = s[3] ? +s[3] / Math.pow(10, s[3].length) : 0;
      lines.push({ t: +s[1] * 60 + +s[2] + frac - offset, text: txt });
    }
  }
  return lines.sort((a, b) => a.t - b.t);
}

export async function fetchLyrics(track) {
  if (!track.title || !track.artist || track.artist === "Неизвестный исполнитель") return null;
  const q = new URLSearchParams({ track_name: track.title, artist_name: track.artist });
  if (track.album) q.set("album_name", track.album);
  if (track.duration) q.set("duration", Math.round(track.duration));
  const get = async (url) => { const r = await fetch(url); return r.ok ? r.json() : null; };
  let j = await get("https://lrclib.net/api/get?" + q).catch(() => null);
  if (!j) {
    const s = await get("https://lrclib.net/api/search?" + new URLSearchParams({ track_name: track.title, artist_name: track.artist })).catch(() => null);
    j = Array.isArray(s) ? s.find((x) => x.syncedLyrics) || s[0] : null;
  }
  if (!j) return null;
  if (j.instrumental) return { instrumental: true };
  return { synced: j.syncedLyrics || "", plain: j.plainLyrics || "" };
}
