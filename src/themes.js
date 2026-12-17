// Colour themes. Each sets the page tokens and the colours of the floating particles.
export const THEMES = {
  midnight: { name: "Полночь", bg: "#000000", bg2: "#0e0c15", bg3: "#1a1625", line: "#2a2438", ink: "#f4f1fb", mute: "#9d96b2", acc: "#8b5cf6", acc2: "#c4b5fd", on: "#ffffff", dots: [[139,92,246],[196,181,253],[217,70,239]] },
  ember:   { name: "Угли",     bg: "#14100e", bg2: "#1e1916", bg3: "#2a2320", line: "#3a302b", ink: "#f6ece4", mute: "#a8988d", acc: "#ff6a2b", acc2: "#ffb347", on: "#1a0d05", dots: [[255,106,43],[255,179,71]] },
  violet:  { name: "Фиолет",   bg: "#0b0b0f", bg2: "#16161d", bg3: "#22222c", line: "#2e2e3a", ink: "#f2f0f8", mute: "#9a97ab", acc: "#8b5cf6", acc2: "#c084fc", on: "#ffffff", dots: [[139,92,246],[192,132,252]] },
  ocean:   { name: "Океан",    bg: "#07121a", bg2: "#0e1d28", bg3: "#162a38", line: "#21384a", ink: "#e8f4fb", mute: "#8aa6b8", acc: "#22b8e8", acc2: "#5eead4", on: "#04131c", dots: [[34,184,232],[94,234,212]] },
  forest:  { name: "Лес",      bg: "#0c120d", bg2: "#152017", bg3: "#1f2d21", line: "#2b3d2d", ink: "#eef5ea", mute: "#9bb09a", acc: "#4ade80", acc2: "#bef264", on: "#08140b", dots: [[74,222,128],[190,242,100]] },
  sakura:  { name: "Сакура",   bg: "#140d11", bg2: "#20151b", bg3: "#2d1e26", line: "#3d2833", ink: "#fbeef4", mute: "#b896a7", acc: "#f472b6", acc2: "#fda4af", on: "#1d0710", dots: [[244,114,182],[253,164,175]] },
  gold:    { name: "Золото",   bg: "#0f0d08", bg2: "#1b1810", bg3: "#272216", line: "#383020", ink: "#f8f1e0", mute: "#b0a383", acc: "#eab308", acc2: "#fde68a", on: "#171200", dots: [[234,179,8],[253,230,138]] },
  arctic:  { name: "Лёд",      bg: "#0d1117", bg2: "#161b22", bg3: "#21262d", line: "#30363d", ink: "#f0f6fc", mute: "#8b949e", acc: "#93c5fd", acc2: "#e0f2fe", on: "#0a1628", dots: [[147,197,253],[224,242,254]] },
  crimson: { name: "Кровь",    bg: "#100809", bg2: "#1c0f11", bg3: "#2a1519", line: "#3b1d22", ink: "#fbecee", mute: "#b5939a", acc: "#ef4444", acc2: "#fb923c", on: "#1a0505", dots: [[239,68,68],[251,146,60]] },
  mono:    { name: "Графит",   bg: "#0a0a0a", bg2: "#161616", bg3: "#222222", line: "#2f2f2f", ink: "#fafafa", mute: "#9a9a9a", acc: "#fafafa", acc2: "#a3a3a3", on: "#0a0a0a", dots: [[250,250,250],[163,163,163]] },
  paper:   { name: "Светлая",  bg: "#f7f3ee", bg2: "#ffffff", bg3: "#ebe4dc", line: "#ddd3c8", ink: "#1c1612", mute: "#776a5f", acc: "#e8551a", acc2: "#f59e0b", on: "#ffffff", dots: [[232,85,26],[245,158,11]], light: true }
};

const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

// New key: everyone starts on the black / violet theme once, then their own choice is kept.
const KEY = "ember.theme.v3";
export function currentTheme() {
  try { return THEMES[localStorage.getItem(KEY)] ? localStorage.getItem(KEY) : "midnight"; } catch { return "midnight"; }
}

export function applyTheme(id) {
  const t = THEMES[id] || THEMES.midnight, r = document.documentElement.style;
  const set = (k, v) => r.setProperty(k, v);
  set("--ash", t.bg); set("--ash2", t.bg2); set("--ash3", t.bg3); set("--line", t.line);
  set("--ink", t.ink); set("--mute", t.mute); set("--ember", t.acc); set("--amber", t.acc2); set("--on-acc", t.on);
  set("--glow", hex(t.acc).join(","));
  set("--bar", `rgba(${hex(t.bg).join(",")},.94)`); set("--float", `rgba(${hex(t.bg3).join(",")},.9)`);
  document.documentElement.style.colorScheme = t.light ? "light" : "dark";
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", t.bg);
  try { localStorage.setItem(KEY, id); } catch {}
  return t;
}
