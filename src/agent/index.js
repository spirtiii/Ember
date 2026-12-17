// Music Search Agent.
// For every wanted song: checks the library, confirms metadata in music catalogs, searches every source,
// matches title / artist / duration, checks the licence and that the file really is there, downloads the best
// allowed file, verifies it plays and saves it on the device. When downloading is not allowed but the source
// lets people listen, it saves the listening link instead. Every step shown to the user is a real action.
import { db } from "../db.js";
import { downloadAudio, audioDuration, fileUrl, deleteFile, isNative } from "../platform.js";
import { probe, getImage } from "../net.js";
import { SOURCES, listenLinks } from "./sources.js";
import { lookup } from "./metadata.js";
import { norm, jobKey, score, primaryArtist } from "./match.js";

export { norm, jobKey, primaryArtist, SOURCES };

export const STAGES = [
  { id: "init", label: "Initializing search…", ru: "Проверяю медиатеку и сеть" },
  { id: "catalogs", label: "Searching music catalogs…", ru: "Уточняю метаданные в каталогах" },
  { id: "sources", label: "Checking available sources…", ru: "Ищу файлы в источниках" },
  { id: "match", label: "Matching metadata…", ru: "Сверяю название, исполнителя и длительность" },
  { id: "perms", label: "Verifying download permissions…", ru: "Проверяю лицензию и доступность файла" },
  { id: "select", label: "Selecting audio file…", ru: "Выбираю лучший файл" },
  { id: "download", label: "Downloading…", ru: "Скачиваю" },
  { id: "save", label: "Saving locally…", ru: "Сохраняю на устройство" },
  { id: "done", label: "Completed.", ru: "Готово" }
];
export const STATUS = {
  queued: "В очереди", offline: "Ждёт сеть", running: "Ищет", completed: "Скачано", linked: "Только онлайн",
  notfound: "Не найдено", error: "Ошибка", cancelled: "Отменено"
};
export const ACTIVE = ["queued", "offline", "running"];
const RETRY_NOTFOUND_MS = 10 * 60e3;      // on reconnect: retry songs not found more than 10 minutes ago
const RETRY_ON_START_MS = 6 * 3600e3;     // on app start: retry songs not found more than 6 hours ago

let jobs = [], hist = [], hooks = {}, running = false, cur = null, ready;
const readyP = new Promise((r) => (ready = r));
const subs = new Set();
export const onJobs = (f) => { subs.add(f); return () => subs.delete(f); };
const emit = (j) => subs.forEach((f) => { try { f(j); } catch {} });
let saveT = 0;
const save = () => { clearTimeout(saveT); saveT = setTimeout(() => { db.put("kv", jobs, "jobs").catch(() => {}); db.put("kv", hist, "history").catch(() => {}); }, 250); };
const abortErr = () => Object.assign(new Error("Отменено"), { name: "AbortError" });
export const mb = (b) => (b / 1048576).toFixed(b >= 1048576 * 100 ? 0 : 1) + " МБ";
const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;
const pct = (v) => Math.round(v * 100) + "%";

export const allJobs = () => jobs;
export const history = () => hist;
export const jobFor = (id) => jobs.find((j) => j.id === id);
export const current = () => cur?.job || null;
// A library track keeps its cover as a Blob; jobs only keep picture URLs.
const coverUrlOf = (song) => (typeof song.cover === "string" ? song.cover : "") || (typeof song.coverUrl === "string" ? song.coverUrl : "");

/* ---------- start ---------- */
// hooks: findExisting(job) -> track with a file on this device | null; save(job, track) -> stores the track
export async function initAgent(h) {
  hooks = h;
  jobs = (await db.get("kv", "jobs").catch(() => null)) || [];
  hist = (await db.get("kv", "history").catch(() => null)) || [];
  const old = { waiting: "queued", searching: "queued", checking: "queued", downloading: "queued" };
  for (const j of jobs) {
    if (old[j.status]) j.status = old[j.status];
    j.steps ||= [];
    if (typeof j.cover !== "string") j.cover = "";
    if (j.status === "running") { j.status = "queued"; step(j, "Приложение было закрыто во время поиска, начинаю заново", "warn"); }
    if (j.status === "queued") j.queuedAt ||= j.created || Date.now();
  }
  addEventListener("online", onOnline);
  addEventListener("offline", () => emit(null));
  if (navigator.onLine) requeue((j) => j.status === "offline" || (["notfound", "error"].includes(j.status) && Date.now() - (j.lastRun || 0) > RETRY_ON_START_MS), "Повторный поиск при запуске");
  save(); emit(null); ready(); run();
}

