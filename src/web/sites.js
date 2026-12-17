// LEVEL 2 helpers: what to do with each found address.
//  - canonical(): one key per page, so the same URL is never opened twice
//  - classify(): site plugin (site with an open API), skip (DRM / video / login wall), or an ordinary page
//  - permit(): LEVEL 5 rule for files found on ordinary pages
import { isAudioUrl } from "./analyze.js";
import { jamendoApi, audiusApi, archiveApi, commonsApi, ccmixterApi } from "./apis.js";

const DROP = /^(utm_\w+|fbclid|gclid|yclid|mc_cid|mc_eid|ref|ref_src|si|feature)$/i;
export function canonical(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return "";
    u.hash = "";
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, "").replace(/^m\./, "");
    for (const k of [...u.searchParams.keys()]) if (DROP.test(k)) u.searchParams.delete(k);
    u.searchParams.sort();
    let s = u.hostname + u.pathname.replace(/\/+$/, "") + (u.search || "");
    return s.toLowerCase();
  } catch { return ""; }
}
export const hostOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return ""; } };
const site = (h) => h.split(".").slice(-2).join(".");
export const sameSite = (a, b) => { const x = hostOf(a), y = hostOf(b); return !!x && !!y && (x === y || site(x) === site(y)); };

// Services that sell or stream under DRM, video hosts, and sites closed without an account.
// Their pages are not opened; music services are kept as "listen here" links.
const LISTEN = [
  [/(^|\.)open\.spotify\.com$|(^|\.)spotify\.com$/, "Spotify"], [/(^|\.)music\.apple\.com$|(^|\.)itunes\.apple\.com$/, "Apple Music"],
  [/(^|\.)music\.yandex\.(ru|com|by|kz)$/, "Яндекс Музыка"], [/(^|\.)deezer\.com$/, "Deezer"], [/(^|\.)tidal\.com$/, "TIDAL"],
  [/(^|\.)music\.amazon\.\w+$/, "Amazon Music"], [/(^|\.)music\.youtube\.com$/, "YouTube Music"], [/(^|\.)youtube\.com$|(^|\.)youtu\.be$/, "YouTube"],
  [/(^|\.)soundcloud\.com$/, "SoundCloud"], [/(^|\.)bandcamp\.com$/, "Bandcamp"], [/(^|\.)vk\.(com|ru)$/, "VK"], [/(^|\.)zvuk\.com$/, "Звук"],
  [/(^|\.)boom\.ru$/, "BOOM"], [/(^|\.)music\.mts\.ru$/, "МТС Музыка"], [/(^|\.)napster\.com$/, "Napster"], [/(^|\.)qobuz\.com$/, "Qobuz"],
  [/(^|\.)pandora\.com$/, "Pandora"], [/(^|\.)shazam\.com$/, "Shazam"], [/(^|\.)last\.fm$/, "Last.fm"], [/(^|\.)genius\.com$/, "Genius"]
];
const WHY_LISTEN = {
  Bandcamp: "Bandcamp продаёт музыку и выдаёт файлы только после покупки или по решению артиста на сайте: оставляю ссылку",
  SoundCloud: "SoundCloud отдаёт звук только своим плеером: оставляю ссылку для прослушивания",
  YouTube: "видео-хостинг: звук из видео не извлекаю, оставляю ссылку", "YouTube Music": "стриминг с защитой: оставляю ссылку для прослушивания",
  "Last.fm": "страница о песне без файлов: оставляю ссылку", VK: "VK: музыка доступна только в плеере VK после входа, файл не скачиваю — оставляю ссылку", Genius: "сайт с текстами песен: оставляю ссылку", Shazam: "страница о песне без файлов: оставляю ссылку"
};
const SKIP = [
  [/(^|\.)(vimeo\.com|tiktok\.com|rutube\.ru|dailymotion\.com|twitch\.tv)$/, "видео-хостинг: звук из видео не извлекаю"],
  [/(^|\.)(facebook\.com|instagram\.com|twitter\.com|x\.com|threads\.net|ok\.ru|t\.me|telegram\.me|reddit\.com|pinterest\.\w+|linkedin\.com)$/, "соцсеть: страницы закрыты без входа или запрещают автоматическое чтение"],
  [/(^|\.)(google\.\w+|bing\.com|yandex\.(ru|com)|duckduckgo\.com|baidu\.com)$/, "страница поисковика, не сайт с музыкой"],
  [/(^|\.)(amazon\.\w+|ebay\.\w+|discogs\.com|allmusic\.com)$/, "магазин или справочник: файлов для скачивания нет"],
  [/(^|\.)wikipedia\.org$/, "энциклопедия: файлов песни нет (аудио свободных записей ищу через Wikimedia Commons)"]
];

