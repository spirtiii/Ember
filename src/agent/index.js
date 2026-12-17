// Music Search Agent with an autonomous Web Agent.
// For every wanted song: checks the library, confirms metadata in music catalogs, then
//  LEVEL 1  asks web search engines and open music archives for pages and records,
//  LEVEL 2  opens the found pages one by one (URL queue, robots.txt, per-site rate limits, cache),
//  LEVEL 3  reads each page: schema.org / Open Graph metadata, <audio> players, links to files, licence,
//  LEVEL 4  matches title / artist / album / duration,
//  LEVEL 5  checks permission to download and that the file is really there,
//  LEVEL 6  downloads, verifies playback and stores the file locally.
// When downloading is not allowed but listening is, it saves the listening link. Every logged action is a real request.
import { db } from "../db.js";
import { downloadAudio, audioDuration, fileUrl, deleteFile, isNative } from "../platform.js";
import { probe, getImage } from "../net.js";
import { listenLinks } from "./sources.js";
import { lookup, serviceName } from "./metadata.js";
import { norm, jobKey, score, primaryArtist, VERSION_RU } from "./match.js";
import { ENGINES, runEngine } from "../web/engines.js";
import { queryVariants } from "../web/variants.js";
import { canonical, classify, permit, priority, hostOf } from "../web/sites.js";
import { analyzeHtml } from "../web/analyze.js";
import { kindOf } from "../web/apis.js";
import { transport, fetchPage, cacheGet, cachePut, cachePrune, viaProxy } from "../web/fetcher.js";
import { webSettings } from "../web/settings.js";

export { norm, jobKey, primaryArtist, ENGINES };

