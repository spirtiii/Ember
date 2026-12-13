// Reads title / artist / album / cover from audio files.
// ID3v2.2-2.4 (mp3) and MP4 atoms (m4a). Everything else falls back to the file name.

const dec = (bytes, enc) => {
  try {
    if (enc === 1 || enc === 2) {
      let le = true, s = 0;
      if (enc === 1 && bytes[0] === 0xfe && bytes[1] === 0xff) { le = false; s = 2; }
      else if (enc === 1 && bytes[0] === 0xff && bytes[1] === 0xfe) s = 2;
      else if (enc === 2) le = false;
      return new TextDecoder(le ? "utf-16le" : "utf-16be").decode(bytes.subarray(s)).replace(/\0+$/g, "");
    }
    return new TextDecoder(enc === 3 ? "utf-8" : "windows-1251").decode(bytes).replace(/\0+$/g, "");
  } catch { return ""; }
};

function syncsafe(b, o) { return (b[o] << 21) | (b[o + 1] << 14) | (b[o + 2] << 7) | b[o + 3]; }

function parseID3(b) {
  const out = {};
  const ver = b[3], size = syncsafe(b, 6) + 10;
  let o = 10;
  if (b[5] & 0x40) o += ver === 4 ? syncsafe(b, 10) : ((b[10] << 24) | (b[11] << 16) | (b[12] << 8) | b[13]) + 4;
  const idLen = ver === 2 ? 3 : 4, hdr = ver === 2 ? 6 : 10;
  while (o + hdr < size && o + hdr < b.length) {
    const id = String.fromCharCode(...b.subarray(o, o + idLen));
    if (!/^[A-Z0-9]+$/.test(id)) break;
    let len = ver === 2 ? (b[o + 3] << 16) | (b[o + 4] << 8) | b[o + 5]
      : ver === 4 ? syncsafe(b, o + 4) : ((b[o + 4] << 24) | (b[o + 5] << 16) | (b[o + 6] << 8) | b[o + 7]);
    const d = b.subarray(o + hdr, o + hdr + len);
    o += hdr + len;
    if (!len) continue;
    const t = (k) => { out[k] = dec(d.subarray(1), d[0]).split("\0")[0].trim(); };
    if (id === "TIT2" || id === "TT2") t("title");
    else if (id === "TPE1" || id === "TP1") t("artist");
    else if (id === "TALB" || id === "TAL") t("album");
    else if (id === "TCON" || id === "TCO") t("genre");
    else if ((id === "APIC" || id === "PIC") && !out.cover) {
      const enc = d[0];
      let p = 1, mime = "image/jpeg";
      if (id === "APIC") { const e = d.indexOf(0, p); mime = dec(d.subarray(p, e), 0) || mime; p = e + 1; }
      else { const f = dec(d.subarray(1, 4), 0).toLowerCase(); if (f === "png") mime = "image/png"; p = 4; }
      p += 1; // picture type
      if (enc === 1 || enc === 2) { while (p < d.length - 1 && !(d[p] === 0 && d[p + 1] === 0)) p += 2; p += 2; }
      else { while (p < d.length && d[p] !== 0) p++; p++; }
      if (!mime.includes("/")) mime = "image/" + mime.toLowerCase();
      out.cover = new Blob([d.slice(p)], { type: mime });
    }
  }
  return out;
}

function parseMP4(b) {
  const out = {}, dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const walk = (s, e, path) => {
    let o = s;
    while (o + 8 <= e) {
      let len = dv.getUint32(o); const type = String.fromCharCode(b[o + 4], b[o + 5], b[o + 6], b[o + 7]);
      if (len < 8 || o + len > e) break;
      const p = path + "/" + type;
      if (["moov", "udta", "ilst"].includes(type)) walk(o + 8, o + len, p);
      else if (type === "meta") walk(o + 12, o + len, p);
      else if (path.endsWith("ilst")) {
        const dataStart = o + 8;
        if (dataStart + 16 <= o + len && String.fromCharCode(...b.subarray(dataStart + 4, dataStart + 8)) === "data") {
          const dl = dv.getUint32(dataStart), flags = dv.getUint32(dataStart + 8) & 0xffffff;
          const payload = b.subarray(dataStart + 16, dataStart + dl);
          const txt = () => new TextDecoder().decode(payload);
          if (type === "©nam") out.title = txt();
          else if (type === "©ART") out.artist = txt();
          else if (type === "©alb") out.album = txt();
          else if (type === "©gen") out.genre = txt();
          else if (type === "covr") out.cover = new Blob([payload.slice()], { type: flags === 14 ? "image/png" : "image/jpeg" });
        }
      }
      o += len;
    }
  };
  walk(0, b.length, "");
  return out;
}

export function fromFilename(name) {
  const base = name.replace(/\.[^.]+$/, "").replace(/_/g, " ").replace(/^\d{1,3}[\s.-]+/, "").trim();
  const m = base.split(/\s+[-–—]\s+/);
  return m.length >= 2 ? { artist: m[0].trim(), title: m.slice(1).join(" - ").trim() } : { title: base };
}

export async function readTags(file) {
  let tags = {};
  try {
    const head = new Uint8Array(await file.slice(0, 10).arrayBuffer());
    if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) {
      const size = syncsafe(head, 6) + 10;
      tags = parseID3(new Uint8Array(await file.slice(0, Math.min(size, 8e6)).arrayBuffer()));
    } else if (String.fromCharCode(...head.subarray(4, 8)) === "ftyp") {
      // moov may be at start or end; read both ends (cheap for typical files)
      const n = Math.min(file.size, 4e6);
      tags = parseMP4(new Uint8Array(await file.slice(0, n).arrayBuffer()));
      if (!tags.title && file.size > n) {
        const tail = new Uint8Array(await file.slice(file.size - n).arrayBuffer());
        const i = findAtom(tail, "moov");
        if (i >= 0) tags = parseMP4(tail.subarray(i - 4));
      }
    }
  } catch { /* fall back to filename */ }
  const fn = fromFilename(file.name);
  return { title: tags.title || fn.title, artist: tags.artist || fn.artist || "Неизвестный исполнитель", album: tags.album || "", genre: (tags.genre || "").replace(/^\(\d+\)/, "").trim(), cover: tags.cover || null };
}

function findAtom(b, name) {
  const c = [...name].map((x) => x.charCodeAt(0));
  for (let i = 4; i < b.length - 4; i++) if (b[i] === c[0] && b[i + 1] === c[1] && b[i + 2] === c[2] && b[i + 3] === c[3]) return i;
  return -1;
}

export function audioDuration(blob) {
  return new Promise((res) => {
    const a = new Audio(), u = URL.createObjectURL(blob);
    const done = (v) => { URL.revokeObjectURL(u); res(v); };
    a.preload = "metadata";
    a.onloadedmetadata = () => done(isFinite(a.duration) ? a.duration : 0);
    a.onerror = () => done(0);
    setTimeout(() => done(0), 8000);
    a.src = u;
  });
}
