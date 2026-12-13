import { db, persist, usage } from "./db.js";
import { readTags, audioDuration } from "./tags.js";
import * as J from "./jamendo.js";
import { parseLRC, fetchLyrics } from "./lyrics.js";
import * as P from "./player.js";
import { startEmbers, coverColors } from "./bg.js";
import { isNative, isIOS, downloadAudio, deleteFile } from "./platform.js";
import { initSync, signIn, logOut, push, account, onAccount, configured } from "./sync.js";
import * as C from "./catalog.js";
import * as agent from "./agent.js";
import { THEMES, applyTheme, currentTheme } from "./themes.js";
import * as taste from "./taste.js";

/* ---------------- helpers ---------------- */
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const norm = agent.norm;
const key = agent.jobKey;
const fmt = (s) => { s = Math.max(0, Math.floor(s || 0)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
const icon = (id) => `<svg><use href="#i-${id}"/></svg>`;
const PH = "data:image/svg+xml," + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><radialGradient id="g" cx=".5" cy=".7" r=".7"><stop offset="0" stop-color="#ffb347"/><stop offset=".4" stop-color="#ff6a2b"/><stop offset="1" stop-color="#2a1208"/></radialGradient></defs><rect width="100" height="100" fill="#2a2320"/><circle cx="50" cy="58" r="22" fill="url(#g)"/></svg>`);

let toastT;
function toast(msg, ms = 2600) {
  const t = $("#toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => (t.hidden = true), ms);
}

function sheet(html, onClick) {
  const s = $("#sheet"), b = $("#sheetBack");
  s.innerHTML = html; s.hidden = b.hidden = false;
  const close = () => { s.hidden = b.hidden = true; s.onclick = null; };
  b.onclick = close;
  s.onclick = (e) => { const o = e.target.closest("[data-act]"); if (o) { const keep = onClick?.(o.dataset.act, o, close); if (!keep) close(); } };
  return close;
}
function ask(title, value = "", placeholder = "") {
  return new Promise((res) => {
    let done = false;
    const close = sheet(`<h3>${esc(title)}</h3><form class="field" id="askF"><input id="askI" value="${esc(value)}" placeholder="${esc(placeholder)}" maxlength="80"></form>
      <div class="btns"><button class="btn" data-act="ok">Готово</button><button class="btn ghost" data-act="cancel">Отмена</button></div>`,
    (act) => { done = true; res(act === "ok" ? $("#askI").value.trim() : null); });
    const i = $("#askI"); setTimeout(() => i.focus(), 60);
    $("#askF").onsubmit = (e) => { e.preventDefault(); done = true; res(i.value.trim()); close(); };
    $("#sheetBack").addEventListener("click", () => { if (!done) res(null); }, { once: true });
  });
}

/* ---------------- data ---------------- */
let tracks = new Map();     // id -> track
let playlists = new Map();  // id -> playlist
let deleted = {};
let recent = [];   // recently played track ids
const coverURLs = new Map();
const downloads = new Map(); // id -> progress 0..1

async function loadAll() {
  for (const t of await db.all("tracks")) tracks.set(t.id, t);
  for (const p of await db.all("playlists")) playlists.set(p.id, p);
  deleted = (await db.get("kv", "deleted")) || {};
  recent = (await db.get("kv", "recent")) || [];
  if (!playlists.has("fav")) await savePlaylist({ id: "fav", name: "Избранное", items: [], createdAt: 0 }, false);
}

function cover(t) {
  if (!t) return PH;
  if (t.cover instanceof Blob) {
    if (!coverURLs.has(t.id)) coverURLs.set(t.id, URL.createObjectURL(t.cover));
    return coverURLs.get(t.id);
  }
  return t.coverUrl || PH;
}
const isDownloaded = (t) => !!(t.audio || t.file);
const playable = (t) => t && (isDownloaded(t) || (t.source === "jamendo" && t.stream));

async function saveTrack(t, sync = true) {
  t.addedAt ||= Date.now();
  tracks.set(t.id, t); await db.put("tracks", t);
  if (sync) push();
}
async function savePlaylist(p, sync = true) {
  p.updatedAt = Date.now(); p.createdAt ??= Date.now();
  playlists.set(p.id, p); await db.put("playlists", p);
  if (sync) push();
}
async function markDeleted(id) { deleted[id] = Date.now(); await db.put("kv", deleted, "deleted"); }

P.setResolver(async (t) => {
  const cur = tracks.get(t.id) || t;
  if (cur.audio) return cur.audio;
  if (cur.file) return "file:" + cur.file;
  if (cur.source === "jamendo" && cur.stream) {
    if (!navigator.onLine) { toast("Нет интернета, а трек не скачан"); return null; }
    return cur.stream;
  }
  toast(`«${cur.title}» нет на этом устройстве`); return null;
});

/* ---------------- sync hooks ---------------- */
const META = ["id", "source", "jamendoId", "title", "artist", "album", "duration", "coverUrl", "stream", "download", "license", "page", "addedAt", "genre", "tags"];
initSync({
  collect: async () => ({
    playlists: [...playlists.values()].map(({ id, name, items, updatedAt, createdAt }) => ({ id, name, items, updatedAt, createdAt })),
    library: [...tracks.values()].map((t) => Object.fromEntries(META.filter((k) => t[k] != null).map((k) => [k, t[k]]))),
    deleted
  }),
  apply: async (m) => {
    deleted = m.deleted || {}; await db.put("kv", deleted, "deleted");
    for (const p of m.playlists) { const cur = playlists.get(p.id); if (!cur || p.updatedAt > (cur.updatedAt || 0)) { playlists.set(p.id, p); await db.put("playlists", p); } }
    for (const id of [...playlists.keys()]) if (deleted[id] && id !== "fav") { playlists.delete(id); await db.del("playlists", id); }
    for (const t of m.library) if (!tracks.has(t.id)) { tracks.set(t.id, t); await db.put("tracks", t); }
    // songs added on another device still waiting for a file: hand them to this device's agent too
    for (const p of playlists.values()) for (const it of p.items) if (it.m && !agent.jobFor(key(it.m.title, it.m.artist))) agent.want(it.m);
    for (const [id, t] of tracks) if (deleted[id] && deleted[id] >= (t.addedAt || 0)) await removeTrack(id, false);
    render();
  }
});

/* ---------------- importing files ---------------- */
let lrcTarget = null;
$("#fileIn").addEventListener("change", async (e) => {
  const files = [...e.target.files]; e.target.value = "";
  if (!files.length) return;
  const lrcs = files.filter((f) => /\.lrc$/i.test(f.name)), audios = files.filter((f) => !/\.lrc$/i.test(f.name));
  if (lrcTarget && lrcs[0]) {
    const t = tracks.get(lrcTarget); lrcTarget = null;
    if (t) { t.lrc = await lrcs[0].text(); await saveTrack(t, false); toast("Текст добавлен"); if (P.state.track?.id === t.id) loadLyrics(true); }
    return;
  }
  lrcTarget = null;
  const lrcByName = new Map(); for (const f of lrcs) lrcByName.set(f.name.replace(/\.lrc$/i, "").toLowerCase(), f);
  let n = 0;
  for (const f of audios) {
    toast(`Добавляю ${++n} из ${audios.length}…`, 60000);
    const tags = await readTags(f);
    const k = key(tags.title, tags.artist);
    // a synced entry from another device waiting for its file?
    let t = [...tracks.values()].find((x) => x.source === "local" && !isDownloaded(x) && key(x.title, x.artist) === k);
    t ||= { id: "loc:" + uid(), source: "local", title: tags.title, artist: tags.artist, album: tags.album };
    if (tags.genre) t.genre = tags.genre;
    t.audio = f.slice(0, f.size, f.type || "audio/mpeg");
    t.size = f.size;
    if (tags.cover) t.cover = tags.cover;
    t.duration = (await audioDuration(f)) || t.duration || 0;
    const l = lrcByName.get(f.name.replace(/\.[^.]+$/, "").toLowerCase());
    if (l) t.lrc = await l.text();
    await saveTrack(t, false);
  }
  await resolveMissing();
  push();
  toast(audios.length === 1 ? "Трек добавлен" : `Добавлено треков: ${audios.length}`);
  render();
});
const pickFiles = () => $("#fileIn").click();

// Fill playlist placeholders (from Spotify import) with tracks that now exist.
async function resolveMissing() {
  const byKey = new Map([...tracks.values()].map((t) => [key(t.title, t.artist), t.id]));
  for (const p of playlists.values()) {
    let hit = false;
    p.items = p.items.map((it) => { if (it.m) { const id = byKey.get(key(it.m.title, it.m.artist)); if (id) { hit = true; return { id }; } } return it; });
    if (hit) await savePlaylist(p, false);
  }
}

/* ---------------- downloads ---------------- */
const dlQueue = [];
let dlBusy = false;
function queueDownload(t) {
  if (!t.download) return toast("Автор не разрешил скачивание этого трека");
  if (isDownloaded(t) || downloads.has(t.id)) return;
  downloads.set(t.id, 0); dlQueue.push(t); render(); runDownloads();
}
async function runDownloads() {
  if (dlBusy) return; dlBusy = true;
  while (dlQueue.length) {
    const t = dlQueue.shift();
    try {
      const safe = (t.jamendoId || uid()) + ".mp3";
      const res = await downloadAudio(t.download, safe, (p) => { downloads.set(t.id, p); paintProgress(t.id); });
      const cur = tracks.get(t.id) || t;
      Object.assign(cur, res); cur.size = res.audio?.size || res.size || 0;
      if (!cur.cover && cur.coverUrl) { try { const r = await fetch(cur.coverUrl); if (r.ok) cur.cover = await r.blob(); } catch {} }
      await saveTrack(cur);
    } catch (e) {
      toast(isIOS && !isNative ? "Браузер не дал скачать трек, но его можно слушать онлайн" : "Не удалось скачать: " + e.message);
    }
    downloads.delete(t.id); render();
  }
  dlBusy = false;
}
function paintProgress(id) {
  for (const el of document.querySelectorAll(`[data-prog="${CSS.escape(id)}"]`)) el.textContent = Math.round((downloads.get(id) || 0) * 100) + "%";
}

async function removeDownload(t) {
  if (t.file) await deleteFile(t.file);
  delete t.audio; delete t.file; await saveTrack(t, false);
}
async function removeTrack(id, sync = true) {
  const t = tracks.get(id); if (!t) return;
  if (t.file) await deleteFile(t.file);
  tracks.delete(id); await db.del("tracks", id); coverURLs.delete(id);
  P.forget(id);
  for (const p of playlists.values()) if (p.items.some((i) => i.id === id)) { p.items = p.items.filter((i) => i.id !== id); await savePlaylist(p, false); }
  if (sync) { await markDeleted(id); push(); }
}

/* ---------------- views ---------------- */
const ui = { tab: "home", view: null, song: null, plId: null, edit: false, libFilter: "all", libSort: "added", libQuery: "",
  q: "", songs: [], free: [], searching: false, searchErr: "", top: null, openJob: null };
const view = $("#view");
let currentList = [];

const sizeOf = (t) => t.size || t.audio?.size || 0;
const mb = (b) => (b / 1048576).toFixed(b >= 1048576 * 100 ? 0 : 1) + " МБ";
const plural = (n, a = "трек", b = "трека", c = "треков") => (n % 10 === 1 && n % 100 !== 11 ? a : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? b : c);
function empty(title, text, btn = "") { return `<div class="empty"><div class="em"></div><b>${title}</b>${text}${btn ? `<div style="margin-top:18px">${btn}</div>` : ""}</div>`; }

function row(t, i, opts = {}) {
  const cur = P.state.track?.id === t.id;
  const dl = downloads.has(t.id);
  const job = !t.id && opts.job;
  const tags = [
    t.source === "jamendo" || t.source === "ccmixter" ? `<span class="tag">CC</span>` : t.source === "archive" ? `<span class="tag">IA</span>` : t.source === "link" ? `<span class="tag">ссылка</span>` : "",
    isDownloaded(t) ? "" : t.source === "local" ? `<span class="tag off">нет файла</span>` : `<span class="tag off">онлайн</span>`
  ].join("");
  const right = opts.free
    ? (isDownloaded(tracks.get(t.id) || t) ? `<span class="icon-btn on">${icon("check")}</span>`
      : dl ? `<span class="icon-btn" data-prog="${esc(t.id)}">…</span>`
      : t.download ? `<button class="icon-btn" data-dl="${i}" aria-label="Скачать">${icon("dl")}</button>`
      : `<button class="icon-btn" data-add="${i}" aria-label="В медиатеку">${icon("plus")}</button>`)
    : dl ? `<span class="icon-btn" data-prog="${esc(t.id)}">…</span>` : "";
  const edit = opts.edit ? `<div class="ord"><button class="icon-btn" data-up="${i}" aria-label="Выше">${icon("up")}</button><button class="icon-btn" data-down="${i}" aria-label="Ниже">${icon("down")}</button></div><button class="icon-btn" data-rm="${i}" aria-label="Убрать">${icon("x")}</button>`
    : `<button class="icon-btn" data-more="${i}" aria-label="Ещё">${icon("more")}</button>`;
  return `<li class="row${cur ? " playing" : ""}${playable(t) ? "" : " missing"}" data-i="${i}">
    <img class="cov" src="${esc(cover(t))}" alt="" loading="lazy">
    <div class="tx"><b>${esc(t.title)}</b><span>${tags}${esc(t.artist)}${t.duration ? " · " + fmt(t.duration) : ""}${opts.size && sizeOf(t) ? " · " + mb(sizeOf(t)) : ""}</span></div>
    ${opts.edit ? "" : right}${edit}</li>`;
}

// placeholder (wanted song) as a row
function wantRow(m, i, opts = {}) {
  const j = agent.jobFor(agent.jobKey(m.title, m.artist));
  const st = j ? `<span class="st ${j.status}">${agent.STATUS[j.status]}</span>` : `<span class="tag off">нет</span>`;
  const edit = opts.edit ? `<div class="ord"><button class="icon-btn" data-up="${i}">${icon("up")}</button><button class="icon-btn" data-down="${i}">${icon("down")}</button></div><button class="icon-btn" data-rm="${i}">${icon("x")}</button>`
    : `<button class="icon-btn" data-more="${i}">${icon("more")}</button>`;
  return `<li class="row missing" data-i="${i}"><img class="cov" src="${esc(m.cover || PH)}" alt="" loading="lazy">
    <div class="tx"><b>${esc(m.title)}</b><span>${esc(m.artist)}</span></div>${opts.edit ? "" : st}${edit}</li>`;
}

function songRow(s, i) {
  const j = agent.jobFor(agent.jobKey(s.title, s.artist));
  return `<li class="row" data-song="${i}"><img class="cov" src="${esc(s.coverSmall || s.cover || PH)}" alt="" loading="lazy">
    <div class="tx"><b>${esc(s.title)}</b><span>${s.explicit ? `<span class="tag">E</span>` : ""}${esc(s.artist)}${s.album ? " · " + esc(s.album) : ""}${s.duration ? " · " + fmt(s.duration) : ""}</span></div>
    ${j ? `<span class="st ${j.status}">${agent.STATUS[j.status]}</span>` : ""}</li>`;
}
function tile(img, title, sub, attr) {
  return `<button class="tile" ${attr}><img src="${esc(img || PH)}" alt="" loading="lazy"><b>${esc(title)}</b><span>${esc(sub || "")}</span></button>`;
}

function setHeader(title, back) {
  $("#screenTitle").textContent = title;
  $("#backBtn").hidden = !back;
}

/* home */
function renderHome() {
  setHeader("Главная");
  const rec = recent.map((id) => tracks.get(id)).filter(Boolean).slice(0, 12);
  const added = [...tracks.values()].sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0)).slice(0, 12);
  const pls = sortedPlaylists();
  const active = agent.allJobs().filter((j) => ["waiting", "searching", "checking", "downloading"].includes(j.status));
  currentList = [];
  view.innerHTML = `
    ${!tracks.size ? `<div class="hero"><b>Твоя музыка, всегда с собой</b><p>Найди песню, добавь в избранное или плейлист, и AI-агент сам поищет файл, который разрешено скачать. А свои треки можно добавить прямо с телефона.</p>
      <div class="btns" style="padding:0"><button class="btn" data-act="goSearch">${icon("search")}Найти песню</button><button class="btn ghost" data-act="add">${icon("plus")}Свои файлы</button></div></div>` : ""}
    ${active.length ? `<div class="sec"><h2>Агент работает</h2><button data-act="goAgent">Открыть</button></div>
      <div class="hs">${active.slice(0, 8).map((j) => tile(j.cover, j.title, agent.STATUS[j.status] + (j.status === "downloading" ? " " + Math.round((j.progress || 0) * 100) + "%" : ""), `data-goagent="1"`)).join("")}</div>` : ""}
    ${tasteBlock()}
    ${rec.length ? `<div class="sec"><h2>Недавно слушал</h2></div><div class="hs">${rec.map((t, i) => tile(cover(t), t.title, t.artist, `data-recent="${i}"`)).join("")}</div>` : ""}
    <div class="sec"><h2>Плейлисты</h2><button data-act="newPl">+ Новый</button></div>
    <div class="hs">${pls.map((p) => tile(plCover(p), p.name, p.items.length + " " + plural(p.items.length), `data-pl="${esc(p.id)}"`)).join("")}</div>
    ${added.length ? `<div class="sec"><h2>Недавно добавленные</h2><button data-act="goLib">Все</button></div><div class="hs">${added.map((t, i) => tile(cover(t), t.title, t.artist, `data-added="${i}"`)).join("")}</div>` : ""}
    ${ui.top?.length ? `<div class="sec"><h2>Популярное сейчас</h2></div><div class="hs">${ui.top.slice(0, 20).map((s, i) => tile(s.cover, s.title, s.artist, `data-top="${i}"`)).join("")}</div>` : ""}`;
  if (ui.top === null && isNative) { ui.top = []; C.topSongs().then((t) => { ui.top = t; if (ui.tab === "home" && !ui.view) renderHome(); }).catch(() => {}); }
}

function tasteBlock() {
  const tags = taste.topTags(4), arts = taste.topArtists(4);
  if (!tags.length && !arts.length) return taste.getTaste().plays ? "" : "";
  const chips = [...tags.map((g) => taste.TAG_NAMES[g] || g), ...arts].map((x) => `<span class="chip" style="height:32px;display:inline-flex;align-items:center">${esc(x)}</span>`).join("");
  return `<div class="sec"><h2>Твой вкус</h2><button data-act="radio">${icon("play")} Радио</button></div>
    <div class="chips" style="padding-top:0">${chips}</div>`;
}

/* search */
function renderSearch() {
  setHeader("Поиск");
  currentList = ui.free;
  view.innerHTML = `
    <form class="field" id="sForm">${icon("search")}<input id="sQ" type="search" enterkeyhint="search" placeholder="Песня или исполнитель" value="${esc(ui.q)}"></form>
    ${ui.searching ? `<div class="empty"><div class="em"></div>Ищу…</div>`
      : ui.searchErr ? empty("Не получилось", esc(ui.searchErr), `<button class="btn ghost" data-act="research">${icon("retry")}Повторить</button>`)
      : !ui.q ? (ui.top?.length ? `<h2>Популярное сейчас</h2><ul class="list">${ui.top.map(songRow).join("")}</ul>` : empty("Найди любую песню", "Например: The Weeknd, Imagine Dragons, Arctic Monkeys. Добавь её в избранное или плейлист, и агент поищет файл."))
      : `${ui.songs.length ? `<h2>Песни</h2><ul class="list" id="songList">${ui.songs.map(songRow).join("")}</ul>` : ""}
         ${ui.free.length ? `<h2>Можно скачать прямо сейчас</h2><p class="pad sub" style="margin:-4px 0 6px">Jamendo · Creative Commons</p><ul class="list">${ui.free.map((t, i) => row(tracks.get(t.id) || t, i, { free: true })).join("")}</ul>` : ""}
         ${!ui.songs.length && !ui.free.length ? empty("Ничего не найдено", "Попробуй написать по-другому") : ""}`}`;
  $("#sForm").onsubmit = (e) => { e.preventDefault(); ui.q = $("#sQ").value.trim(); $("#sQ").blur(); doSearch(); };
}
async function doSearch() {
  if (!ui.q) return renderSearch();
  ui.searching = true; ui.searchErr = ""; renderSearch();
  const [a, b] = await Promise.allSettled([C.searchSongs(ui.q), J.hasKey() ? J.search(ui.q, { limit: 10 }) : Promise.resolve([])]);
  ui.songs = a.status === "fulfilled" ? a.value : [];
  ui.free = b.status === "fulfilled" ? b.value : [];
  if (a.status === "rejected" && b.status === "rejected") ui.searchErr = navigator.onLine ? a.reason.message : "Нет интернета";
  ui.searching = false;
  if (ui.tab === "search" && !ui.view) renderSearch();
}

/* song page */
function renderSong() {
  const s = ui.song;
  setHeader("Песня", true);
  const k = agent.jobKey(s.title, s.artist), j = agent.jobFor(k);
  const owned = [...tracks.values()].find((t) => agent.jobKey(t.title, t.artist) === k && playable(t));
  const fav = playlists.get("fav").items.some((i) => (i.id && i.id === owned?.id) || (i.m && agent.jobKey(i.m.title, i.m.artist) === k));
  const prev = $("#previewAudio");
  const playingPrev = !prev.paused && prev.dataset.src === s.preview;
  view.innerHTML = `
    <div class="song"><img src="${esc(s.cover || PH)}" alt=""><b>${esc(s.title)}</b>
      <div class="sub">${esc(s.artist)}</div>
      <div class="sub">${[s.album, s.year, s.genre, s.duration ? fmt(s.duration) : ""].filter(Boolean).map(esc).join(" · ")}</div>
      <div class="btns">
        ${owned ? `<button class="btn" data-act="songPlay">${icon("play")}Слушать</button>` : ""}
        ${s.preview ? `<button class="btn ${owned ? "ghost" : ""}" data-act="preview">${icon(playingPrev ? "pause" : "play")}${playingPrev ? "Пауза" : "30 секунд"}</button>` : ""}
        <button class="btn ghost" data-act="songFav" style="${fav ? "color:var(--ember)" : ""}">${icon("heart")}${fav ? "В избранном" : "В избранное"}</button>
        <button class="btn ghost" data-act="songPl">${icon("list")}В плейлист</button>
        ${owned ? "" : `<a class="btn ghost" href="${esc(agent.bandcampUrl(s))}" target="_blank" rel="noopener">Bandcamp</a><button class="btn ghost" data-act="songLink">${icon("dl")}По ссылке</button>`}
      </div></div>
    ${j ? jobCard(j, true) : owned ? "" : `<div class="panel"><b>Как это работает</b><p>Добавь песню в избранное или плейлист. Агент поищет её там, где автор разрешил скачивание, и сохранит на телефон. Если такого источника нет, песню можно купить или добавить своим файлом.</p></div>`}`;
}

/* library */
function libraryList() {
  const q = norm(ui.libQuery);
  const f = ui.libFilter;
  let list = f === "fav" ? playlists.get("fav").items.map((i) => (i.id ? tracks.get(i.id) : null)).filter(Boolean)
    : f === "recentPlay" ? recent.map((id) => tracks.get(id)).filter(Boolean)
    : [...tracks.values()];
  if (f === "dl") list = list.filter(isDownloaded);
  if (q) list = list.filter((t) => norm(t.title + t.artist + t.album).includes(q));
  const by = ui.libSort;
  if (f !== "recentPlay" && f !== "fav" || by !== "added") list = [...list].sort(
    by === "title" ? (a, b) => a.title.localeCompare(b.title, "ru") : by === "artist" ? (a, b) => (a.artist + a.title).localeCompare(b.artist + b.title, "ru")
      : by === "size" ? (a, b) => sizeOf(b) - sizeOf(a) : (a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  return list;
}
function renderLibrary() {
  setHeader("Медиатека");
  const chips = [["all", "Все"], ["fav", "Избранное"], ["pl", "Плейлисты"], ["recentAdd", "Недавно добавленные"], ["recentPlay", "Недавно слушал"], ["dl", "Скачанные"]]
    .map(([k, l]) => `<button class="chip${ui.libFilter === k ? " on" : ""}" data-filter="${k}">${l}</button>`).join("");
  if (ui.libFilter === "pl") {
    currentList = [];
    view.innerHTML = `<div class="chips">${chips}</div>
      <div class="btns" style="margin:4px 0 14px"><button class="btn" data-act="newPl">${icon("plus")}Новый</button><button class="btn ghost" data-act="csv">Из Spotify (CSV)</button></div>
      <div class="cards">${sortedPlaylists().map((p) => `<button class="card" data-pl="${esc(p.id)}">${mosaic(p)}<b>${esc(p.name)}</b><span class="sub">${p.items.length} ${plural(p.items.length)}</span></button>`).join("")}</div>`;
    return;
  }
  if (ui.libFilter === "recentAdd") ui.libSort = "added";
  const list = currentList = libraryList();
  const total = [...tracks.values()].reduce((s, t) => s + sizeOf(t), 0), dlN = [...tracks.values()].filter(isDownloaded).length;
  view.innerHTML = `
    <div class="field">${icon("search")}<input id="libQ" placeholder="Искать в медиатеке" value="${esc(ui.libQuery)}"></div>
    <div class="chips">${chips}</div>
    <div class="stat"><div><b>${tracks.size}</b><span>${plural(tracks.size)}</span></div><div><b>${dlN}</b><span>на телефоне</span></div><div><b>${mb(total)}</b><span>занято</span></div></div>
    <div class="btns" style="margin-bottom:6px;align-items:center">
      <button class="btn" data-act="add">${icon("plus")}Файлы</button>
      <button class="btn ghost" data-act="linkNew">${icon("dl")}Ссылка</button>
      ${list.length ? `<button class="btn ghost" data-act="shuffleAll">${icon("shuffle")}</button>` : ""}
      <select class="select" id="libSort" aria-label="Сортировка">${[["added", "Сначала новые"], ["title", "По названию"], ["artist", "По исполнителю"], ["size", "По размеру"]].map(([k, l]) => `<option value="${k}"${ui.libSort === k ? " selected" : ""}>${l}</option>`).join("")}</select>
    </div>
    ${list.length ? `<ul class="list">${list.map((t, i) => row(t, i, { size: true })).join("")}</ul>`
      : tracks.size ? empty("Здесь пусто", "Попробуй другой фильтр или запрос")
      : empty("Медиатека пока пустая", "Добавь свои файлы или найди песню во вкладке «Поиск»")}`;
  const qi = $("#libQ");
  qi.oninput = () => { ui.libQuery = qi.value; const pos = qi.selectionStart; renderLibrary(); const n = $("#libQ"); n.focus(); n.setSelectionRange(pos, pos); };
  $("#libSort").onchange = (e) => { ui.libSort = e.target.value; renderLibrary(); };
}

function sortedPlaylists() { return [...playlists.values()].sort((a, b) => (a.id === "fav" ? -1 : b.id === "fav" ? 1 : (b.updatedAt || 0) - (a.updatedAt || 0))); }
const plCovers = new Map();
function plCover(p) {
  if (p.cover instanceof Blob) { if (!plCovers.has(p.id) || plCovers.get(p.id).b !== p.cover) plCovers.set(p.id, { b: p.cover, u: URL.createObjectURL(p.cover) }); return plCovers.get(p.id).u; }
  const first = p.items.map((i) => (i.id ? cover(tracks.get(i.id)) : i.m?.cover)).find((x) => x && x !== PH);
  return first || PH;
}
function mosaic(p) {
  if (p.cover instanceof Blob) return `<div class="mosaic one"><img src="${esc(plCover(p))}" alt=""></div>`;
  if (p.id === "fav") return `<div class="mosaic fav">${icon("heart")}</div>`;
  const imgs = p.items.map((i) => (i.id ? (tracks.get(i.id) ? cover(tracks.get(i.id)) : null) : i.m?.cover)).filter(Boolean).slice(0, 4);
  if (imgs.length < 4) return `<div class="mosaic one"><img src="${esc(imgs[0] || PH)}" alt=""></div>`;
  return `<div class="mosaic">${imgs.map((s) => `<img src="${esc(s)}" alt="">`).join("")}</div>`;
}

/* playlist page */
function plItems(p) {
  return p.items.map((it) => (it.id ? tracks.get(it.id) : null) || (it.m ? { want: it.m, title: it.m.title, artist: it.m.artist, missing: true } : null)).filter(Boolean);
}
function renderPlaylist() {
  const p = playlists.get(ui.plId);
  if (!p) { ui.view = null; return render(); }
  setHeader(p.name, true);
  const items = currentList = plItems(p);
  const miss = items.filter((t) => t.missing).length;
  const canDl = items.filter((t) => t.source === "jamendo" && t.download && !isDownloaded(t)).length;
  view.innerHTML = `
    <div style="display:flex;gap:14px;align-items:center;padding:0 18px 14px">
      <div style="width:96px;flex:none">${mosaic(p).replace('class="mosaic', 'style="margin:0;border-radius:14px" class="mosaic')}</div>
      <div><b style="font-size:18px">${esc(p.name)}</b><div class="sub">${items.length} ${plural(items.length)}${miss ? ` · ждут агента: ${miss}` : ""}</div></div>
    </div>
    <div class="btns" style="margin-bottom:8px">
      ${items.length - miss ? `<button class="btn" data-act="plPlay">${icon("play")}Играть</button><button class="btn ghost" data-act="plShuffle">${icon("shuffle")}</button>` : ""}
      ${canDl ? `<button class="btn ghost" data-act="plDl">${icon("dl")}${canDl}</button>` : ""}
      ${miss ? `<button class="btn ghost" data-act="plAgent">${icon("spark")}Искать</button>` : ""}
      <button class="btn ghost" data-act="plEdit">${ui.edit ? "Готово" : "Изменить"}</button>
      <button class="btn ghost" data-act="plMore">${icon("more")}</button>
    </div>
    ${items.length ? `<ul class="list">${items.map((t, i) => (t.missing ? wantRow(t.want, i, { edit: ui.edit }) : row(t, i, { edit: ui.edit }))).join("")}</ul>`
      : empty("Плейлист пустой", "Найди песни во вкладке «Поиск» и добавь сюда")}`;
}

/* agent page */
function jobCard(j, open) {
  const exp = open || ui.openJob === j.id;
  const tr = j.trackId && tracks.get(j.trackId);
  return `<div class="job" data-job="${esc(j.id)}">
    <div class="job-h" data-jobtoggle="${esc(j.id)}"><img src="${esc(j.cover || PH)}" alt="" loading="lazy">
      <div class="tx"><b>${esc(j.title)}</b><span>${esc(j.artist)}</span></div><span class="st ${j.status}">${agent.STATUS[j.status]}</span></div>
    ${j.status === "downloading" ? `<div class="bar"><i style="width:${Math.round((j.progress || 0) * 100)}%"></i></div>` : ""}
    ${exp ? `<ul class="log">${j.steps.map((s) => `<li class="${s.kind}">${esc(s.text)}</li>`).join("")}</ul>` : ""}
    <div class="job-acts">
      ${j.status === "completed" && tr ? `<button class="mini-btn acc" data-jplay="${esc(j.id)}">${icon("play")}Слушать</button>` : ""}
      ${["notfound", "error"].includes(j.status) ? `<button class="mini-btn" data-jretry="${esc(j.id)}">${icon("retry")}Повторить</button>` : ""}
      ${["notfound", "error"].includes(j.status) ? `<a class="mini-btn acc" href="${esc(agent.bandcampUrl(j))}" target="_blank" rel="noopener">Bandcamp</a>` : ""}
      ${["notfound", "error"].includes(j.status) ? `<button class="mini-btn" data-jlink="${esc(j.id)}">По ссылке</button>` : ""}
      ${j.status === "notfound" && j.buy ? `<a class="mini-btn" href="${esc(j.buy)}" target="_blank" rel="noopener">iTunes</a>` : ""}
      ${j.status === "notfound" ? `<button class="mini-btn" data-act="add">${icon("plus")}Свой файл</button>` : ""}
      ${!exp ? `<button class="mini-btn" data-jobtoggle="${esc(j.id)}">Шаги</button>` : ""}
      ${["completed", "notfound", "error", "waiting"].includes(j.status) ? `<button class="mini-btn" data-jdel="${esc(j.id)}">${icon("x")}</button>` : ""}
    </div></div>`;
}
function renderAgent() {
  setHeader("AI Поиск");
  const js = agent.allJobs();
  const n = (s) => js.filter((j) => s.includes(j.status)).length;
  view.innerHTML = `
    <div class="stat"><div><b>${n(["waiting", "searching", "checking", "downloading"])}</b><span>в работе</span></div><div><b>${n(["completed"])}</b><span>скачано</span></div><div><b>${n(["notfound", "error"])}</b><span>не найдено</span></div></div>
    <p class="pad sub" style="margin:0 0 12px">Агент ищет каждую песню из избранного и плейлистов: сначала даёт кнопку поиска на Bandcamp, потом сам проверяет Jamendo, Internet Archive и ccMixter, сверяет название, исполнителя и длительность, проверяет лицензию и скачивает только то, что разрешено. Сервисы с защитой вроде Spotify он не трогает.</p>
    ${js.length ? js.map((j) => jobCard(j)).join("") + (n(["completed"]) ? `<div class="btns" style="justify-content:center"><button class="btn ghost" data-act="clearJobs">Убрать готовые</button></div>` : "")
      : empty("Пока пусто", "Найди песню во вкладке «Поиск» и добавь её в избранное или плейлист", `<button class="btn" data-act="goSearch">${icon("search")}К поиску</button>`)}`;
}

/* settings */
async function renderSettings() {
  setHeader("Настройки", true);
  const used = await usage();
  const a = account, th = currentTheme();
  const acc = !configured()
    ? `<b>Синхронизация</b><p>Вход через Google не настроен.</p>`
    : a.user
      ? `<div style="display:flex;gap:12px;align-items:center">${a.user.photo ? `<img src="${esc(a.user.photo)}" referrerpolicy="no-referrer" style="width:48px;height:48px;border-radius:50%">` : ""}<div><b>${esc(a.user.name || "")}</b><div class="sub">${esc(a.user.email || "")}</div></div></div>
         <p>${a.status === "ok" ? `Синхронизировано ${new Date(a.lastSync).toLocaleTimeString("ru", { hour: "2-digit", minute: "2-digit" })}` : a.status === "error" ? "Ошибка: " + esc(a.error) : "Синхронизирую…"}</p>
         <button class="btn ghost" data-act="logout">Выйти</button>`
      : `<b>Войди, чтобы не потерять музыку</b><p>Плейлисты, избранное и медиатека будут одинаковыми на Android и iPhone.</p><button class="btn" data-act="login">Войти через Google</button>`;
  view.innerHTML = `
    <div class="panel">${acc}</div>
    <div class="panel"><b>Тема</b><p>Цвета всего приложения и частиц на фоне</p>
      <div class="swatches">${Object.entries(THEMES).map(([id, t]) => `<button class="sw${id === th ? " on" : ""}" data-theme="${id}" style="background:${t.bg};color:${t.ink}"><i><s style="background:${t.acc}"></s><s style="background:${t.acc2}"></s><s style="background:${t.bg3}"></s></i>${t.name}</button>`).join("")}</div></div>
    <div class="panel"><label style="display:flex;gap:12px;align-items:center;justify-content:space-between"><span><b>Похожие песни после плейлиста</b><br><span class="sub">Когда очередь закончится и есть интернет, агент включит музыку под твой вкус</span></span>
      <input type="checkbox" id="autoplay" ${taste.autoplayOn() ? "checked" : ""} style="width:24px;height:24px;accent-color:var(--ember);flex:none"></label></div>
    <div class="panel"><b>Страна каталога</b><p>Откуда брать поиск и популярное</p>
      <select class="select" id="country">${C.COUNTRIES.map(([k, l]) => `<option value="${k}"${C.getCountry() === k ? " selected" : ""}>${l}</option>`).join("")}</select></div>
    <div class="panel">
      <div class="kv"><span>Треков</span><b>${tracks.size}</b></div>
      <div class="kv"><span>Скачано на телефон</span><b>${[...tracks.values()].filter(isDownloaded).length}</b></div>
      <div class="kv"><span>Плейлистов</span><b>${playlists.size}</b></div>
      <div class="kv"><span>Занято места</span><b>${mb(used)}</b></div>
    </div>
    <div class="panel"><b>Перенос плейлиста из Spotify</b>
      <p>Открой exportify.app, войди через Spotify и скачай плейлист в CSV. Потом в Медиатеке → Плейлисты нажми «Из Spotify (CSV)». Треки, которых у тебя нет, получит агент.</p></div>
    <div class="panel"><b>Откуда музыка</b>
      <p>Поиск и обложки берутся из каталога iTunes. Скачиваются только файлы со свободной лицензией (Jamendo, Internet Archive) и твои собственные. Тексты песен приходят из LRCLIB. Рекламы нет.</p>
      ${!isNative && isIOS ? `<p>На iPhone: «Поделиться» → «На экран Домой», и Ember будет запускаться как приложение.</p>` : ""}</div>
    <p class="pad sub" style="text-align:center">Ember 2.0</p>`;
  $("#autoplay").onchange = (e) => taste.setAutoplay(e.target.checked);
  $("#country").onchange = (e) => { C.setCountry(e.target.value); ui.top = null; ui.songs = []; toast("Страна изменена"); };
}

function render() {
  if (ui.view === "song") renderSong();
  else if (ui.view === "playlist") renderPlaylist();
  else if (ui.view === "settings") renderSettings();
  else if (ui.tab === "home") renderHome();
  else if (ui.tab === "search") renderSearch();
  else if (ui.tab === "library") renderLibrary();
  else if (ui.tab === "agent") renderAgent();
  paintBadge(); paintFav(); paintAgentDot();
}
function go(tab) {
  ui.tab = tab; ui.view = null; ui.edit = false;
  document.querySelectorAll("#tabs button").forEach((x) => x.classList.toggle("on", x.dataset.tab === tab));
  view.scrollTop = 0; render();
}
function open(v, extra = {}) { Object.assign(ui, extra, { view: v }); view.scrollTop = 0; render(); }
function paintAgentDot() { $("#agentDot").hidden = !agent.allJobs().some((j) => ["searching", "checking", "downloading"].includes(j.status)); }

/* ---------------- events ---------------- */
$("#tabs").onclick = (e) => {
  const b = e.target.closest("button"); if (!b) return;
  if (b.dataset.tab === "player") { if (!P.state.track) return toast("Сначала включи какую-нибудь песню"); return openFull(); }
  go(b.dataset.tab);
};
$("#backBtn").onclick = () => { ui.view = null; ui.edit = false; render(); };
$("#syncBadge").onclick = () => open("settings");

// adds a catalog song: real track if we have it, otherwise a placeholder + agent job
async function addSong(s, playlistId) {
  const k = agent.jobKey(s.title, s.artist);
  const owned = [...tracks.values()].find((t) => agent.jobKey(t.title, t.artist) === k);
  const p = playlists.get(playlistId);
  const has = p.items.some((i) => (owned && i.id === owned.id) || (i.m && agent.jobKey(i.m.title, i.m.artist) === k));
  if (has) return toast("Уже есть в «" + p.name + "»");
  const item = owned ? { id: owned.id } : { m: { title: s.title, artist: s.artist, album: s.album, duration: s.duration, cover: s.cover, buy: s.buy, genre: s.genre } };
  if (playlistId === "fav") p.items.unshift(item); else p.items.push(item);
  await savePlaylist(p);
  if (!owned) { agent.want(s); toast("Добавлено. Агент начал поиск"); } else toast("Добавлено в «" + p.name + "»");
  render();
}
function pickPlaylist(onPick) {
  const pls = sortedPlaylists();
  sheet(`<h3>Добавить в плейлист</h3>${pls.map((p) => `<button class="opt" data-act="${esc(p.id)}">${p.id === "fav" ? icon("heart") : icon("list")}${esc(p.name)}</button>`).join("")}<button class="opt" data-act="__new">${icon("plus")}Новый плейлист</button>`,
    async (pid) => {
      if (pid === "__new") { const n = await ask("Новый плейлист", "", "Название"); if (!n) return; const p = { id: "pl:" + uid(), name: n, items: [] }; await savePlaylist(p); pid = p.id; }
      onPick(pid);
    });
}

view.addEventListener("click", async (e) => {
  const d = e.target.closest("[data-act],[data-filter],[data-pl],[data-dl],[data-add],[data-more],[data-song],[data-top],[data-recent],[data-added],[data-goagent],[data-jobtoggle],[data-jretry],[data-jdel],[data-jplay],[data-jlink],[data-theme],[data-up],[data-down],[data-rm],.row");
  if (!d) return;
  const ds = d.dataset;
  if (ds.filter) { ui.libFilter = ds.filter; return renderLibrary(); }
  if (ds.pl) return open("playlist", { plId: ds.pl, edit: false });
  if (ds.song != null) return open("song", { song: ui.q ? ui.songs[+ds.song] : ui.top[+ds.song] });
  if (ds.top != null) return open("song", { song: ui.top[+ds.top] });
  if (ds.recent != null) { const l = recent.map((id) => tracks.get(id)).filter(Boolean).slice(0, 12); return playFrom(l, +ds.recent); }
  if (ds.added != null) { const l = [...tracks.values()].sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0)).slice(0, 12); return playFrom(l, +ds.added); }
  if (ds.goagent) return go("agent");
  if (ds.jobtoggle) { ui.openJob = ui.openJob === ds.jobtoggle ? null : ds.jobtoggle; return render(); }
  if (ds.jretry) return agent.retry(ds.jretry);
  if (ds.jdel) return agent.remove(ds.jdel);
  if (ds.jlink) return linkFor(agent.jobFor(ds.jlink));
  if (ds.jplay) { const j = agent.jobFor(ds.jplay); const t = tracks.get(j.trackId); return t && P.playList([t], 0); }
  if (ds.theme) { const t = applyTheme(ds.theme); embers.setPalette(t.dots); return renderSettings(); }
  if (ds.up || ds.down || ds.rm) {
    const p = playlists.get(ui.plId), i = +(ds.up ?? ds.down ?? ds.rm);
    if (ds.rm != null) p.items.splice(i, 1);
    else { const j = ds.up != null ? i - 1 : i + 1; if (j < 0 || j >= p.items.length) return; [p.items[i], p.items[j]] = [p.items[j], p.items[i]]; }
    await savePlaylist(p); return renderPlaylist();
  }
  if (ds.dl) { const t = currentList[+ds.dl]; await saveTrack({ ...t, ...(tracks.get(t.id) || {}) }); return queueDownload(tracks.get(t.id)); }
  if (ds.add) { const t = currentList[+ds.add]; if (!tracks.has(t.id)) await saveTrack({ ...t }); toast("Добавлено в медиатеку"); return render(); }
  if (ds.more) return trackMenu(currentList[+ds.more]);
  if (ds.act) return actions[ds.act]?.();
  if (d.classList.contains("row")) {
    const t = currentList[+ds.i];
    if (!t || ui.edit) return;
    if (t.missing) return trackMenu(t);
    playFrom(currentList, +ds.i);
  }
});
function playFrom(list, i) {
  const t = list[i];
  const ok = list.filter((x) => !x.missing && playable(x));
  const idx = ok.findIndex((x) => x.id === t.id);
  if (idx < 0) return toast(t.source === "local" ? "Файла нет на этом устройстве, добавь его заново" : "Трек недоступен");
  stopPreview(); P.playList(ok, idx);
}

const prevA = $("#previewAudio");
function stopPreview() { if (!prevA.paused) prevA.pause(); }
prevA.onended = prevA.onpause = () => ui.view === "song" && renderSong();

const actions = {
  add: pickFiles,
  goSearch: () => { go("search"); setTimeout(() => $("#sQ")?.focus(), 50); },
  goAgent: () => go("agent"),
  goLib: () => { ui.libFilter = "recentAdd"; go("library"); },
  research: doSearch,
  radio: async () => {
    if (!navigator.onLine) return toast("Для радио нужен интернет");
    toast("Подбираю похожее…");
    const r = await taste.radio({ library: [...tracks.values()].map((t) => ({ ...t, playable: playable(t) })), exclude: recent.slice(0, 20), count: 15 });
    if (!r.length) return toast("Пока не из чего подобрать. Послушай ещё немного");
    stopPreview(); P.playList(r, 0);
  },
  clearJobs: () => agent.clearFinished(),
  shuffleAll: () => { const l = currentList.filter(playable); if (!l.length) return; P.setShuffle(true); paintModes(); P.playList(l, (Math.random() * l.length) | 0); },
  newPl: async () => { const n = await ask("Новый плейлист", "", "Название"); if (n) { const p = { id: "pl:" + uid(), name: n, items: [] }; await savePlaylist(p); open("playlist", { plId: p.id }); } },
  csv: () => $("#csvIn").click(),
  songPlay: () => { const k = agent.jobKey(ui.song.title, ui.song.artist); const t = [...tracks.values()].find((x) => agent.jobKey(x.title, x.artist) === k && playable(x)); if (t) P.playList([t], 0); },
  preview: () => {
    const s = ui.song;
    if (!prevA.paused && prevA.dataset.src === s.preview) { prevA.pause(); return; }
    P.pause(); prevA.src = prevA.dataset.src = s.preview; prevA.play().catch(() => toast("Превью не загрузилось")); setTimeout(renderSong, 50);
  },
  songFav: async () => {
    const s = ui.song, k = agent.jobKey(s.title, s.artist), f = playlists.get("fav");
    const idx = f.items.findIndex((i) => (i.m && agent.jobKey(i.m.title, i.m.artist) === k) || (i.id && tracks.get(i.id) && agent.jobKey(tracks.get(i.id).title, tracks.get(i.id).artist) === k));
    if (idx >= 0) { f.items.splice(idx, 1); await savePlaylist(f); toast("Убрано из избранного"); return render(); }
    addSong(s, "fav");
  },
  songLink: () => linkFor(ui.song),
  linkNew: () => linkFor(null),
  songPl: () => pickPlaylist((pid) => addSong(ui.song, pid)),
  plPlay: () => { const l = currentList.filter(playable); if (!l.length) return; P.setShuffle(false); paintModes(); P.playList(l, 0); },
  plShuffle: () => { const l = currentList.filter(playable); if (!l.length) return; P.setShuffle(true); paintModes(); P.playList(l, (Math.random() * l.length) | 0); },
  plDl: () => currentList.filter((t) => t.source === "jamendo" && t.download && !isDownloaded(t)).forEach(queueDownload),
  plAgent: () => { currentList.filter((t) => t.missing).forEach((t) => { const j = agent.jobFor(agent.jobKey(t.title, t.artist)); if (!j || ["notfound", "error"].includes(j.status)) agent.want(t.want); }); toast("Агент ищет недостающие треки"); go("agent"); },
  plEdit: () => { ui.edit = !ui.edit; renderPlaylist(); },
  plMore: () => {
    const p = playlists.get(ui.plId);
    sheet(`<h3>${esc(p.name)}</h3>
      <button class="opt" data-act="cover">Сменить обложку</button>
      ${p.cover ? `<button class="opt" data-act="uncover">Убрать свою обложку</button>` : ""}
      ${p.id !== "fav" ? `<button class="opt" data-act="rename">Переименовать</button><button class="opt danger" data-act="del">Удалить плейлист</button>` : ""}`,
    async (act) => {
      if (act === "cover") { imgTarget = p.id; $("#imgIn").click(); }
      if (act === "uncover") { delete p.cover; await savePlaylist(p, false); render(); }
      if (act === "rename") { const n = await ask("Название", p.name); if (n) { p.name = n; await savePlaylist(p); render(); } }
      if (act === "del") { playlists.delete(p.id); await db.del("playlists", p.id); await markDeleted(p.id); push(); ui.view = null; render(); toast("Плейлист удалён"); }
    });
  },
  login: async () => { try { await signIn(); } catch (e) { toast("Не удалось войти: " + (e.message || e)); } },
  logout: async () => { await logOut(); render(); }
};

let imgTarget = null;
$("#imgIn").addEventListener("change", async (e) => {
  const f = e.target.files[0]; e.target.value = "";
  const p = playlists.get(imgTarget); imgTarget = null;
  if (!f || !p) return;
  // shrink to 600px so the database stays small
  try {
    const bmp = await createImageBitmap(f), s = Math.min(1, 600 / Math.max(bmp.width, bmp.height));
    const c = document.createElement("canvas"); c.width = bmp.width * s; c.height = bmp.height * s;
    c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
    p.cover = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.85));
  } catch { p.cover = f; }
  await savePlaylist(p, false); render(); toast("Обложка обновлена");
});

// Download a file the user is allowed to get (Bandcamp free download, artist site, bought track) by its link.
function linkFor(song) {
  const close = sheet(`<h3>Добавить по ссылке</h3>
    <p class="pad sub" style="margin-top:0">Вставь прямую ссылку на аудиофайл, который тебе разрешено скачать: бесплатная загрузка на Bandcamp, сайт артиста, купленный трек.</p>
    <form id="lkF"><div class="field"><input id="lkU" type="url" inputmode="url" placeholder="https://…/track.mp3"></div>
    ${song ? "" : `<div class="field"><input id="lkT" placeholder="Название"></div><div class="field"><input id="lkA" placeholder="Исполнитель"></div>`}</form>
    <div class="btns"><button class="btn" data-act="ok">${icon("dl")}Скачать</button><button class="btn ghost" data-act="cancel">Отмена</button></div>`,
  (act) => {
    if (act !== "ok") return;
    const url = $("#lkU").value.trim();
    if (!/^https?:\/\/\S+$/i.test(url)) { toast("Нужна ссылка, начинающаяся с https://"); return true; }
    const s = song || { title: $("#lkT").value.trim() || decodeURIComponent(url.split("/").pop().split("?")[0]).replace(/\.[^.]+$/, ""), artist: $("#lkA").value.trim() || "Неизвестный исполнитель" };
    agent.fromLink(s, url); toast("Скачиваю…"); go("agent");
  });
  $("#lkF").onsubmit = (e) => { e.preventDefault(); $('#sheet [data-act="ok"]').click(); };
  setTimeout(() => $("#lkU")?.focus(), 60);
}

function trackMenu(t) {
  if (t.missing) {
    const m = t.want, j = agent.jobFor(agent.jobKey(m.title, m.artist));
    return sheet(`<h3>${esc(m.title)}<div class="sub" style="font-weight:400">${esc(m.artist)}${j ? " · " + agent.STATUS[j.status] : ""}</div></h3>
      <button class="opt" data-act="agent">${icon("spark")}${j && !["notfound", "error"].includes(j.status) ? "Открыть в AI Поиске" : "Поручить агенту"}</button>
      <a class="opt" href="${esc(agent.bandcampUrl(m))}" target="_blank" rel="noopener">${icon("search")}Найти на Bandcamp</a>
      <button class="opt" data-act="link">${icon("dl")}Добавить по ссылке</button>
      <button class="opt" data-act="add">${icon("plus")}Добавить свой файл</button>
      ${m.buy ? `<a class="opt" href="${esc(m.buy)}" target="_blank" rel="noopener">Купить в iTunes</a>` : ""}
      ${ui.view === "playlist" ? `<button class="opt danger" data-act="rm">Убрать из плейлиста</button>` : ""}`,
    async (act) => {
      if (act === "agent") { if (!j || ["notfound", "error"].includes(j.status)) agent.want(m); ui.openJob = agent.jobKey(m.title, m.artist); go("agent"); }
      if (act === "add") pickFiles();
      if (act === "link") setTimeout(() => linkFor(m), 50);
      if (act === "rm") { const p = playlists.get(ui.plId); p.items = p.items.filter((i) => !(i.m && i.m.title === m.title && i.m.artist === m.artist)); await savePlaylist(p); render(); }
    });
  }
  const inLib = tracks.get(t.id), fav = playlists.get("fav").items.some((i) => i.id === t.id);
  sheet(`<h3>${esc(t.title)}<div class="sub" style="font-weight:400">${esc(t.artist)}${sizeOf(t) ? " · " + mb(sizeOf(t)) : ""}</div></h3>
    <button class="opt" data-act="next">${icon("next")}Играть следующим</button>
    <button class="opt" data-act="fav">${icon("heart")}${fav ? "Убрать из избранного" : "В избранное"}</button>
    <button class="opt" data-act="pl">${icon("list")}В плейлист…</button>
    ${!inLib ? `<button class="opt" data-act="lib">${icon("plus")}В медиатеку</button>` : ""}
    ${t.source === "jamendo" && t.download && !isDownloaded(inLib || t) ? `<button class="opt" data-act="dl">${icon("dl")}Скачать на телефон</button>` : ""}
    ${inLib && inLib.source === "jamendo" && isDownloaded(inLib) ? `<button class="opt" data-act="undl">Удалить загрузку (останется онлайн)</button>` : ""}
    ${inLib ? `<button class="opt" data-act="lrc">Добавить текст (.lrc)</button>` : ""}
    ${t.page ? `<a class="opt" href="${esc(t.page)}" target="_blank" rel="noopener">Страница источника</a>` : ""}
    ${ui.view === "playlist" ? `<button class="opt danger" data-act="rmpl">Убрать из плейлиста</button>` : ""}
    ${inLib ? `<button class="opt danger" data-act="rm">Удалить из медиатеки</button>` : ""}`,
  async (act) => {
    const ensure = async () => { if (!tracks.has(t.id)) await saveTrack({ ...t }); return tracks.get(t.id); };
    if (act === "next") { if (!playable(t)) return toast("Трек недоступен на этом устройстве"); P.playNext(t); toast("Будет следующим"); }
    if (act === "fav") { await ensure(); await toggleFav(t.id); }
    if (act === "lib") { await ensure(); toast("Добавлено в медиатеку"); render(); }
    if (act === "dl") queueDownload(await ensure());
    if (act === "undl") { await removeDownload(inLib); render(); toast("Загрузка удалена"); }
    if (act === "lrc") { lrcTarget = t.id; const fi = $("#fileIn"); fi.accept = ".lrc,text/plain"; fi.click(); setTimeout(() => (fi.accept = "audio/*,.mp3,.m4a,.flac,.ogg,.wav,.opus,.lrc"), 500); }
    if (act === "rmpl") { const p = playlists.get(ui.plId); p.items = p.items.filter((i) => i.id !== t.id); await savePlaylist(p); render(); }
    if (act === "rm") { await removeTrack(t.id); render(); toast("Удалено"); }
    if (act === "pl") setTimeout(() => pickPlaylist(async (pid) => {
      await ensure(); const p = playlists.get(pid);
      if (p.items.some((i) => i.id === t.id)) return toast("Уже есть в плейлисте");
      p.items.push({ id: t.id }); await savePlaylist(p); toast("Добавлено в «" + p.name + "»"); render();
    }), 50);
  });
}

async function toggleFav(id) {
  const f = playlists.get("fav");
  const has = f.items.some((i) => i.id === id);
  f.items = has ? f.items.filter((i) => i.id !== id) : [{ id }, ...f.items];
  await savePlaylist(f); paintFav(); toast(has ? "Убрано из избранного" : "Добавлено в избранное");
  if (ui.tab === "playlists") render();
}

/* ---------------- Spotify CSV import ---------------- */
function parseCSV(text) {
  const rows = []; let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim()));
}
$("#csvIn").addEventListener("change", async (e) => {
  const f = e.target.files[0]; e.target.value = ""; if (!f) return;
  const rows = parseCSV(await f.text());
  if (rows.length < 2) return toast("Файл пустой или не CSV");
  const h = rows[0].map((x) => x.trim().toLowerCase());
  const ci = (...names) => h.findIndex((x) => names.includes(x));
  let ti = ci("track name", "name", "title", "track"), ai = ci("artist name(s)", "artist name", "artists", "artist"), al = ci("album name", "album");
  if (ti < 0) { ti = 0; ai = 1; }
  const entries = rows.slice(1).map((r) => ({ title: (r[ti] || "").trim(), artist: (r[ai] || "").split(/[;,]/)[0].trim(), album: al >= 0 ? (r[al] || "").trim() : "" })).filter((x) => x.title);
  const name = (await ask("Название плейлиста", f.name.replace(/\.csv$/i, "").replace(/_/g, " "))) || "Из Spotify";
  const byKey = new Map([...tracks.values()].map((t) => [key(t.title, t.artist), t.id]));
  const items = []; let found = 0, jm = 0;
  for (let i = 0; i < entries.length; i++) {
    const en = entries[i];
    toast(`Ищу треки: ${i + 1} из ${entries.length}`, 60000);
    let id = byKey.get(key(en.title, en.artist));
    if (!id && J.hasKey() && navigator.onLine) {
      const m = await J.findMatch(en.title, en.artist);
      if (m) { if (!tracks.has(m.id)) await saveTrack(m, false); id = m.id; jm++; }
    }
    if (id) { found++; items.push({ id }); } else { items.push({ m: en }); agent.want(en); }
  }
  const p = { id: "pl:" + uid(), name, items };
  await savePlaylist(p);
  ui.tab = "library"; ui.libFilter = "pl";
  document.querySelectorAll("#tabs button").forEach((x) => x.classList.toggle("on", x.dataset.tab === "library"));
  open("playlist", { plId: p.id });
  toast(`Найдено ${found} из ${entries.length}. Остальные ищет агент`, 5000);
});

/* ---------------- player UI ---------------- */
const full = $("#full"), seekEl = $("#seek");
let seeking = false;
const embers = startEmbers($("#bg"), () => P.state.playing);

function paintBadge() {
  const b = $("#syncBadge");
  b.innerHTML = account.user?.photo ? `<img src="${esc(account.user.photo)}" referrerpolicy="no-referrer" alt="">` : account.user ? esc((account.user.name || "?")[0]) : icon("cloud");
}
function paintFav() {
  const t = P.state.track;
  $("#fullFav").classList.toggle("on", !!t && !!playlists.get("fav")?.items.some((i) => i.id === t.id));
}
function paintModes() {
  $("#shuffle").classList.toggle("on", P.state.shuffle);
  const r = $("#repeat"); r.classList.toggle("on", P.state.repeat !== "off");
  r.innerHTML = icon("repeat") + (P.state.repeat === "one" ? `<small style="position:absolute;font-size:10px;font-weight:800;margin-top:1px">1</small>` : "");
}
function paintPlay() {
  const ic = P.state.playing ? "pause" : "play";
  $("#play").innerHTML = icon(ic); $("#miniPlay").innerHTML = icon(ic);
  full.classList.toggle("paused", !P.state.playing);
}
function paintTime() {
  const a = P.el, d = a.duration || P.state.track?.duration || 0, c = a.currentTime || 0;
  const pct = d ? (c / d) * 100 : 0;
  $("#miniBar").style.width = pct + "%";
  if (!seeking) { seekEl.value = d ? Math.round((c / d) * 1000) : 0; seekEl.style.setProperty("--p", pct + "%"); $("#tCur").textContent = fmt(c); }
  $("#tDur").textContent = fmt(d);
  syncLyrics(c);
}

async function paintTrack() {
  const t = P.state.track;
  $("#mini").hidden = !t;
  if (!t) return;
  const full_t = tracks.get(t.id) || t, c = cover(full_t);
  $("#miniCover").src = $("#fullCover").src = c;
  $("#miniTitle").textContent = $("#fullTitle").textContent = t.title;
  $("#miniArtist").textContent = $("#fullArtist").textContent = t.artist;
  P.setCoverForMeta(full_t.coverUrl || ""); P.refreshMeta();
  paintFav(); paintQueue();
  recent = [t.id, ...recent.filter((x) => x !== t.id)].slice(0, 60); db.put("kv", recent, "recent").catch(() => {});
  if (ui.view !== "settings") render();
  const pal = await coverColors(c);
  const rgb = (p) => `rgb(${p.join(",")})`;
  if (pal) { embers.setPalette(pal); full.style.setProperty("--c1", rgb(pal[0])); full.style.setProperty("--c2", rgb(pal[1] || pal[0])); }
  else { embers.setPalette(THEMES[currentTheme()].dots); full.style.removeProperty("--c1"); full.style.removeProperty("--c2"); }
  loadLyrics();
}

function paintQueue() {
  const q = $("#queue"), s = P.state;
  q.innerHTML = `<ul class="list">${s.order.map((qi, pos) => { const t = s.queue[qi]; return `<li class="row${pos === s.pos ? " playing" : ""}" data-q="${pos}"><img class="cov" src="${esc(cover(tracks.get(t.id) || t))}" alt=""><div class="tx"><b>${esc(t.title)}</b><span>${t.radio ? `<span class="tag off">похожее</span>` : ""}${esc(t.artist)}</span></div></li>`; }).join("")}</ul>`;
}
$("#queue").onclick = (e) => { const r = e.target.closest("[data-q]"); if (r) P.jump(+r.dataset.q); };

/* lyrics */
let lyr = { lines: [], idx: -1, forId: null };
async function loadLyrics(force = false) {
  const t = P.state.track; if (!t) return;
  const box = $("#lyrics");
  if (!force && lyr.forId === t.id) return;
  lyr = { lines: [], idx: -1, forId: t.id };
  const rec = tracks.get(t.id);
  let data = rec?.lrc ? { synced: rec.lrc } : rec?.lyr || null;
  if (!data) {
    box.className = "pane lyrics" + (box.classList.contains("on") ? " on" : "");
    box.innerHTML = `<p class="note">Ищу текст…</p>`;
    data = navigator.onLine ? await fetchLyrics(t).catch(() => null) : null;
    if (rec && data) { rec.lyr = data; await db.put("tracks", rec); }
    if (P.state.track?.id !== t.id) return;
  }
  const on = box.classList.contains("on") ? " on" : "";
  if (data?.synced) {
    lyr.lines = parseLRC(data.synced).filter((l) => l.text);
    box.className = "pane lyrics" + on;
    box.innerHTML = lyr.lines.map((l, i) => `<p data-l="${i}">${esc(l.text)}</p>`).join("");
  } else if (data?.plain) {
    box.className = "pane lyrics plain" + on;
    box.innerHTML = data.plain.split("\n").map((l) => `<p>${esc(l) || "&nbsp;"}</p>`).join("");
  } else {
    box.className = "pane lyrics plain" + on;
    box.innerHTML = `<p class="note">${data?.instrumental ? "Это инструментал, слов нет" : navigator.onLine ? "Текст не нашёлся. Можно добавить свой .lrc через ⋯ у трека." : "Без интернета текст не найти"}</p>`;
  }
}
function syncLyrics(time) {
  if (!lyr.lines.length) return;
  let i = lyr.lines.findIndex((l) => l.t > time + 0.25) - 1;
  if (i === -2) i = lyr.lines.length - 1;
  if (i === lyr.idx) return;
  lyr.idx = i;
  const box = $("#lyrics");
  box.querySelectorAll("p").forEach((p, k) => { p.classList.toggle("on", k === i); p.classList.toggle("past", k < i); });
  const cur = box.querySelector(`[data-l="${i}"]`);
  if (cur && box.classList.contains("on")) box.scrollTo({ top: cur.offsetTop - box.clientHeight * 0.35, behavior: "smooth" });
}
$("#lyrics").onclick = (e) => { const p = e.target.closest("[data-l]"); if (p) P.seek(lyr.lines[+p.dataset.l].t); };

/* controls */
function openFull() { full.classList.add("open"); full.setAttribute("aria-hidden", "false"); }
$("#miniOpen").onclick = $("#miniCover").onclick = openFull;
const volEl = $("#vol");
try { const v = +localStorage.getItem("ember.vol"); if (v >= 0 && localStorage.getItem("ember.vol") != null) { P.el.volume = v / 100; volEl.value = v; } } catch {}
volEl.oninput = () => { P.el.volume = volEl.value / 100; try { localStorage.setItem("ember.vol", volEl.value); } catch {} };
// iOS ignores page volume (hardware buttons only), so hide the slider there
if (isIOS) $("#volRow").hidden = true;
$("#fullClose").onclick = () => { full.classList.remove("open"); full.setAttribute("aria-hidden", "true"); };
let sy = null;
full.addEventListener("touchstart", (e) => { sy = e.target.closest(".pane:not([data-pane=cover]),input") ? null : e.touches[0].clientY; }, { passive: true });
full.addEventListener("touchend", (e) => { if (sy != null && e.changedTouches[0].clientY - sy > 110) $("#fullClose").click(); sy = null; });
$("#fullSeg").onclick = (e) => {
  const b = e.target.closest("button"); if (!b) return;
  document.querySelectorAll("#fullSeg button").forEach((x) => x.classList.toggle("on", x === b));
  document.querySelectorAll(".full .pane").forEach((p) => p.classList.toggle("on", p.dataset.pane === b.dataset.p));
  if (b.dataset.p === "lyrics") { lyr.idx = -1; syncLyrics(P.el.currentTime); }
  if (b.dataset.p === "queue") { paintQueue(); $("#queue .playing")?.scrollIntoView({ block: "center" }); }
};
$("#fullMore").onclick = () => P.state.track && trackMenu(tracks.get(P.state.track.id) || P.state.track);
$("#fullFav").onclick = async () => { const t = P.state.track; if (!t) return; if (!tracks.has(t.id)) await saveTrack({ ...t }); toggleFav(t.id); };
$("#play").onclick = $("#miniPlay").onclick = () => P.toggle();
$("#next").onclick = $("#miniNext").onclick = () => P.next();
$("#prev").onclick = () => P.prev();
$("#shuffle").onclick = () => { P.setShuffle(!P.state.shuffle); paintModes(); };
$("#repeat").onclick = () => { P.cycleRepeat(); paintModes(); };
seekEl.oninput = () => { seeking = true; const d = P.el.duration || 0; $("#tCur").textContent = fmt((seekEl.value / 1000) * d); seekEl.style.setProperty("--p", seekEl.value / 10 + "%"); };
seekEl.onchange = () => { P.seek((seekEl.value / 1000) * (P.el.duration || 0)); seeking = false; };
$("#miniNext").innerHTML = icon("next");

// what was really listened to, for the taste agent
let listen = { t: null, sec: 0, last: 0 };
P.on((what) => {
  if (what === "time") {
    const c = P.el.currentTime, d = c - listen.last;
    if (P.state.playing && d > 0 && d < 2) listen.sec += d;
    listen.last = c;
  } else if (what === "track") {
    if (listen.t) taste.record(listen.t, listen.sec, listen.t.duration || 0);
    listen = { t: P.state.track, sec: 0, last: 0 };
  }
});
addEventListener("pagehide", () => { if (listen.t) { taste.record(listen.t, listen.sec, listen.t.duration || 0); listen.sec = 0; } });
P.on((what) => {
  if (what === "time") paintTime();
  else if (what === "state") paintPlay();
  else if (what === "track") paintTrack();
  else if (what === "queue") paintQueue();
  else if (what === "error") toast("Не получилось воспроизвести трек");
});
onAccount(() => { paintBadge(); if (ui.view === "settings") renderSettings(); });
addEventListener("online", () => ui.tab === "search" && !ui.results.length && doSearch());

/* ---------------- start ---------------- */
// any cover that fails to load (offline, blocked host) falls back to the ember placeholder
document.addEventListener("error", (e) => { const t = e.target; if (t.tagName === "IMG" && t.src !== PH) t.src = PH; }, true);
(async () => {
  embers.setPalette(applyTheme(currentTheme()).dots);
  paintPlay(); paintModes(); paintBadge();
  try { await loadAll(); } catch (e) { toast("Хранилище недоступно: " + e.message, 6000); }
  persist();
  render();
  await taste.loadTaste();
  P.setQueueEndHook(async (inQueue) => {
    if (!taste.autoplayOn() || !navigator.onLine) return [];
    const r = await taste.radio({ library: [...tracks.values()].map((t) => ({ ...t, playable: playable(t) })), exclude: [...inQueue, ...recent.slice(0, 30)] });
    if (r.length) toast("Плейлист закончился, включаю похожее");
    return r;
  });
  await agent.initAgent(async (job, track) => {
    // file found by the agent: save it and put it in place of every placeholder waiting for this song
    await saveTrack(track, false);
    for (const p of playlists.values()) {
      let hit = false;
      p.items = p.items.map((it) => { if (it.m && key(it.m.title, it.m.artist) === job.id) { hit = true; return { id: track.id }; } return it; });
      if (hit) await savePlaylist(p, false);
    }
    push();
  });
  let rt = 0;
  agent.onJobs(() => {
    paintAgentDot();
    clearTimeout(rt);
    rt = setTimeout(() => { if (ui.tab === "agent" && !ui.view || ui.view === "song" || ui.view === "playlist" || (ui.tab === "home" && !ui.view)) render(); }, 120);
  });
  if (!isNative && "serviceWorker" in navigator && location.protocol === "https:") {
    // drop workers left by older versions of the site (different scope), then register ours
    navigator.serviceWorker.getRegistrations().then((rs) => rs.forEach((r) => { if (!location.href.startsWith(r.scope) || r.scope === new URL("../", location.href).href) r.unregister(); })).catch(() => {});
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
  if (isNative) {
    try { const { StatusBar, Style } = await import("@capacitor/status-bar"); StatusBar.setStyle({ style: Style.Dark }); StatusBar.setBackgroundColor({ color: "#14100e" }); } catch {}
    try { const { SplashScreen } = await import("@capacitor/splash-screen"); SplashScreen.hide(); } catch {}
  }
})();