function onOnline() {
  requeue((j) => j.status === "offline" || j.status === "error" || (j.status === "notfound" && Date.now() - (j.lastRun || 0) > RETRY_NOTFOUND_MS), "Интернет появился, повторяю поиск");
  run();
}
function requeue(pred, why) {
  for (const j of jobs) if (pred(j)) { j.status = "queued"; j.queuedAt = Date.now(); step(j, why, "info"); }
  save(); emit(null);
}

/* ---------- queue API ---------- */
// Called when a song is added to favourites or a playlist (trigger = "fav" | "playlist" | "import" | "manual").
export async function want(song, { trigger = "manual" } = {}) {
  await readyP;
  const id = jobKey(song.title, song.artist);
  let j = jobFor(id);
  if (j && ACTIVE.includes(j.status)) return j;
  const existing = await hooks.findExisting?.({ ...song, id });
  if (j && j.status === "linked" && trigger !== "manual") return j;
  if (!j) {
    j = { id, title: song.title, artist: song.artist, album: song.album || "", duration: song.duration || 0, cover: coverUrlOf(song),
      buy: song.buy || "", genre: song.genre || "", created: Date.now(), attempts: 0, steps: [] };
    jobs.unshift(j);
  }
  j.trigger = trigger;
  if (existing) {
    // never download the same song twice
    j.trackId = existing.id; j.status = "completed"; j.stage = "done"; j.steps = [];
    step(j, "Файл уже есть в медиатеке, повторная загрузка не нужна", "good");
    save(); emit(j); return j;
  }
  enqueue(j, { fav: "Добавлено в избранное, поиск запущен автоматически", playlist: "Добавлено в плейлист, поиск запущен автоматически",
    import: "Из импортированного плейлиста", manual: "Поиск запущен вручную" }[trigger] || "Добавлено в очередь");
  return j;
}
function enqueue(j, why) {
  Object.assign(j, { status: navigator.onLine ? "queued" : "offline", stage: null, queuedAt: Date.now(), startedAt: 0, finishedAt: 0, steps: [], progress: 0, bytes: 0, total: 0, source: "" });
  step(j, why, "info");
  if (!navigator.onLine) step(j, "Нет интернета: поиск начнётся, когда сеть появится", "warn");
  save(); emit(j); run();
}
export function retry(id) { const j = jobFor(id); if (j && !ACTIVE.includes(j.status)) enqueue(j, "Повторный поиск"); }
export function retryFailed() { for (const j of jobs) if (["notfound", "error", "cancelled"].includes(j.status)) enqueue(j, "Повторный поиск"); }
export function cancel(id) {
  const j = jobFor(id); if (!j) return;
  if (cur?.job === j) { cur.ctl.abort(); step(j, "Отменяю…", "warn"); emit(j); return; }
  if (j.status === "queued" || j.status === "offline") finish(j, "cancelled", "Отменено до начала поиска");
}
export function remove(id) { cancel(id); jobs = jobs.filter((j) => j.id !== id); save(); emit(null); }
export function clearFinished() { jobs = jobs.filter((j) => !["completed", "cancelled"].includes(j.status)); save(); emit(null); }
// The user deleted the file (or the whole entry): the job no longer says "downloaded" / "link saved".
export function fileRemoved(id, hasLink) {
  const j = jobFor(id); if (!j || !["completed", "linked"].includes(j.status) || (j.status === "linked" && hasLink)) return;
  j.status = hasLink ? "linked" : "cancelled";
  step(j, hasLink ? "Файл удалён с устройства, осталась ссылка для прослушивания" : "Файл удалён с устройства", "muted");
  save(); emit(j);
}
export function clearHistory() { hist = []; save(); emit(null); }

/* ---------- log ---------- */
function step(j, text, kind = "info") {
  j.steps.push({ t: Date.now(), text, kind, stage: j.stage || "" });
  if (j.steps.length > 80) j.steps.splice(0, j.steps.length - 80);
  j.updated = Date.now();
}
function stage(j, id, signal) {
  if (signal?.aborted) throw abortErr();
  j.stage = id; (j.stageAt ||= {})[id] = Date.now();
  save(); emit(j);
}
function finish(j, status, text, kind) {
  j.status = status; j.finishedAt = j.lastRun = Date.now(); j.source = "";
  if (status === "completed") { j.stage = "done"; j.stageAt.done = Date.now(); }
  if (["notfound", "linked", "error"].includes(status)) j.links = listenLinks(j);
  step(j, text, kind || (status === "completed" ? "good" : status === "linked" ? "warn" : status === "cancelled" ? "muted" : "bad"));
  if (j.startedAt) {
    hist.unshift({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), jobId: j.id, title: j.title, artist: j.artist, cover: j.cover,
      started: j.startedAt, ended: j.finishedAt, status, origin: j.origin || "", size: j.size || 0, format: j.format || "", found: j.found || 0,
      matched: j.matched || 0, note: text, trigger: j.trigger || "" });
    if (hist.length > 300) hist.length = 300;
  }
  save(); emit(j);
}

