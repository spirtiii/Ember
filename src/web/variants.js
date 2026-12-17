// Query variants for one song. The original spelling always comes first and is never altered;
// the other variants cover the ways people and sites write the same song:
// without dots / special characters, "Artist - Title", quoted, Latin transliteration of Cyrillic
// (and back), and keyword forms ("track", "mp3", "скачать").

const RU = { а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i", й: "y", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r",
  с: "s", т: "t", у: "u", ф: "f", х: "kh", ц: "ts", ч: "ch", ш: "sh", щ: "shch", ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya",
  і: "i", ї: "yi", є: "ye", ґ: "g", ў: "u" };
export const hasCyr = (s) => /[\u0400-\u04ff]/.test(s || "");
export const hasLat = (s) => /[a-z]/i.test(s || "");

// Cyrillic -> Latin (simple, the way people type it in search: "у батарей" -> "u batarey")
export function toLatin(s) {
  return String(s || "").replace(/[\u0400-\u04ff]/g, (ch) => {
    const lo = ch.toLowerCase(), t = RU[lo];
    if (t == null) return ch;
    return ch === lo ? t : t.charAt(0).toUpperCase() + t.slice(1);
  });
}
// Latin -> Cyrillic (rough; only used to compare spellings, never shown as a fact)
const LAT = [["shch", "щ"], ["zh", "ж"], ["kh", "х"], ["ts", "ц"], ["ch", "ч"], ["sh", "ш"], ["yu", "ю"], ["ya", "я"], ["yo", "ё"], ["a", "а"], ["b", "б"], ["v", "в"], ["g", "г"],
  ["d", "д"], ["e", "е"], ["z", "з"], ["i", "и"], ["y", "й"], ["k", "к"], ["l", "л"], ["m", "м"], ["n", "н"], ["o", "о"], ["p", "п"], ["r", "р"], ["s", "с"], ["t", "т"],
  ["u", "у"], ["f", "ф"], ["h", "х"], ["c", "к"], ["w", "в"], ["x", "кс"], ["q", "к"], ["j", "дж"]];
export function toCyr(s) {
  let out = "", i = 0; s = String(s || "").toLowerCase();
  while (i < s.length) {
    const hit = LAT.find(([l]) => s.startsWith(l, i));
    if (hit) { out += hit[1]; i += hit[0].length; } else { out += s[i]; i++; }
  }
  return out;
}

const plain = (s) => String(s || "").replace(/[._]+/g, " ").replace(/[^\p{L}\p{N}\s'-]+/gu, " ").replace(/\s+/g, " ").trim();
const cap = (s) => String(s || "").replace(/^\p{L}/u, (c) => c.toUpperCase());

// -> [{ q, why }] — distinct, original first
export function queryVariants(want, { wide = false, artist } = {}) {
  const a = (artist || want.artist || "").trim(), t = (want.title || "").trim();
  const list = [
    [`${a} ${t}`, "как в каталоге"],
    [`${plain(a)} ${plain(t)}`, "без точек и спецсимволов"],
    [`${a} - ${cap(t)}`, "«Исполнитель - Название»"],
    [`"${a}" "${t}"`, "точная фраза"]
  ];
  if (hasCyr(t) || hasCyr(a)) list.push([`${hasCyr(a) ? toLatin(a) : a} ${toLatin(t)}`, "транслитерация латиницей"]);
  else if (wide && hasLat(t) && /[а-яё]/i.test(navigator.language || "")) list.push([`${a} ${toCyr(t)}`, "кириллицей"]);
  // forms that lead to pages with the audio file itself
  list.push([`"${a}" "${t}" mp3`, "точная фраза + mp3"], [`${a} ${t} скачать`, "«скачать»"], [`${a} ${t} download`, "«download»"]);
  list.push([`${plain(a)} track ${hasCyr(t) ? toLatin(t) : t}`, "«track» + название"], [`"${a}" "${t}" audio`, "точная фраза + audio"]);
  if (wide) list.push([`${a} скачать`, "исполнитель + «скачать»"], [`${a} download`, "исполнитель + «download»"], [`${a} ${t} creative commons`, "свободная лицензия"], [`${a} ${t} free download`, "«free download»"]);
  const seen = new Set(), out = [];
  for (const [q, why] of list) { const k = q.toLowerCase().replace(/\s+/g, " ").trim(); if (q.trim() && !seen.has(k)) { seen.add(k); out.push({ q: q.replace(/\s+/g, " ").trim(), why }); } }
  return out;
}