// Sites with an open API: the agent reads the record precisely instead of parsing HTML.
const PLUGINS = [
  { re: /^https?:\/\/(www\.)?archive\.org\/(details|download)\/([^/?#]+)/i, name: "Internet Archive API", run: (m, s) => archiveApi.item(decodeURIComponent(m[3]), s) },
  { re: /^https?:\/\/(www\.)?jamendo\.com\/(?:[a-z]{2}\/)?track\/(\d+)/i, name: "Jamendo API", ok: () => jamendoApi.ok(), run: (m, s) => jamendoApi.byId(m[2], s) },
  { re: /^https?:\/\/(www\.)?audius\.co\/[^/?#]+\/[^/?#]+/i, name: "Audius API", run: (m, s) => audiusApi.resolve(m[0], s) },
  { re: /^https?:\/\/commons\.wikimedia\.org\/wiki\/(File:[^?#]+)/i, name: "Wikimedia Commons API", run: (m, s) => commonsApi.file(decodeURIComponent(m[1]).replace(/_/g, " "), s) },
  { re: /^https?:\/\/(www\.)?ccmixter\.org\/files\/[^/]+\/(\d+)/i, name: "ccMixter API", ok: () => ccmixterApi.ok(), why: ccmixterApi.why, run: (m, s) => ccmixterApi.byId(m[2], s) }
];

export function classify(url, want) {
  const h = hostOf(url);
  if (!h) return { skip: "адрес не веб-страница" };
  for (const p of PLUGINS) {
    const m = url.match(p.re);
    if (m && (!p.ok || p.ok())) return { plugin: (s) => p.run(m, s), via: p.name };
    if (m) break;   // API unavailable here: read it as an ordinary page
  }
  for (const [re, name] of LISTEN) if (re.test(h)) return { skip: WHY_LISTEN[name] || name + ": музыка под защитой (DRM), файл не скачиваю — оставляю ссылку для прослушивания", listen: name };
  for (const [re, why] of SKIP) if (re.test(h)) return { skip: why };
  if (/\.(pdf|zip|rar|7z|exe|apk|dmg|torrent|jpg|jpeg|png|gif|webp|mp4|mkv|avi)(\?|$)/i.test(url)) return { skip: "это не страница и не аудиофайл" };
  if (isAudioUrl(url, want)) return { file: true };
  return {};
}

// LEVEL 5 for ordinary pages: only a machine-readable free licence counts as permission.
export function permit(file, page) {
  if (file.licence) return { ok: true, licence: file.licence.label, why: "у записи указана свободная лицензия " + file.licence.label + " (" + file.licence.how + ")" };
  if (page.licence) {
    if (sameSite(file.url, page.url)) return { ok: true, licence: page.licence.label, why: "страница опубликована под свободной лицензией " + page.licence.label + " (" + page.licence.how + ")" };
    return { ok: false, why: "лицензия страницы не распространяется на файл с другого сайта (" + hostOf(file.url) + ")" };
  }
  if (page.licenceText) return { ok: false, why: page.licenceText + ": без явной лицензии не скачиваю" };
  return { ok: false, why: "на странице нет разрешения на скачивание (нет свободной лицензии)" };
}

// Higher = opened earlier.
export function priority(item, want) {
  let p = 10 - Math.min(9, item.rank || 0);
  const c = classify(item.url);
  if (c.plugin) p += 30;
  if (c.file) p += 8;
  const t = (item.title + " " + item.url).toLowerCase();
  const n = (s) => String(s || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  if (n(t).includes(n(want.title))) p += 12;
  if (n(t).includes(n(want.artist).split(" ")[0] || "\u0000")) p += 6;
  if (/download|скачать|free|mp3|creative commons|\bcc\b/i.test(item.title + " " + (item.snippet || ""))) p += 4;
  if (item.depth) p -= 6;
  return p;
}
