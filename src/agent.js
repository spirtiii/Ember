// Music Search Agent.
// For every wanted song it searches sources where the download permission can actually be checked,
// compares title / artist / duration / format, checks the licence, downloads the best file and reports
// every real step. It never touches DRM services, private APIs or sites without a clear licence.
import { db } from "./db.js";
import { getJSON } from "./net.js";
import * as J from "./jamendo.js";
import { downloadAudio } from "./platform.js";

export const STATUS = {
  waiting: "Ожидает", searching: "Ищет", checking: "Проверяет", downloading: "Скачивает",
  completed: "Готово", notfound: "Не найдено", error: "Ошибка"
};

let jobs = [];          // newest first
let running = false, onDone = null;
const subs = new Set();
export const onJobs = (f) => { subs.add(f); return () => subs.delete(f); };
const emit = (job) => subs.forEach((f) => f(job));
const save = () => db.put("kv", jobs.map(({ live, ...j }) => j), "jobs").catch(() => {});

export const norm = (s) => (s || "").toLowerCase()
  .replace(/\((feat|ft|with|prod)[^)]*\)|\[(feat|ft)[^\]]*\]|\s(feat|ft)\.?\s.*$/g, "")
  .replace(/\s-\s.*(remaster|version|edit|mix).*$/g, "").replace(/\((.*?(remaster|version|edit|radio).*?)\)/g, "")
  .replace(/[^\p{L}\p{N}]+/gu, "");
export const jobKey = (title, artist) => norm(title) + "|" + norm((artist || "").split(/[;,&]| x | feat/i)[0]);

export async function initAgent(completeHook) {
  onDone = completeHook;
  jobs = ((await db.get("kv", "jobs").catch(() => null)) || []);
  // a job that was mid-flight when the app closed starts over
  for (const j of jobs) if (["searching", "checking", "downloading"].includes(j.status)) { j.status = "waiting"; step(j, "Приложение было закрыто, начинаю заново", "info"); }
  addEventListener("online", run);
  run();
}

export const allJobs = () => jobs;
export const jobFor = (key) => jobs.find((j) => j.id === key);

// Called when a song from search is added to favourites or a playlist.
export function want(song) {
  const id = jobKey(song.title, song.artist);
  let j = jobFor(id);
  if (j && j.status !== "error" && j.status !== "notfound") return j;
  if (!j) {
    j = { id, title: song.title, artist: song.artist, album: song.album || "", duration: song.duration || 0,
      cover: song.cover || "", buy: song.buy || "", genre: song.genre || "", status: "waiting", steps: [], created: Date.now() };
    jobs.unshift(j);
  }
  j.status = "waiting"; j.steps = []; j.error = ""; j.progress = 0;
  step(j, "Добавлено в очередь агента", "info");
  save(); emit(j); run();
  return j;
}
export function retry(id) { const j = jobFor(id); if (j) want(j); }
export function remove(id) { jobs = jobs.filter((j) => j.id !== id); save(); emit(null); }
export function clearFinished() { jobs = jobs.filter((j) => !["completed"].includes(j.status)); save(); emit(null); }

function step(j, text, kind = "info") {
  j.steps.push({ t: Date.now(), text, kind });
  if (j.steps.length > 40) j.steps.splice(0, j.steps.length - 40);
  j.updated = Date.now();
}
function set(j, status, text, kind) { j.status = status; if (text) step(j, text, kind); save(); emit(j); }

async function run() {
  if (running) return;
  running = true;
  try {
    for (;;) {
      const j = [...jobs].reverse().find((x) => x.status === "waiting");
      if (!j) break;
      if (!navigator.onLine) { step(j, "Нет интернета — продолжу, когда сеть появится", "warn"); save(); emit(j); break; }
      await process(j);
    }
  } finally { running = false; }
}

/* ---------- matching ---------- */
function score(j, c) {
  const t = norm(j.title), a = norm(j.artist.split(/[;,&]| x | feat/i)[0]);
  const ct = norm(c.title), ca = norm(c.artist);
  const titleOk = ct === t || (t.length > 3 && (ct.includes(t) || t.includes(ct)) && Math.min(ct.length, t.length) / Math.max(ct.length, t.length) > 0.6);
  const artistOk = !!a && (ca === a || ca.includes(a) || a.includes(ca));
  let durOk = true, dDiff = null;
  if (j.duration && c.duration) { dDiff = Math.abs(j.duration - c.duration); durOk = dDiff <= Math.max(4, j.duration * 0.03); }
  return { titleOk, artistOk, durOk, dDiff, ok: titleOk && artistOk && durOk, value: (titleOk ? 4 : 0) + (artistOk ? 4 : 0) + (durOk ? 2 : 0) - (dDiff || 0) / 60 };
}
const fmtDur = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;

