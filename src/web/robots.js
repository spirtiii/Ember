// robots.txt (RFC 9309): groups per user agent, longest matching rule wins, "*" and "$" patterns, Crawl-delay.
export const UA_TOKEN = "emberwebagent";

export function parseRobots(text) {
  const groups = [];
  let g = null, lastWasAgent = false;
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const k = m[1].toLowerCase(), v = m[2].trim();
    if (k === "user-agent") {
      if (!g || !lastWasAgent) { g = { agents: [], rules: [], delay: 0 }; groups.push(g); }
      g.agents.push(v.toLowerCase()); lastWasAgent = true; continue;
    }
    lastWasAgent = false;
    if (!g) continue;
    if (k === "allow" || k === "disallow") { if (v || k === "allow") g.rules.push({ allow: k === "allow", path: v }); }
    else if (k === "crawl-delay") g.delay = Math.min(30, parseFloat(v) || 0);
  }
  return groups;
}

function ruleRe(path) {
  const end = path.endsWith("$");
  const body = (end ? path.slice(0, -1) : path).split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp("^" + body + (end ? "$" : ""));
}

// The group for our agent ("emberwebagent"), else the "*" group, else no rules.
export function groupFor(groups, ua = UA_TOKEN) {
  return groups.find((g) => g.agents.some((a) => a !== "*" && ua.includes(a))) || groups.find((g) => g.agents.includes("*")) || null;
}

export function isAllowed(groups, pathAndQuery, ua = UA_TOKEN) {
  const g = groupFor(groups, ua);
  if (!g) return { allowed: true, rule: "" };
  let best = null;
  for (const r of g.rules) {
    if (!r.path) continue;
    let p = pathAndQuery;
    try { p = decodeURI(pathAndQuery); } catch {}
    if (ruleRe(r.path).test(p) || ruleRe(r.path).test(pathAndQuery)) {
      if (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow)) best = r;
    }
  }
  return best ? { allowed: best.allow, rule: (best.allow ? "Allow: " : "Disallow: ") + best.path } : { allowed: true, rule: "" };
}

export function crawlDelay(groups, ua = UA_TOKEN) { return groupFor(groups, ua)?.delay || 0; }