export const STAGES = [
  { id: "init", label: "Initializing search…", ru: "Проверяю медиатеку и уточняю метаданные в каталогах" },
  { id: "discover", label: "LEVEL 1 · Search engine discovery", ru: "Ищу страницы и записи в поисковых системах" },
  { id: "navigate", label: "LEVEL 2 · Website navigation", ru: "Открываю найденные сайты по очереди" },
  { id: "analyze", label: "LEVEL 3 · Content analysis", ru: "Изучаю страницы: метаданные, плееры, файлы, лицензии" },
  { id: "match", label: "LEVEL 4 · Audio metadata matching", ru: "Сверяю название, исполнителя, альбом и длительность" },
  { id: "avail", label: "LEVEL 5 · Download availability", ru: "Проверяю разрешение на скачивание и наличие файла" },
  { id: "store", label: "LEVEL 6 · Local storage", ru: "Скачиваю, проверяю и сохраняю на устройство" },
  { id: "done", label: "Completed.", ru: "Готово" }
];
// Jobs saved by older versions used other stage names.
const OLD_STAGE = { catalogs: "init", sources: "discover", perms: "avail", select: "avail", download: "store", save: "store" };
export const STATUS = {
  queued: "В очереди", offline: "Ждёт сеть", running: "Ищет", completed: "Скачано", linked: "Только онлайн", streaming: "Только стриминг",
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
    if (OLD_STAGE[j.stage]) j.stage = OLD_STAGE[j.stage];
    if (j.status === "running") { j.status = "queued"; step(j, "Приложение было закрыто во время поиска, начинаю заново", "warn"); }
    if (j.status === "queued") j.queuedAt ||= j.created || Date.now();
  }
  cachePrune(2 * 864e5);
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
  if (j && j.status === "linked" && !["manual", "download"].includes(trigger)) return j;
  if (!j) {
    j = { id, title: song.title, artist: song.artist, album: song.album || "", duration: song.duration || 0, cover: coverUrlOf(song),
      buy: song.buy || "", genre: song.genre || "", isrc: song.isrc || "", deezer: song.deezer || "", created: Date.now(), attempts: 0, steps: [] };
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
    import: "Из импортированного плейлиста", manual: "Поиск запущен вручную", download: "Нажата кнопка «Скачать»" }[trigger] || "Добавлено в очередь");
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
  j.stage = id; (j.stageAt ||= {})[id] ||= Date.now();
  save(); emit(j);
}
function finish(j, status, text, kind) {
  j.status = status; j.finishedAt = j.lastRun = Date.now(); j.source = "";
  if (status === "completed") { j.stage = "done"; j.stageAt.done = Date.now(); }
  if (["notfound", "linked", "error", "streaming"].includes(status)) {
    const seen = new Set(), all = [...(j.foundLinks || []), ...listenLinks(j)];
    // one button per service (the song's own page comes first, so it wins over the artist page)
    const key = (l) => l.label.replace(/ \(официально\)$/, "");
    j.links = all.filter((l) => !seen.has(l.url) && !seen.has(key(l)) && seen.add(l.url) && seen.add(key(l))).slice(0, 14);
  }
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
const short = (u, n = 70) => String(u || "").replace(/^https?:\/\/(www\.)?/, "").slice(0, n);
const PAGE_TTL = 24 * 3600e3;
const MODE = {
  native: "Режим: Android-приложение, читаю любые сайты напрямую",
  proxy: "Режим: сайт + твой прокси, читаю любые сайты через него",
  direct: "Режим: сайт без прокси — браузер разрешает читать только сайты с открытым доступом (CORS). Для полного веб-поиска нужно Android-приложение или свой прокси (Настройки → Веб-агент)"
};

// A page from the cache (24 h) or from the network. Never opens the same address twice in a day.
async function getPage(url, signal) {
  const k = "page:" + canonical(url);
  const c = await cacheGet(k, PAGE_TTL);
  if (c) return { ...c, cached: true };
  const r = await fetchPage(url, { signal });
  if (!r.skip && r.status < 400 && r.text) cachePut(k, { status: r.status, url: r.url, type: r.type, text: r.text.slice(0, 1.5e6) });
  return r;
}

async function process(j) {
  const ctl = new AbortController(), signal = ctl.signal;
  cur = { job: j, ctl };
  Object.assign(j, { status: "running", startedAt: Date.now(), finishedAt: 0, attempts: (j.attempts || 0) + 1, stageAt: {}, steps: j.steps.slice(-3),
    progress: 0, bytes: 0, total: 0, size: 0, format: "", origin: "", found: 0, matched: 0, source: "", links: null, foundLinks: [], web: null });
  try {
    if (j.linkUrl) return await fromLinkRun(j, signal);

    /* init: library + catalogs */
    stage(j, "init", signal);
    step(j, `Запрос: «${j.artist} — ${j.title}»${j.duration ? ", " + fmt(j.duration) : ""}`, "info");
    if (!navigator.onLine) throw new Error("offline");
    const existing = await hooks.findExisting?.(j);
    if (existing) { j.trackId = existing.id; return finish(j, "completed", "Файл уже есть в медиатеке, повторная загрузка не нужна"); }
    step(j, "В медиатеке этого файла нет", "muted");
    j.source = "iTunes · MusicBrainz"; emit(j);
    const meta = await withTimeout(lookup(j, { signal }), 45000, "Каталог").catch((e) => { if (signal.aborted) throw abortErr(); step(j, e.message, "warn"); return { from: [], log: [], links: [] }; });
    for (const l of meta.log || []) step(j, l, "muted");
    if (meta.from.length) {
      if (!j.duration && meta.duration) j.duration = meta.duration;
      for (const k of ["album", "cover", "buy", "genre", "isrc", "deezer"]) if (!j[k] && meta[k]) j[k] = meta[k];
      if (j.isrc) step(j, "ISRC записи: " + j.isrc, "good");
      step(j, `${meta.from.join(" + ")}: ${[j.duration && "длительность " + fmt(j.duration), j.album && "альбом «" + j.album + "»"].filter(Boolean).join(", ") || "песня найдена"}`, "good");
    } else step(j, "Каталоги не подтвердили песню: сверка пойдёт без эталонной длительности", "warn");

    const S = webSettings();
    const variants = queryVariants(j, { wide: S.wide, artist: primaryArtist(j.artist) });
    const W = j.web = { mode: transport(), original: `${j.artist} ${j.title}`, queries: variants.map((v) => v.q), qwhy: variants.map((v) => v.why), engines: [], pages: [], files: [], checks: [], stop: "", refusals: {},
      counts: { results: 0, queued: 0, checked: 0, skipped: 0, files: 0, allowed: 0, matched: 0, cached: 0 }, t0: Date.now() };
    step(j, MODE[W.mode], W.mode === "direct" ? "warn" : "muted");

    const queue = new Map(), visited = new Set(), cands = [], fileSeen = new Set();
    let good = 0;
    const addLink = (label, url) => { if (!j.foundLinks.some((l) => l.url === url) && j.foundLinks.length < 14) j.foundLinks.push({ label, url }); };
    const logPage = (pg) => {
      W.pages.push(pg);
      if (W.pages.length > 150) W.pages.splice(0, W.pages.length - 150);
    };
    const addUrl = (r, eng, rank, depth = 0) => {
      const key = canonical(r.url);
      if (!key) return;
      const ex = queue.get(key);
      if (ex) { if (!ex.eng.includes(eng)) { ex.eng.push(eng); ex.prio += 2; } return; }
      if (visited.has(key)) return;
      const it = { url: r.url, key, title: r.title || "", snippet: r.snippet || "", eng: [eng], rank, depth };
      it.prio = priority(it, j);
      queue.set(key, it);
      W.counts.results++; W.counts.queued = queue.size;
    };
    // a found record -> LEVEL 4 match right away (so the agent can stop early)
    const addCand = (c, pg) => {
      const id = c.download || c.stream || c.page + "#" + c.title;
      if (fileSeen.has(id)) return;
      fileSeen.add(id);
      let m = score(j, c);
      if (!m.ok && c.contextTitle && c.contextTitle !== c.title) { const m2 = score(j, { ...c, title: c.contextTitle }); if (m2.total > m.total) m = m2; }
      cands.push({ c, m });
      if (c.page) visited.add(canonical(c.page));
      W.counts.files++;
      if (c.download) W.counts.allowed++;
      if (m.ok) W.counts.matched++;
      if (m.ok && c.download) good++;
      const no = !m.ok ? (m.version !== "original" && m.titleOk && m.artistOk ? `другая версия (${VERSION_RU[m.version]})` : !m.artistOk ? "не та песня: другой исполнитель" : !m.titleOk ? "не та песня: другое название" : "не совпадает длительность")
        : !c.download ? c.why : "";
      if (no) W.refusals[no] = (W.refusals[no] || 0) + 1;
      W.files.push({ url: c.download || c.stream || c.url || "", page: c.page || "", src: c.source, title: c.title, artist: c.artist, dur: c.duration || 0,
        fmt: c.format || "", lic: c.licence || "", ver: m.version, isrc: m.isrc, ok: !!c.download, listen: !c.download && !!c.stream, why: c.why, m: Math.round(m.total * 100), match: m.ok, from: pg?.host || "" });
      if (W.files.length > 80) W.files.splice(0, W.files.length - 80);
    };
    // a file found on an ordinary page: LEVEL 5 permission comes from the page / record licence
    const addGeneric = (f, page, pg) => {
      const perm = permit(f, page);
      const format = (f.format || "MP3").toUpperCase();
      addCand({ source: hostOf(page.url), title: f.title || "", artist: f.artist || "", album: f.album || "", duration: f.duration || 0, format, kind: kindOf(format),
        size: 0, cover: "", page: page.url, url: f.url, licence: perm.licence || "", download: perm.ok ? f.url : "", stream: "", why: perm.why, via: f.via, contextTitle: f.contextTitle, generic: true }, pg);
    };

    /* LEVEL 1 — search engines + open music archives (in parallel, each through the request queue) */
    stage(j, "discover", signal);
    step(j, `Поисковые запросы: ${W.queries.map((q) => "«" + q + "»").join(", ")}`, "muted");
    await Promise.all(ENGINES.map(async (e) => {
      const rec = { id: e.id, name: e.name, kind: e.kind, st: "run", n: 0, files: 0, why: "", ms: 0, q: 0, cached: false };
      W.engines.push(rec);
      const why = e.unavailable();
      if (why) { rec.st = "skip"; rec.why = why; return; }
      emit(j);
      const t0 = Date.now(), errs = [];
      for (const q of e.once ? [W.queries[0]] : W.queries.slice(0, S.wide ? 14 : 7)) {
        if (signal.aborted) throw abortErr();
        try {
          const r = await withTimeout(runEngine(e, q, j, signal), 30000, e.name);
          rec.q++; if (r.cached) { rec.cached = true; W.counts.cached++; }
          if (r.note && !errs.includes(r.note)) errs.push(r.note);
          r.results.forEach((x, i) => addUrl(x, x.via ? e.name.split(" (")[0] + " · " + x.via : e.name, i));
          rec.n += r.results.length;
          for (const c of r.files) { addCand(c, { host: e.name }); rec.files++; }
        } catch (err) {
          if (signal.aborted) throw abortErr();
          errs.push(err.message);
          if (["wall", "429", "cors", "robots", "proxy", "timeout", "empty"].includes(err.code)) break;   // don't hammer a service that said no
        }
        emit(j);
      }
      rec.ms = Date.now() - t0;
      rec.st = rec.q ? "ok" : "err";
      rec.why = errs[0] || "";
      step(j, `${e.name}: ${rec.q ? [rec.n && rec.n + " ссылок", rec.files && rec.files + " записей с аудио", !rec.n && !rec.files && "ничего"].filter(Boolean).join(", ") + (rec.cached ? " (из кэша)" : "") : rec.why}`,
        rec.st === "err" ? "warn" : rec.n || rec.files ? "info" : "muted");
      emit(j);
    }));
    // official pages from the catalogs (MusicBrainz artist links, Deezer / iTunes song pages): real catalog data
    if (meta.links?.length) {
      const rec = { id: "catalogs", name: "Каталоги: официальные страницы (MusicBrainz, Deezer, iTunes)", kind: "music", st: "ok", n: 0, files: 0, why: "", ms: 0, q: 1, cached: false };
      W.engines.push(rec);
      meta.links.forEach((l, i) => { if (!/instagram|tiktok|genius|t\.me\//.test(l.url)) { addUrl({ url: l.url, title: `${l.label} — ${j.artist}`, snippet: l.why }, "официальная ссылка", i); rec.n++; } });
      step(j, `Официальные страницы из каталогов: ${rec.n}`, rec.n ? "info" : "muted");
    }
    const skippedEngines = W.engines.filter((e) => e.st === "skip");
    if (skippedEngines.length) step(j, "Не использованы: " + skippedEngines.map((e) => `${e.name} (${e.why})`).join("; "), "muted");
    if (!W.engines.some((e) => e.st === "ok")) throw new Error("ни одна поисковая система не ответила: " + W.engines.filter((e) => e.why).map((e) => e.name + " — " + e.why).join("; "));
    step(j, `Найдено ссылок: ${W.counts.results}, записей с аудио в архивах: ${cands.length}`, "info");

    /* LEVEL 2 + 3 — URL queue: open pages one by one, best first; read each one */
    stage(j, "navigate", signal);
    const maxPages = Math.max(1, +S.maxPages || 30), deadline = Date.now() + Math.max(20, +S.maxSeconds || 150) * 1000;
    let opened = 0;
    const next = () => {
      for (;;) {
        let best = null;
        for (const it of queue.values()) if (!best || it.prio > best.prio) best = it;
        if (!best) return null;
        queue.delete(best.key); visited.add(best.key); W.counts.queued = queue.size;
        best.cl = classify(best.url, j);
        if (!best.cl.skip) return best;
        logPage({ u: best.url, host: hostOf(best.url), title: best.title, st: "skip", why: best.cl.skip, eng: best.eng.join(", "), depth: best.depth, files: 0 });
        W.counts.skipped++;
        if (best.cl.listen) addLink(best.cl.listen + (best.eng.includes("официальная ссылка") ? " (официально)" : ""), best.url);
      }
    };
    const stopWhy = () => signal.aborted ? "отменено" : opened >= maxPages ? `достигнут лимит: ${maxPages} страниц` : Date.now() > deadline ? `достигнут лимит времени: ${S.maxSeconds} с`
      : S.stopEarly && good ? "найден подходящий файл с разрешением на скачивание" : "";
    const visit = async (it) => {
      const pg = { u: it.url, host: hostOf(it.url), title: it.title, st: "open", why: "", files: 0, eng: it.eng.join(", "), depth: it.depth, t: Date.now() };
      logPage(pg); j.source = pg.host; emit(j);
      try {
        if (it.cl.plugin) {
          pg.via = it.cl.via;
          const files = await withTimeout(it.cl.plugin(signal), 30000, it.cl.via);
          j.stage = "analyze";
          for (const c of files) addCand(c, pg);
          pg.st = "ok"; pg.files = files.length; pg.why = files.length ? "" : "в записи нет аудиофайлов";
        } else if (it.cl.file) {
          // a search result that is itself an audio file: there is no page around it to grant a licence
          pg.st = "file"; pg.files = 1; pg.why = "прямая ссылка на аудиофайл: страницы с лицензией нет";
          addGeneric({ url: it.url, title: it.title, via: "прямая ссылка из поиска", contextTitle: it.title }, { url: it.url }, pg);
        } else {
          const r = await getPage(it.url, signal);
          if (r.skip) { pg.st = "skip"; pg.why = r.reason; }
          else if (r.status >= 400) { pg.st = "err"; pg.why = "сервер ответил " + r.status; }
          else if (!/html|xml/i.test(r.type || "") && !/^\s*</.test(String(r.text).slice(0, 300))) { pg.st = "skip"; pg.why = "не веб-страница (" + (r.type || "неизвестный тип") + ")"; }
          else {
            pg.cached = !!r.cached; pg.http = r.status;
            j.stage = "analyze"; (j.stageAt ||= {}).analyze ||= Date.now(); emit(j);
            const a = analyzeHtml(r.text, r.url, j);
            if (a.wall) { pg.st = "skip"; pg.why = a.wall; }
            else {
              pg.st = "ok"; pg.title = a.title || pg.title; pg.lic = a.licence?.label || "";
              if (a.detected) {
                const m = score(j, a.detected);
                pg.found = `${a.detected.artist} — ${a.detected.title}`; pg.fm = Math.round(m.total * 100); pg.fok = m.ok; pg.fhow = a.detected.how;
                if (m.ok) { W.counts.songPages = (W.counts.songPages || 0) + 1; if (!a.files.length) addLink(pg.host, r.url); }
              }
              const page = { url: r.url, licence: a.licence, licenceText: a.licenceText };
              for (const f of a.files) addGeneric(f, page, pg);
              pg.files = a.files.length;
              if (!a.files.length) pg.why = a.recording ? "песня описана, но файла на странице нет" : "аудиофайлов на странице нет";
              if (it.depth === 0) for (const l of a.links) addUrl({ url: l.url, title: l.text }, "ссылка с " + pg.host, 3, 1);
            }
          }
        }
      } catch (e) {
        if (signal.aborted) throw abortErr();
        pg.st = "err"; pg.why = e.message;
      }
      pg.ms = Date.now() - pg.t;
      if (pg.st === "skip") W.counts.skipped++; else W.counts.checked++;
      if (pg.files) step(j, `${pg.host}: аудиофайлов ${pg.files}${pg.lic ? ", лицензия " + pg.lic : ""}`, "info");
      j.stage = "navigate"; emit(j);
    };
    // three pages at a time; the request queue keeps 1.5 s+ between requests to one site
    await Promise.all([0, 1, 2].map(async () => {
      for (;;) {
        if (stopWhy()) return;
        const it = next();
        if (!it) return;
        opened++;
        await visit(it);
      }
    }));
    if (signal.aborted) throw abortErr();
    W.stop = stopWhy() || "все найденные страницы проверены";
    j.source = "";
    step(j, `Страниц проверено: ${W.counts.checked}, пропущено: ${W.counts.skipped}${queue.size ? ", осталось в очереди: " + queue.size : ""} · ${W.stop}`, "info");

    /* LEVEL 4 — matching */
    stage(j, "match", signal);
    j.found = cands.length;
    if (!cands.length) return noFile(j, "аудиофайлов этой песни на проверенных страницах нет");
    const scored = cands.sort((a, b) => b.m.total - a.m.total || (!!b.c.download - !!a.c.download) || ((a.c.rank || 9) - (b.c.rank || 9)));
    for (const { c, m } of scored.slice(0, 6)) {
      const bits = [`название ${pct(m.title)}`, `исполнитель ${pct(m.artist)}`, m.album != null ? `альбом ${pct(m.album)}` : "",
        m.isrc ? "ISRC ✓" : "", m.dur == null ? "длительность ?" : `длительность ${m.durOk ? "✓" : "✗"} ${fmt(c.duration)}`, m.version !== "original" ? VERSION_RU[m.version] : "", c.format].filter(Boolean);
      step(j, `${c.source}: «${c.artist ? c.artist + " — " : ""}${c.title}» · ${bits.join(" · ")}`, m.ok ? "good" : "muted");
    }
    const matched = scored.filter((x) => x.m.ok);
    j.matched = matched.length;
    if (!matched.length) return noFile(j, `найдено ${cands.length} аудиофайлов, но ни один не совпал с песней`);
    step(j, `Совпадений: ${matched.length} из ${cands.length}`, "good");

    /* LEVEL 5 — permission + availability */
    stage(j, "avail", signal);
    const seen = new Set();
    for (const { c } of matched.slice(0, 8)) { const k = c.source + c.why; if (seen.has(k)) continue; seen.add(k); step(j, `${c.source}: ${c.why}`, c.download ? "good" : "muted"); }
    for (const { c } of matched) if (c.generic && !c.download && c.page) addLink(hostOf(c.page), c.page);
    // check each allowed file: does it answer, is it really audio (magic bytes, not an HTML page), MIME, size
    const ready = [];
    for (const x of matched.filter((y) => y.c.download).slice(0, 6)) {
      if (ready.length >= 3) break;
      j.source = x.c.source; step(j, `${x.c.source}: проверяю файл…`, "info"); emit(j);
      const chk = { url: x.c.download, src: x.c.source, ok: false, why: "" };
      W.checks.push(chk);
      try {
        const p = await probe(x.c.generic ? viaProxy(x.c.download) : x.c.download, { signal });
        Object.assign(chk, { status: p.status, mime: p.mime || "", size: p.size || 0, kind: p.kind || "" });
        if (p.ok) {
          chk.ok = true; chk.why = `аудио ${p.kind.toUpperCase()} (по первым байтам файла)`;
          ready.push({ ...x, probe: p });
          step(j, `Файл доступен: ${p.kind.toUpperCase()}${p.mime ? " · " + p.mime : ""}${p.size ? " · " + mb(p.size) : ""}`, "good");
        } else {
          chk.why = p.status >= 400 ? "сервер ответил " + p.status : `это не аудио (сервер отдал ${p.mime || "неизвестный тип"})`;
          step(j, `Файл не подходит: ${chk.why}`, "warn");
        }
      } catch (e) {
        if (signal.aborted) throw abortErr();
        chk.why = e.message + (W.mode === "direct" && x.c.generic ? " (без прокси браузер не может скачать с этого сайта)" : "");
        step(j, `${x.c.source}: ${chk.why}`, "warn");
      }
      emit(j);
    }
    j.source = "";
    if (!ready.length) {
      const st = matched.find((x) => x.c.stream);
      if (st) return await saveLink(j, st, signal);
      return noFile(j, matched.some((x) => x.c.download) ? "разрешённые файлы не прошли проверку (см. диагностику)" : `песня найдена (${matched[0].c.source}), но ${matched[0].c.why}`);
    }

    /* LEVEL 6 — download, verify (plays, right length), store; if a file fails, the next one is tried */
    stage(j, "store", signal);
    let c = null, choice = null, res = null, dur = 0;
    for (const x of ready) {
      choice = x; c = x.c;
      Object.assign(j, { origin: c.source, format: (x.probe.kind || c.kind).toUpperCase(), size: x.probe.size || c.size || 0, licence: c.licence, page: c.page, bytes: 0, total: 0, progress: 0 });
      step(j, `Скачиваю: ${c.source} · ${j.format}${j.size ? " · " + mb(j.size) : ""} · совпадение ${pct(x.m.total)} · ${c.why}`, "good");
      j.source = c.source; emit(j);
      const t0 = Date.now();
      let last = 0;
      try {
        res = await downloadAudio(c.generic ? viaProxy(c.download) : c.download, fileName(j, x.probe.kind || c.kind), {
          signal, kind: x.probe.kind || c.kind,
          onProgress: (got, total) => {
            j.bytes = got; j.total = total || j.size || 0; j.progress = j.total ? Math.min(1, got / j.total) : 0;
            if (Date.now() - last > 200) { last = Date.now(); emit(j); }
          }
        });
      } catch (e) {
        if (signal.aborted) throw abortErr();
        step(j, `Загрузка не удалась: ${e.message}`, "warn"); res = null; continue;
      }
      j.size = res.size; j.bytes = j.total = res.size; j.progress = 1;
      step(j, `Скачано ${mb(res.size)} за ${((Date.now() - t0) / 1000).toFixed(1)} с`, "good");
      dur = await audioDuration(res.audio || await fileUrl(res.file));
      const chk = W.checks.find((k) => k.url === c.download);
      if (chk) chk.dur = dur;
      if (!dur) { if (res.file) await deleteFile(res.file); step(j, "Файл не воспроизводится на этом устройстве: удалён", "warn"); res = null; continue; }
      if (j.duration && Math.abs(dur - j.duration) > Math.max(15, j.duration * 0.1)) {
        if (res.file) await deleteFile(res.file);
        step(j, `Длительность файла ${fmt(dur)} не совпадает с песней (${fmt(j.duration)}): это другая запись, файл удалён`, "warn");
        if (chk) { chk.ok = false; chk.why = `длительность ${fmt(dur)} вместо ${fmt(j.duration)}`; }
        res = null; continue;
      }
      break;
    }
    if (!res) return noFile(j, "ни один из найденных файлов не прошёл проверку после загрузки");
    step(j, `Файл проверен: воспроизводится, длительность ${fmt(dur)}${j.duration ? " (как у песни)" : ""}`, "good");
    const coverUrl = j.cover || c.cover || "";
    const cover = await getImage(coverUrl);
    if (cover) step(j, "Обложка сохранена на устройство", "good");
    const track = {
      id: j.trackId || "ag:" + j.id, source: "agent", origin: c.source, title: j.title, artist: j.artist, album: j.album || c.album || "",
      duration: dur, coverUrl, size: res.size, format: j.format, isrc: j.isrc || "", license: c.licence, page: c.page, stream: c.generic ? "" : c.stream || "", genre: j.genre || "",
      wantKey: j.id, foundAs: `${c.artist ? c.artist + " — " : ""}${c.title}`, ...(res.audio ? { audio: res.audio } : { file: res.file }), ...(cover ? { cover } : {})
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

// No allowed file. If the song is on official streaming services, it is "Streaming Only"; otherwise "not found".
const STREAM_SVC = /Spotify|Apple Music|Яндекс|Deezer|Звук|TIDAL|Qobuz|YouTube|SoundCloud|Bandcamp|VK|Napster|Pandora|Amazon/;
function noFile(j, why) {
  const svc = [...new Set((j.foundLinks || []).filter((l) => STREAM_SVC.test(l.label)).map((l) => l.label.replace(/ \(официально\)$/, "")))];
  if (svc.length) return finish(j, "streaming", `Песня есть на ${svc.slice(0, 6).join(", ")}. Разрешённой загрузки нет (${why}). Ссылки для прослушивания сохранены`, "warn");
  return finish(j, "notfound", `Не найдено: ${why}. Сохранил ссылки, где её можно поискать`);
}

// Download not allowed, but the source lets people listen: keep the listening link in the library.
async function saveLink(j, x, signal) {
  stage(j, "store", signal);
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
  step(j, "Источник — твоя ссылка, поиск по каталогам и сайтам не нужен", "muted");
  stage(j, "avail", signal);
  j.source = url.replace(/^https?:\/\//, "").split("/")[0]; emit(j);
  const p = await probe(url, { signal });
  if (!p.ok) return finish(j, "error", p.status >= 400 ? `Сервер ответил ${p.status}` : "По ссылке не аудиофайл. Нужна прямая ссылка на mp3, m4a, flac, ogg или wav");
  step(j, `Файл доступен: ${p.kind.toUpperCase()}${p.size ? ", " + mb(p.size) : ""}`, "good");
  Object.assign(j, { origin: "ссылка", format: p.kind.toUpperCase(), size: p.size || 0, page: url });
  stage(j, "store", signal);
  let last = 0;
  const res = await downloadAudio(url, fileName(j, p.kind), { signal, kind: p.kind,
    onProgress: (got, total) => { j.bytes = got; j.total = total || j.size; j.progress = j.total ? got / j.total : 0; if (Date.now() - last > 200) { last = Date.now(); emit(j); } } });
  j.size = res.size; j.progress = 1;
  const dur = await audioDuration(res.audio || await fileUrl(res.file));
  if (!dur) { if (res.file) await deleteFile(res.file); return finish(j, "error", "Файл не воспроизводится на этом устройстве"); }
  if (j.duration && Math.abs(dur - j.duration) > Math.max(15, j.duration * 0.1)) {
    if (res.file) await deleteFile(res.file);
    return finish(j, "error", `Файл по ссылке длится ${fmt(dur)}, а песня — ${fmt(j.duration)}: это другая запись, под этим названием не сохраняю`);
  }
  step(j, `Файл проверен: воспроизводится, длительность ${fmt(dur)}`, "good");
  const cover = await getImage(j.cover);
  const track = { id: j.trackId || "ag:" + j.id, source: "agent", origin: "ссылка", title: j.title, artist: j.artist, album: j.album || "", duration: dur,
    coverUrl: j.cover || "", size: res.size, format: j.format, page: url, wantKey: j.id, ...(res.audio ? { audio: res.audio } : { file: res.file }), ...(cover ? { cover } : {}) };
  await hooks.save(j, track);
  j.trackId = track.id;
  finish(j, "completed", "Сохранено в медиатеку");
}