/* ---------- sources ---------- */
const SOURCES = [
  {
    name: "Jamendo",
    async find(j) {
      if (!J.hasKey()) throw new Error("не настроен ключ");
      const res = await J.searchExact(j.title, j.artist);
      return res.map((t) => ({
        source: "Jamendo", title: t.title, artist: t.artist, duration: t.duration, format: "MP3",
        allowed: !!t.download, licence: t.license ? "Creative Commons" : "", url: t.download, track: t,
        why: t.download ? "автор разрешил скачивание (Creative Commons)" : "автор запретил скачивание"
      }));
    }
  },
  {
    name: "Internet Archive",
    async find(j) {
      const q = (s) => '"' + s.replace(/["\\]/g, " ") + '"';
      const query = `mediatype:(audio) AND (licenseurl:*creativecommons.org* OR licenseurl:*publicdomain*) AND creator:(${q(j.artist.split(/[;,&]/)[0])}) AND (title:(${q(j.title)}) OR ${q(j.title)})`;
      const s = await getJSON("https://archive.org/advancedsearch.php?" + new URLSearchParams({ q: query, "fl[]": "identifier", rows: "6", output: "json" }));
      const ids = (s.response?.docs || []).map((d) => d.identifier);
      const out = [];
      for (const id of ids) {
        const m = await getJSON("https://archive.org/metadata/" + encodeURIComponent(id)).catch(() => null);
        if (!m?.files) continue;
        const lic = String(m.metadata?.licenseurl || "");
        const allowed = /creativecommons\.org|publicdomain/i.test(lic);
        const creator = [].concat(m.metadata?.creator || "")[0];
        const pick = { "VBR MP3": 1, "MP3": 2, "128Kbps MP3": 3, "Ogg Vorbis": 4, "Flac": 5, "24bit Flac": 6, "Apple Lossless Audio": 7, "WAVE": 8 };
        for (const f of m.files) {
          if (!pick[f.format]) continue;
          const len = typeof f.length === "string" && f.length.includes(":") ? f.length.split(":").reduce((a, b) => a * 60 + +b, 0) : +f.length || 0;
          out.push({
            source: "Internet Archive", title: f.title || f.name.replace(/\.[^.]+$/, "").replace(/^\d+[\s._-]+/, ""), artist: f.creator || f.artist || creator || "",
            duration: len, format: f.format.replace("VBR ", ""), rank: pick[f.format], size: +f.size || 0,
            allowed, licence: lic.replace(/^https?:\/\//, ""), why: allowed ? "лицензия " + lic.replace(/^https?:\/\/(www\.)?/, "") : "нет свободной лицензии",
            url: `https://archive.org/download/${encodeURIComponent(id)}/${f.name.split("/").map(encodeURIComponent).join("/")}`,
            item: id, file: f.name, cover: `https://archive.org/services/img/${encodeURIComponent(id)}`
          });
        }
      }
      return out;
    }
  },
  {
    name: "ccMixter",
    async find(j) {
      const d = await getJSON("https://ccmixter.org/api/query?" + new URLSearchParams({ f: "json", search: j.artist + " " + j.title, search_type: "all", limit: "8" }));
      const out = [];
      for (const u of Array.isArray(d) ? d : []) {
        const lic = String(u.license_url || "");
        for (const f of u.files || []) {
          if (!/mp3|ogg|flac/i.test(f.file_format_info?.["default-ext"] || f.file_name || "")) continue;
          const ps = f.file_format_info?.ps || "";
          const len = ps.includes(":") ? ps.split(":").reduce((a, b) => a * 60 + +b, 0) : 0;
          out.push({
            source: "ccMixter", title: u.upload_name, artist: u.user_real_name || u.user_name, duration: len,
            format: (f.file_format_info?.["default-ext"] || "mp3").toUpperCase(), size: +f.file_rawsize || 0,
            allowed: /creativecommons\.org/i.test(lic) && !!f.download_url, licence: lic.replace(/^https?:\/\//, ""),
            why: /creativecommons\.org/i.test(lic) ? "лицензия " + lic.replace(/^https?:\/\/(www\.)?/, "") : "нет свободной лицензии",
            url: f.download_url, page: u.file_page_url
          });
        }
      }
      return out;
    }
  }
];

export const bandcampUrl = (j) => "https://bandcamp.com/search?item_type=t&q=" + encodeURIComponent(j.artist + " " + j.title);

async function process(j) {
  set(j, "searching", `Ищу «${j.artist} — ${j.title}»`, "info");
  step(j, "Bandcamp: открытого API нет, поиск откроется у тебя кнопкой «Bandcamp»", "muted");
  const candidates = [];
  for (const src of SOURCES) {
    step(j, `Источник ${src.name}: поиск`, "info"); emit(j);
    try {
      const found = await src.find(j);
      step(j, `${src.name}: вариантов ${found.length}`, found.length ? "info" : "muted"); emit(j);
      candidates.push(...found);
    } catch (e) {
      step(j, `${src.name}: ${e.message}`, "warn"); emit(j);
    }
  }
  if (!candidates.length) return set(j, "notfound", "Ни в одном источнике с разрешённым скачиванием этого трека нет", "bad");

  set(j, "checking", "Проверяю совпадения", "info");
  const checked = candidates.map((c) => ({ c, s: score(j, c) })).sort((a, b) => b.s.value - a.s.value);
  let best = null;
  for (const { c, s } of checked.slice(0, 6)) {
    const bits = [s.titleOk ? "название ✓" : "название ✗", s.artistOk ? "исполнитель ✓" : "исполнитель ✗",
      s.dDiff == null ? "длительность ?" : s.durOk ? `длительность ✓ (${fmtDur(c.duration)})` : `длительность ✗ (${fmtDur(c.duration)})`, c.format, c.allowed ? "скачивание ✓" : "скачивание ✗"];
    step(j, `${c.source}: «${c.artist} — ${c.title}» · ${bits.join(" · ")}`, s.ok && c.allowed ? "good" : "muted");
    if (!best && s.ok && c.allowed && c.url) best = c;
  }
  emit(j);
  if (!best) {
    const near = checked.find(({ s }) => s.ok);
    return set(j, "notfound", near ? `Трек найден (${near.c.source}), но ${near.c.why}` : "Подходящего трека с разрешённым скачиванием нет", "bad");
  }

  step(j, `Выбран: ${best.source}, ${best.format}${best.size ? ", " + (best.size / 1048576).toFixed(1) + " МБ" : ""} — ${best.why}`, "good");
  set(j, "downloading", "Скачиваю файл", "info");
  try {
    const ext = /flac/i.test(best.format) ? "flac" : /ogg/i.test(best.format) ? "ogg" : /wav/i.test(best.format) ? "wav" : /lossless/i.test(best.format) ? "m4a" : "mp3";
    const name = "agent-" + j.id.replace(/[^a-z0-9]+/gi, "_").slice(0, 60) + "." + ext;
    let last = 0;
    const res = await downloadAudio(best.url, name, (p) => { j.progress = p; if (Date.now() - last > 300) { last = Date.now(); emit(j); } });
    step(j, "Файл скачан", "good");
    const base = best.track ? { ...best.track } : {
      id: best.item ? "ia:" + best.item + "/" + best.file : "cc:" + best.url, source: best.item ? "archive" : "ccmixter", title: best.title, artist: best.artist || j.artist,
      album: j.album, duration: best.duration || j.duration, coverUrl: j.cover || best.cover, license: best.licence,
      page: best.page || (best.item ? "https://archive.org/details/" + best.item : "")
    };
    if (!base.coverUrl && j.cover) base.coverUrl = j.cover;
    if (j.genre) base.genre = j.genre;
    const track = { ...base, ...res, wantKey: j.id, size: res.audio?.size || res.size || best.size || 0 };
    await onDone?.(j, track);
    j.trackId = track.id; j.source = best.source; j.progress = 1;
    set(j, "completed", "Сохранено в медиатеку", "good");
  } catch (e) {
    set(j, "error", "Не удалось скачать: " + (e.message || e), "bad");
  }
}

// "Добавить по ссылке": the user gives a direct link to a file they are allowed to download.
export async function fromLink(song, url) {
  const id = jobKey(song.title, song.artist);
  let j = jobFor(id);
  if (!j) { j = { id, title: song.title, artist: song.artist, album: song.album || "", duration: song.duration || 0, cover: song.cover || "", buy: song.buy || "", steps: [], created: Date.now() }; jobs.unshift(j); }
  j.steps = []; j.error = ""; j.progress = 0;
  set(j, "downloading", "Скачиваю по твоей ссылке: " + url.replace(/^https?:\/\//, "").slice(0, 60), "info");
  try {
    const ext = (url.split("?")[0].match(/\.(mp3|m4a|flac|ogg|opus|wav)$/i) || [, "mp3"])[1].toLowerCase();
    const res = await downloadAudio(url, "link-" + id.replace(/[^a-z0-9]+/gi, "_").slice(0, 60) + "." + ext, (p) => { j.progress = p; emit(j); });
    if (res.audio && !/^audio\/|octet-stream/.test(res.audio.type || "audio/")) throw new Error("по ссылке не аудиофайл");
    const track = { id: "url:" + Date.now().toString(36), source: "link", title: song.title, artist: song.artist, album: song.album || "",
      duration: song.duration || 0, coverUrl: song.cover || "", page: url, ...res, wantKey: id, size: res.audio?.size || res.size || 0 };
    await onDone?.(j, track);
    j.trackId = track.id; j.source = "ссылка"; j.progress = 1;
    set(j, "completed", "Сохранено в медиатеку", "good");
  } catch (e) {
    set(j, "error", "Не удалось скачать по ссылке: " + (e.message || e) + ". Нужна прямая ссылка на файл", "bad");
  }
}