/* ---------- runner ---------- */
async function run() {
  if (running) return;
  running = true;
  try {
    for (;;) {
      const j = jobs.filter((x) => x.status === "queued").sort((a, b) => (a.queuedAt || 0) - (b.queuedAt || 0))[0];
      if (!j) break;
      if (!navigator.onLine) { j.status = "offline"; step(j, "Нет интернета: продолжу, когда сеть появится", "warn"); save(); emit(j); continue; }
      await process(j);
    }
  } finally { running = false; }
}

const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(what + " не ответил за " + ms / 1000 + " с")), ms))]);
const extFor = (k) => ({ mp3: "mp3", ogg: "ogg", flac: "flac", wav: "wav", m4a: "m4a", aac: "aac" }[k] || "mp3");
const fileName = (j, kind) => "ag-" + (norm(j.artist).slice(0, 24) + "-" + norm(j.title).slice(0, 36)).replace(/[^a-z0-9а-яё-]+/gi, "_") + "-" + Date.now().toString(36) + "." + extFor(kind);

async function process(j) {
  const ctl = new AbortController(), signal = ctl.signal;
  cur = { job: j, ctl };
  Object.assign(j, { status: "running", startedAt: Date.now(), finishedAt: 0, attempts: (j.attempts || 0) + 1, stageAt: {}, steps: j.steps.slice(-3),
    progress: 0, bytes: 0, total: 0, size: 0, format: "", origin: "", found: 0, matched: 0, source: "", links: null });
  try {
    if (j.linkUrl) return await fromLinkRun(j, signal);

    /* 1. init */
    stage(j, "init", signal);
    step(j, `Запрос: «${j.artist} — ${j.title}»${j.duration ? ", " + fmt(j.duration) : ""}`, "info");
    if (!navigator.onLine) throw new Error("offline");
    const existing = await hooks.findExisting?.(j);
    if (existing) { j.trackId = existing.id; return finish(j, "completed", "Файл уже есть в медиатеке, повторная загрузка не нужна"); }
    step(j, "В медиатеке этого файла нет", "muted");

    /* 2. catalogs */
    stage(j, "catalogs", signal);
    j.source = "iTunes · MusicBrainz"; emit(j);
    const meta = await withTimeout(lookup(j, { signal }), 25000, "Каталог");
    if (meta.from.length) {
      if (!j.duration && meta.duration) j.duration = meta.duration;
      for (const k of ["album", "cover", "buy", "genre"]) if (!j[k] && meta[k]) j[k] = meta[k];
      step(j, `${meta.from.join(" + ")}: ${[j.duration && "длительность " + fmt(j.duration), j.album && "альбом «" + j.album + "»"].filter(Boolean).join(", ") || "песня найдена"}`, "good");
    } else step(j, "Каталоги не подтвердили песню: сверка пойдёт без эталонной длительности", "warn");

    /* 3. sources */
    stage(j, "sources", signal);
    const cands = [];
    for (const src of SOURCES) {
      if (signal.aborted) throw abortErr();
      const why = src.unavailable();
      if (why) { step(j, `${src.name}: пропущен, ${why}`, "muted"); continue; }
      j.source = src.name; emit(j);
      try {
        const found = await withTimeout(src.find(j, { signal }), 25000, src.name);
        step(j, `${src.name}: найдено файлов ${found.length}`, found.length ? "info" : "muted");
        cands.push(...found);
      } catch (e) {
        if (signal.aborted) throw abortErr();
        step(j, `${src.name}: ${e.message}`, "warn");
      }
      emit(j);
    }
    j.source = ""; j.found = cands.length;
    if (!cands.length) return finish(j, "notfound", "Ни в одном источнике этой песни нет. Сохранил ссылки, где её можно послушать");

    /* 4. match */
    stage(j, "match", signal);
    const scored = cands.map((c) => ({ c, m: score(j, c) })).sort((a, b) => b.m.total - a.m.total || (!!b.c.download - !!a.c.download) || ((a.c.rank || 9) - (b.c.rank || 9)));
    for (const { c, m } of scored.slice(0, 6)) {
      const bits = [`название ${pct(m.title)}`, `исполнитель ${pct(m.artist)}`,
        m.dur == null ? "длительность ?" : `длительность ${m.durOk ? "✓" : "✗"} ${fmt(c.duration)}`, m.variant ? "другая версия" : "", c.format].filter(Boolean);
      step(j, `${c.source}: «${c.artist} — ${c.title}» · ${bits.join(" · ")}`, m.ok ? "good" : "muted");
    }
    const matched = scored.filter((x) => x.m.ok);
    j.matched = matched.length;
    if (!matched.length) return finish(j, "notfound", `Найдено ${cands.length} файлов, но ни один не совпал с песней. Сохранил ссылки, где её можно послушать`);
    step(j, `Совпадений: ${matched.length} из ${cands.length}`, "good");

    /* 5. permissions + availability */
    stage(j, "perms", signal);
    const seen = new Set();
    for (const { c } of matched.slice(0, 8)) { const k = c.source + c.why; if (seen.has(k)) continue; seen.add(k); step(j, `${c.source}: ${c.why}`, c.download ? "good" : "muted"); }
    let choice = null;
    for (const x of matched.filter((y) => y.c.download).slice(0, 4)) {
      j.source = x.c.source; step(j, `${x.c.source}: проверяю, что файл на месте…`, "info"); emit(j);
      try {
        const p = await probe(x.c.download, { signal });
        if (p.ok) { choice = { ...x, probe: p }; step(j, `Файл доступен: ${p.kind.toUpperCase()}${p.size ? ", " + mb(p.size) : ""}`, "good"); break; }
        step(j, `Файл недоступен: ${p.status >= 400 ? "сервер ответил " + p.status : "сервер отдал не аудиофайл"}`, "warn");
      } catch (e) {
        if (signal.aborted) throw abortErr();
        step(j, `${x.c.source}: ${e.message}`, "warn");
      }
    }
    j.source = "";
    if (!choice) {
      const st = matched.find((x) => x.c.stream);
      if (st) return await saveLink(j, st, signal);
      return finish(j, "notfound", `Песня есть (${matched[0].c.source}), но ${matched[0].c.why}. Сохранил ссылки, где её можно послушать`);
    }

    /* 6. select */
    stage(j, "select", signal);
    const c = choice.c;
    Object.assign(j, { origin: c.source, format: (choice.probe.kind || c.kind).toUpperCase(), size: choice.probe.size || c.size || 0, licence: c.licence, page: c.page });
    step(j, `Выбран файл: ${c.source} · ${j.format}${j.size ? " · " + mb(j.size) : ""} · совпадение ${pct(choice.m.total)} · ${c.why}`, "good");

    /* 7. download */
    stage(j, "download", signal);
    j.source = c.source;
    const t0 = Date.now();
    let last = 0;
    const res = await downloadAudio(c.download, fileName(j, choice.probe.kind || c.kind), {
      signal, kind: choice.probe.kind || c.kind,
      onProgress: (got, total) => {
        j.bytes = got; j.total = total || j.size || 0; j.progress = j.total ? Math.min(1, got / j.total) : 0;
        if (Date.now() - last > 200) { last = Date.now(); emit(j); }
      }
    });
    j.size = res.size; j.bytes = j.total = res.size; j.progress = 1;
    step(j, `Скачано ${mb(res.size)} за ${((Date.now() - t0) / 1000).toFixed(1)} с`, "good");

    /* 8. save */
    stage(j, "save", signal);
    const dur = await audioDuration(res.audio || await fileUrl(res.file));
    if (!dur) { if (res.file) await deleteFile(res.file); throw new Error("скачанный файл не воспроизводится на этом устройстве"); }
    step(j, `Файл проверен: воспроизводится, длительность ${fmt(dur)}`, "good");
    const coverUrl = j.cover || c.cover || "";
    const cover = await getImage(coverUrl);
    if (cover) step(j, "Обложка сохранена на устройство", "good");
    const track = {
      id: j.trackId || "ag:" + j.id, source: "agent", origin: c.source, title: j.title, artist: j.artist, album: j.album || c.album || "",
      duration: dur, coverUrl, size: res.size, format: j.format, license: c.licence, page: c.page, stream: c.stream || "", genre: j.genre || "",
      wantKey: j.id, foundAs: `${c.artist} — ${c.title}`, ...(res.audio ? { audio: res.audio } : { file: res.file }), ...(cover ? { cover } : {})
    };
    await hooks.save(j, track);
    j.trackId = track.id;
    finish(j, "completed", isNative ? "Сохранено в память телефона и добавлено в медиатеку" : "Сохранено в хранилище браузера (IndexedDB) и добавлено в медиатеку");
  } catch (e) {
    if (e.name === "AbortError" || signal.aborted) finish(j, "cancelled", "Поиск отменён");
    else if (!navigator.onLine || e.message === "offline" || e.message === "Нет интернета") {
      j.status = "offline"; j.source = ""; j.lastRun = Date.now();
      step(j, "Пропал интернет: продолжу, когда сеть появится", "warn"); save(); emit(j);
    } else finish(j, "error", "Ошибка: " + (e.message || e));
  } finally { cur = null; }
}

