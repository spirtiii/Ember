import { db, persist, usage } from "./db.js";
import { readTags, audioDuration } from "./tags.js";
import * as J from "./jamendo.js";
import { parseLRC, fetchLyrics } from "./lyrics.js";
import * as P from "./player.js";
import { startEmbers, coverColors } from "./bg.js";
import { isNative, isIOS, downloadAudio, deleteFile } from "./platform.js";
import { initSync, signIn, logOut, push, account, onAccount, configured } from "./sync.js";

/* ---------------- helpers ---------------- */
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const norm = (s) => (s || "").toLowerCase().replace(/\(.*?\)|\[.*?\]|feat\..*$/g, "").replace(/[^\p{L}\p{N}]+/gu, "");
const key = (title, artist) => norm(title) + "|" + norm((artist || "").split(/[;,&]| x | feat/i)[0]);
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
const coverURLs = new Map();
const downloads = new Map(); // id -> progress 0..1

async function loadAll() {
  for (const t of await db.all("tracks")) tracks.set(t.id, t);
  for (const p of await db.all("playlists")) playlists.set(p.id, p);
  deleted = (await db.get("kv", "deleted")) || {};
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
const META = ["id", "source", "jamendoId", "title", "artist", "album", "duration", "coverUrl", "stream", "download", "license", "page", "addedAt"];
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
    t.audio = f.slice(0, f.size, f.type || "audio/mpeg");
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
      Object.assign(cur, res);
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
const ui = { tab: "library", libFilter: "all", libQuery: "", openPl: null, searchQ: "", genre: "", results: [], searching: false, searchErr: "" };
const view = $("#view");

function row(t, i, opts = {}) {
  const cur = P.state.track?.id === t.id;
  const dl = downloads.has(t.id);
  const tags = [
    t.source === "jamendo" ? `<span class="tag">CC</span>` : "",
    isDownloaded(t) ? "" : t.source === "local" ? `<span class="tag off">нет файла</span>` : `<span class="tag off">онлайн</span>`
  ].join("");
  const right = opts.searchRow
    ? (isDownloaded(tracks.get(t.id) || t) ? `<span class="icon-btn on">${icon("check")}</span>`
      : dl ? `<span class="icon-btn" data-prog="${esc(t.id)}">…</span>`
      : t.download ? `<button class="icon-btn" data-dl="${i}" aria-label="Скачать">${icon("dl")}</button>`
      : `<button class="icon-btn" data-add="${i}" aria-label="В медиатеку">${icon("plus")}</button>`)
    : dl ? `<span class="icon-btn" data-prog="${esc(t.id)}">…</span>` : "";
  return `<li class="row${cur ? " playing" : ""}${playable(t) ? "" : " missing"}" data-i="${i}">
    <img class="cov" src="${esc(cover(t))}" alt="" loading="lazy">
    <div class="tx"><b>${esc(t.title)}</b><span>${tags}${esc(t.artist)}${t.duration ? " · " + fmt(t.duration) : ""}</span></div>
    ${right}<button class="icon-btn" data-more="${i}" aria-label="Ещё">${icon("more")}</button></li>`;
}

function empty(title, text, btn = "") { return `<div class="empty"><div class="em"></div><b>${title}</b>${text}${btn ? `<div style="margin-top:18px">${btn}</div>` : ""}</div>`; }

function libraryList() {
  const q = norm(ui.libQuery);
  return [...tracks.values()]
    .filter((t) => ui.libFilter === "all" || (ui.libFilter === "dl" && isDownloaded(t)) || (ui.libFilter === "local" && t.source === "local") || (ui.libFilter === "jm" && t.source === "jamendo"))
    .filter((t) => !q || norm(t.title + t.artist + t.album).includes(q))
    .sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
}

let currentList = [];
function renderLibrary() {
  $("#screenTitle").textContent = "Медиатека";
  const list = currentList = libraryList();
  const chips = [["all", "Все"], ["dl", "Скачанные"], ["local", "Мои файлы"], ["jm", "Jamendo"]]
    .map(([k, l]) => `<button class="chip${ui.libFilter === k ? " on" : ""}" data-filter="${k}">${l}</button>`).join("");
  view.innerHTML = `
    <div class="field">${icon("search")}<input id="libQ" placeholder="Искать в медиатеке" value="${esc(ui.libQuery)}"></div>
    <div class="chips">${chips}</div>
    <div class="btns" style="margin-bottom:6px">
      <button class="btn" data-act="add">${icon("plus")}Добавить файлы</button>
      ${list.length ? `<button class="btn ghost" data-act="shuffleAll">${icon("shuffle")}Перемешать</button>` : ""}
    </div>
    ${list.length ? `<ul class="list">${list.map((t, i) => row(t, i)).join("")}</ul>`
      : tracks.size ? empty("Ничего не нашлось", "Попробуй другой запрос или фильтр")
      : empty("Здесь пока тихо", "Добавь свои треки с телефона или найди бесплатную музыку во вкладке «Поиск»")}`;
  const qi = $("#libQ");
  qi.oninput = () => { ui.libQuery = qi.value; const pos = qi.selectionStart; renderLibrary(); const n = $("#libQ"); n.focus(); n.setSelectionRange(pos, pos); };
}

function renderSearch() {
  $("#screenTitle").textContent = "Поиск";
  if (!J.hasKey()) {
    view.innerHTML = `<div class="panel"><b>Поиск музыки ещё не подключён</b><p>Нужен бесплатный Client ID с devportal.jamendo.com. Его вписывают в config.js.</p></div>`;
    return;
  }
  currentList = ui.results;
  const chips = J.GENRES.map(([k, l]) => `<button class="chip${ui.genre === k && !ui.searchQ ? " on" : ""}" data-genre="${k}">${l}</button>`).join("");
  view.innerHTML = `
    <form class="field" id="sForm">${icon("search")}<input id="sQ" type="search" enterkeyhint="search" placeholder="Исполнитель или трек" value="${esc(ui.searchQ)}"></form>
    <div class="chips">${chips}</div>
    <p class="pad sub" style="margin:0 0 6px">Бесплатная музыка с Jamendo под лицензиями Creative Commons</p>
    ${ui.searching ? `<div class="empty"><div class="em"></div>Ищу…</div>`
      : ui.searchErr ? empty("Не получилось", esc(ui.searchErr))
      : ui.results.length ? `<ul class="list">${ui.results.map((t, i) => row(tracks.get(t.id) || t, i, { searchRow: true })).join("")}</ul>`
      : empty("Ничего не найдено", "На Jamendo нет мейнстрима, но много хорошей независимой музыки. Попробуй жанр выше.")}`;
  $("#sForm").onsubmit = (e) => { e.preventDefault(); ui.searchQ = $("#sQ").value.trim(); $("#sQ").blur(); doSearch(); };
}
async function doSearch() {
  ui.searching = true; ui.searchErr = ""; renderSearch();
  try { ui.results = await J.search(ui.searchQ, { tag: ui.searchQ ? "" : ui.genre }); }
  catch (e) { ui.results = []; ui.searchErr = navigator.onLine ? e.message : "Нет интернета"; }
  ui.searching = false; if (ui.tab === "search") renderSearch();
}

function mosaic(p) {
  if (p.id === "fav") return `<div class="mosaic fav">${icon("heart")}</div>`;
  const imgs = p.items.map((i) => i.id && tracks.get(i.id)).filter(Boolean).slice(0, 4).map(cover);
  if (!imgs.length) return `<div class="mosaic one"><img src="${PH}" alt=""></div>`;
  if (imgs.length < 4) return `<div class="mosaic one"><img src="${esc(imgs[0])}" alt=""></div>`;
  return `<div class="mosaic">${imgs.map((s) => `<img src="${esc(s)}" alt="">`).join("")}</div>`;
}

function renderPlaylists() {
  if (ui.openPl && playlists.has(ui.openPl)) return renderPlaylist(playlists.get(ui.openPl));
  ui.openPl = null;
  $("#screenTitle").textContent = "Плейлисты";
  const pls = [...playlists.values()].sort((a, b) => (a.id === "fav" ? -1 : b.id === "fav" ? 1 : (b.updatedAt || 0) - (a.updatedAt || 0)));
  view.innerHTML = `
    <div class="btns" style="margin-bottom:14px">
      <button class="btn" data-act="newPl">${icon("plus")}Новый</button>
      <button class="btn ghost" data-act="csv">Из Spotify (CSV)</button>
    </div>
    <div class="cards">${pls.map((p) => `<button class="card" data-pl="${esc(p.id)}">${mosaic(p)}<b>${esc(p.name)}</b><span class="sub">${p.items.length} ${plural(p.items.length)}</span></button>`).join("")}</div>`;
}
const plural = (n) => (n % 10 === 1 && n % 100 !== 11 ? "трек" : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? "трека" : "треков");

function renderPlaylist(p) {
  $("#screenTitle").textContent = p.name;
  const items = p.items.map((it) => (it.id ? tracks.get(it.id) : null) || (it.m ? { id: "m:" + it.m.title + it.m.artist, missing: true, title: it.m.title, artist: it.m.artist, source: "missing" } : null)).filter(Boolean);
  currentList = items;
  const miss = items.filter((t) => t.missing).length;
  const canDl = items.filter((t) => t.source === "jamendo" && t.download && !isDownloaded(t)).length;
  view.innerHTML = `
    <div class="btns" style="margin-bottom:8px">
      <button class="btn ghost" data-act="back">‹ Назад</button>
      ${items.length - miss ? `<button class="btn" data-act="plPlay">${icon("play")}Играть</button><button class="btn ghost" data-act="plShuffle">${icon("shuffle")}</button>` : ""}
      ${canDl ? `<button class="btn ghost" data-act="plDl">${icon("dl")}Скачать (${canDl})</button>` : ""}
      ${p.id !== "fav" ? `<button class="btn ghost" data-act="plMore">${icon("more")}</button>` : ""}
    </div>
    ${miss ? `<p class="pad sub">Не хватает треков: ${miss}. Добавь их своими файлами, и они встанут на место сами.</p>` : ""}
    ${items.length ? `<ul class="list">${items.map((t, i) => (t.missing
      ? `<li class="row missing" data-i="${i}"><img class="cov" src="${PH}" alt=""><div class="tx"><b>${esc(t.title)}</b><span><span class="tag off">нет</span>${esc(t.artist)}</span></div><button class="icon-btn" data-more="${i}">${icon("more")}</button></li>`
      : row(t, i))).join("")}</ul>`
      : empty("Плейлист пустой", "Добавляй треки через ⋯ в медиатеке или в поиске")}`;
}

async function renderProfile() {
  $("#screenTitle").textContent = "Профиль";
  const used = await usage();
  const dlCount = [...tracks.values()].filter(isDownloaded).length;
  const a = account;
  const acc = !configured()
    ? `<b>Синхронизация</b><p>Вход через Google ещё не настроен (нужен firebaseConfig в config.js).</p>`
    : a.user
      ? `<div style="display:flex;gap:12px;align-items:center">${a.user.photo ? `<img src="${esc(a.user.photo)}" referrerpolicy="no-referrer" style="width:48px;height:48px;border-radius:50%">` : ""}<div><b>${esc(a.user.name || "")}</b><div class="sub">${esc(a.user.email || "")}</div></div></div>
         <p>${a.status === "ok" ? `Синхронизировано ${new Date(a.lastSync).toLocaleTimeString("ru", { hour: "2-digit", minute: "2-digit" })}` : a.status === "error" ? "Ошибка: " + esc(a.error) : "Синхронизирую…"}</p>
         <button class="btn ghost" data-act="logout">Выйти</button>`
      : `<b>Войди, чтобы не потерять музыку</b><p>Плейлисты, избранное и медиатека будут одинаковыми на Android и iPhone.</p>
         <button class="btn" data-act="login">Войти через Google</button>`;
  view.innerHTML = `
    <div class="panel">${acc}</div>
    <div class="panel">
      <div class="kv"><span>Треков в медиатеке</span><b>${tracks.size}</b></div>
      <div class="kv"><span>Скачано на телефон</span><b>${dlCount}</b></div>
      <div class="kv"><span>Плейлистов</span><b>${playlists.size}</b></div>
      <div class="kv"><span>Занято места</span><b>${(used / 1048576).toFixed(used > 1e9 ? 0 : 1)} МБ</b></div>
    </div>
    <div class="panel"><b>Как перенести плейлист из Spotify</b>
      <p>Открой exportify.app в браузере, войди через Spotify и скачай нужный плейлист в CSV. Потом в «Плейлисты» нажми «Из Spotify (CSV)». Ember найдёт треки, которые уже есть у тебя или бесплатно лежат на Jamendo, а остальные отметит, чтобы ты добавил их своими файлами.</p></div>
    <div class="panel"><b>Откуда музыка</b>
      <p>Твои файлы и треки с Jamendo под лицензиями Creative Commons. Скачиваются только треки, у которых автор разрешил загрузку. Тексты песен берутся из LRCLIB или из твоих .lrc файлов. Реклама не показывается.</p>
      ${!isNative && isIOS ? `<p>На iPhone открой этот сайт в Safari, нажми «Поделиться» → «На экран Домой», и Ember будет запускаться как приложение.</p>` : ""}</div>
    <p class="pad sub" style="text-align:center">Ember 1.0</p>`;
}

function render() {
  if (ui.tab === "library") renderLibrary();
  else if (ui.tab === "search") renderSearch();
  else if (ui.tab === "playlists") renderPlaylists();
  else renderProfile();
  paintBadge(); paintFav();
}

/* ---------------- events ---------------- */
$("#tabs").onclick = (e) => {
  const b = e.target.closest("button"); if (!b) return;
  if (ui.tab === b.dataset.tab && b.dataset.tab === "playlists") ui.openPl = null;
  ui.tab = b.dataset.tab;
  document.querySelectorAll("#tabs button").forEach((x) => x.classList.toggle("on", x === b));
  view.scrollTop = 0; render();
  if (ui.tab === "search" && J.hasKey() && !ui.results.length && !ui.searching) doSearch();
};
$("#syncBadge").onclick = () => $('#tabs [data-tab="profile"]').click();

view.addEventListener("click", async (e) => {
  const d = e.target.closest("[data-act],[data-filter],[data-genre],[data-pl],[data-dl],[data-add],[data-more],.row");
  if (!d) return;
  const ds = d.dataset;
  if (ds.filter) { ui.libFilter = ds.filter; return renderLibrary(); }
  if (ds.genre != null) { ui.genre = ds.genre; ui.searchQ = ""; return doSearch(); }
  if (ds.pl) { ui.openPl = ds.pl; view.scrollTop = 0; return render(); }
  if (ds.dl) { const t = currentList[+ds.dl]; await saveTrack({ ...t, ...(tracks.get(t.id) || {}) }); return queueDownload(tracks.get(t.id)); }
  if (ds.add) { const t = currentList[+ds.add]; if (!tracks.has(t.id)) await saveTrack({ ...t }); toast("Добавлено в медиатеку"); return render(); }
  if (ds.more) return trackMenu(currentList[+ds.more]);
  if (ds.act) return actions[ds.act]?.();
  if (d.classList.contains("row")) {
    const t = currentList[+ds.i];
    if (t.missing) return trackMenu(t);
    const list = currentList.filter((x) => !x.missing && playable(x));
    const idx = list.findIndex((x) => x.id === t.id);
    if (idx < 0) return toast(t.source === "local" ? "Файла нет на этом устройстве, добавь его заново" : "Трек недоступен");
    P.playList(list, idx);
  }
});

const actions = {
  add: pickFiles,
  shuffleAll: () => { const l = currentList.filter(playable); if (!l.length) return; P.setShuffle(true); P.playList(l, (Math.random() * l.length) | 0); paintModes(); },
  back: () => { ui.openPl = null; render(); },
  newPl: async () => { const n = await ask("Новый плейлист", "", "Название"); if (n) { await savePlaylist({ id: "pl:" + uid(), name: n, items: [] }); render(); } },
  csv: () => $("#csvIn").click(),
  plPlay: () => { const l = currentList.filter(playable); P.setShuffle(false); paintModes(); P.playList(l, 0); },
  plShuffle: () => { const l = currentList.filter(playable); P.setShuffle(true); paintModes(); P.playList(l, (Math.random() * l.length) | 0); },
  plDl: () => currentList.filter((t) => t.source === "jamendo" && t.download && !isDownloaded(t)).forEach(queueDownload),
  plMore: () => {
    const p = playlists.get(ui.openPl);
    sheet(`<h3>${esc(p.name)}</h3><button class="opt" data-act="rename">Переименовать</button><button class="opt danger" data-act="del">Удалить плейлист</button>`,
      async (act) => {
        if (act === "rename") { const n = await ask("Название", p.name); if (n) { p.name = n; await savePlaylist(p); render(); } }
        if (act === "del") { playlists.delete(p.id); await db.del("playlists", p.id); await markDeleted(p.id); push(); ui.openPl = null; render(); toast("Плейлист удалён"); }
      });
  },
  login: async () => { try { await signIn(); } catch (e) { toast("Не удалось войти: " + (e.message || e)); } },
  logout: async () => { await logOut(); render(); }
};

function trackMenu(t) {
  if (t.missing) {
    return sheet(`<h3>${esc(t.title)}</h3><p class="pad sub">Этого трека пока нет. Добавь его своим файлом, и он сам встанет в плейлист.</p>
      <button class="opt" data-act="add">${icon("plus")}Добавить файлы</button>
      ${J.hasKey() ? `<button class="opt" data-act="find">${icon("search")}Поискать на Jamendo</button>` : ""}
      ${ui.openPl ? `<button class="opt danger" data-act="rm">Убрать из плейлиста</button>` : ""}`,
    async (act) => {
      if (act === "add") pickFiles();
      if (act === "find") { ui.searchQ = t.artist + " " + t.title; $('#tabs [data-tab="search"]').click(); doSearch(); }
      if (act === "rm") { const p = playlists.get(ui.openPl); p.items = p.items.filter((i) => !(i.m && i.m.title === t.title && i.m.artist === t.artist)); await savePlaylist(p); render(); }
    });
  }
  const inLib = tracks.get(t.id), fav = playlists.get("fav").items.some((i) => i.id === t.id);
  const pls = [...playlists.values()].filter((p) => p.id !== "fav");
  sheet(`<h3>${esc(t.title)}<div class="sub" style="font-weight:400">${esc(t.artist)}</div></h3>
    <button class="opt" data-act="next">${icon("next")}Играть следующим</button>
    <button class="opt" data-act="fav">${icon("heart")}${fav ? "Убрать из избранного" : "В избранное"}</button>
    <button class="opt" data-act="pl">${icon("list")}В плейлист…</button>
    ${!inLib ? `<button class="opt" data-act="lib">${icon("plus")}В медиатеку</button>` : ""}
    ${t.source === "jamendo" && t.download && !isDownloaded(inLib || t) ? `<button class="opt" data-act="dl">${icon("dl")}Скачать на телефон</button>` : ""}
    ${inLib && inLib.source === "jamendo" && isDownloaded(inLib) ? `<button class="opt" data-act="undl">Удалить загрузку (останется онлайн)</button>` : ""}
    ${inLib ? `<button class="opt" data-act="lrc">Добавить текст (.lrc)</button>` : ""}
    ${t.page ? `<a class="opt" href="${esc(t.page)}" target="_blank" rel="noopener">Страница на Jamendo</a>` : ""}
    ${ui.openPl ? `<button class="opt danger" data-act="rmpl">Убрать из плейлиста</button>` : ""}
    ${inLib ? `<button class="opt danger" data-act="rm">Удалить из медиатеки</button>` : ""}`,
  async (act) => {
    const ensure = async () => { if (!tracks.has(t.id)) await saveTrack({ ...t }); return tracks.get(t.id); };
    if (act === "next") { if (!playable(t)) return toast("Трек недоступен на этом устройстве"); P.playNext(t); toast("Будет следующим"); }
    if (act === "fav") { await ensure(); await toggleFav(t.id); }
    if (act === "lib") { await ensure(); toast("Добавлено в медиатеку"); render(); }
    if (act === "dl") queueDownload(await ensure());
    if (act === "undl") { await removeDownload(inLib); render(); toast("Загрузка удалена"); }
    if (act === "lrc") { lrcTarget = t.id; const fi = $("#fileIn"); fi.accept = ".lrc,text/plain"; fi.click(); setTimeout(() => (fi.accept = "audio/*,.mp3,.m4a,.flac,.ogg,.wav,.opus,.lrc"), 500); }
    if (act === "rmpl") { const p = playlists.get(ui.openPl); p.items = p.items.filter((i) => i.id !== t.id); await savePlaylist(p); render(); }
    if (act === "rm") { await removeTrack(t.id); render(); toast("Удалено"); }
    if (act === "pl") {
      setTimeout(() => sheet(`<h3>Добавить в плейлист</h3>${pls.map((p) => `<button class="opt" data-act="${esc(p.id)}">${esc(p.name)}</button>`).join("")}<button class="opt" data-act="__new">${icon("plus")}Новый плейлист</button>`,
        async (pid) => {
          await ensure();
          let p = playlists.get(pid);
          if (pid === "__new") { const n = await ask("Новый плейлист", "", "Название"); if (!n) return; p = { id: "pl:" + uid(), name: n, items: [] }; }
          if (p.items.some((i) => i.id === t.id)) return toast("Уже есть в плейлисте");
          p.items.push({ id: t.id }); await savePlaylist(p); toast("Добавлено в «" + p.name + "»"); render();
        }), 50);
    }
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
    if (id) { found++; items.push({ id }); } else items.push({ m: en });
  }
  const p = { id: "pl:" + uid(), name, items };
  await savePlaylist(p);
  ui.tab = "playlists"; ui.openPl = p.id;
  document.querySelectorAll("#tabs button").forEach((x) => x.classList.toggle("on", x.dataset.tab === "playlists"));
  render();
  toast(`Готово: найдено ${found} из ${entries.length}${jm ? `, из них ${jm} на Jamendo` : ""}`, 5000);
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
  if (ui.tab !== "profile") render();
  const pal = await coverColors(c);
  const rgb = (p) => `rgb(${p.join(",")})`;
  if (pal) { embers.setPalette(pal); full.style.setProperty("--c1", rgb(pal[0])); full.style.setProperty("--c2", rgb(pal[1] || pal[0])); }
  else { embers.setPalette([[255, 106, 43], [255, 179, 71]]); full.style.removeProperty("--c1"); full.style.removeProperty("--c2"); }
  loadLyrics();
}

function paintQueue() {
  const q = $("#queue"), s = P.state;
  q.innerHTML = `<ul class="list">${s.order.map((qi, pos) => { const t = s.queue[qi]; return `<li class="row${pos === s.pos ? " playing" : ""}" data-q="${pos}"><img class="cov" src="${esc(cover(tracks.get(t.id) || t))}" alt=""><div class="tx"><b>${esc(t.title)}</b><span>${esc(t.artist)}</span></div></li>`; }).join("")}</ul>`;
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
$("#miniOpen").onclick = $("#miniCover").onclick = () => { full.classList.add("open"); full.setAttribute("aria-hidden", "false"); };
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

P.on((what) => {
  if (what === "time") paintTime();
  else if (what === "state") paintPlay();
  else if (what === "track") paintTrack();
  else if (what === "queue") paintQueue();
  else if (what === "error") toast("Не получилось воспроизвести трек");
});
onAccount(() => { paintBadge(); if (ui.tab === "profile") renderProfile(); });
addEventListener("online", () => ui.tab === "search" && !ui.results.length && doSearch());

/* ---------------- start ---------------- */
(async () => {
  paintPlay(); paintModes(); paintBadge();
  try { await loadAll(); } catch (e) { toast("Хранилище недоступно: " + e.message, 6000); }
  persist();
  render();
  if (!isNative && "serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(() => {});
  if (isNative) {
    try { const { StatusBar, Style } = await import("@capacitor/status-bar"); StatusBar.setStyle({ style: Style.Dark }); StatusBar.setBackgroundColor({ color: "#14100e" }); } catch {}
    try { const { SplashScreen } = await import("@capacitor/splash-screen"); SplashScreen.hide(); } catch {}
  }
})();