// Download not allowed, but the source lets people listen: keep the listening link in the library.
async function saveLink(j, x, signal) {
  stage(j, "select", signal);
  const c = x.c;
  step(j, `Скачивание запрещено (${c.why}). Сохраняю ссылку для прослушивания: ${c.source}`, "warn");
  const coverUrl = j.cover || c.cover || "";
  const cover = await getImage(coverUrl);
  Object.assign(j, { origin: c.source, licence: c.licence, page: c.page });
  const track = {
    id: j.trackId || "ag:" + j.id, source: "agent", origin: c.source, title: j.title, artist: j.artist, album: j.album || "",
    duration: c.duration || j.duration || 0, coverUrl, stream: c.stream, online: true, license: c.licence, page: c.page, genre: j.genre || "",
    wantKey: j.id, foundAs: `${c.artist} — ${c.title}`, ...(cover ? { cover } : {})
  };
  await hooks.save(j, track);
  j.trackId = track.id;
  finish(j, "linked", "Ссылка сохранена в медиатеке: песню можно слушать онлайн");
}

/* ---------- "add by link": a file the user is allowed to download (artist site, bought track) ---------- */
export function fromLink(song, url) {
  const id = jobKey(song.title, song.artist);
  let j = jobFor(id);
  if (j && cur?.job === j) return j;
  if (!j) { j = { id, title: song.title, artist: song.artist, album: song.album || "", duration: song.duration || 0, cover: coverUrlOf(song), buy: song.buy || "", created: Date.now(), steps: [] }; jobs.unshift(j); }
  j.linkUrl = url; j.trigger = "link";
  enqueue(j, "Загрузка по ссылке: " + url.replace(/^https?:\/\//, "").slice(0, 70));
  return j;
}
async function fromLinkRun(j, signal) {
  const url = j.linkUrl; delete j.linkUrl;
  stage(j, "init", signal);
  step(j, "Источник — твоя ссылка, поиск по каталогам не нужен", "muted");
  stage(j, "perms", signal);
  j.source = url.replace(/^https?:\/\//, "").split("/")[0]; emit(j);
  const p = await probe(url, { signal });
  if (!p.ok) return finish(j, "error", p.status >= 400 ? `Сервер ответил ${p.status}` : "По ссылке не аудиофайл. Нужна прямая ссылка на mp3, m4a, flac, ogg или wav");
  step(j, `Файл доступен: ${p.kind.toUpperCase()}${p.size ? ", " + mb(p.size) : ""}`, "good");
  stage(j, "select", signal);
  Object.assign(j, { origin: "ссылка", format: p.kind.toUpperCase(), size: p.size || 0, page: url });
  stage(j, "download", signal);
  let last = 0;
  const res = await downloadAudio(url, fileName(j, p.kind), { signal, kind: p.kind,
    onProgress: (got, total) => { j.bytes = got; j.total = total || j.size; j.progress = j.total ? got / j.total : 0; if (Date.now() - last > 200) { last = Date.now(); emit(j); } } });
  j.size = res.size; j.progress = 1;
  stage(j, "save", signal);
  const dur = await audioDuration(res.audio || await fileUrl(res.file));
  if (!dur) { if (res.file) await deleteFile(res.file); return finish(j, "error", "Файл не воспроизводится на этом устройстве"); }
  const cover = await getImage(j.cover);
  const track = { id: j.trackId || "ag:" + j.id, source: "agent", origin: "ссылка", title: j.title, artist: j.artist, album: j.album || "", duration: dur,
    coverUrl: j.cover || "", size: res.size, format: j.format, page: url, wantKey: j.id, ...(res.audio ? { audio: res.audio } : { file: res.file }), ...(cover ? { cover } : {}) };
  await hooks.save(j, track);
  j.trackId = track.id;
  finish(j, "completed", "Сохранено в медиатеку");
}
